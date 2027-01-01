import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { NeedsMoney, type Amount, type Connector, type Landed, type NetworkId, type Rates, type RecordBytes, type SendOptions, type Wallet } from '../../connector';
import { decodeRecord, HEADER } from '../../format/record';
import { addressBytes, BASE_FEE, dataTransaction, keyFrom, MAX_CONTENT, PIECE_COST_UNITS, transferTransaction, type Key } from './codec';
import { DirectRoute, type DirectSettings } from './direct';
import { chunks, Outbox, pause, RpcRoute, Standby, type Outcome, type Route } from './outbox';
import { Reader, VERSION, type OnChain, type Place } from './reader';
import { coins, enough, first, oneEach, Rpc, RpcError, SEND_SHARE, WrongNetwork, type SolanaNetwork } from './rpc';

export type { DirectSettings, SolanaNetwork };
export { MAX_CONTENT };

export interface SolanaSettings {
  network: SolanaNetwork;
  /**
   * Full addresses with any token in them. The first is the main one. They never appear in errors or logs. Only the first of each
   * company is asked. With two no single one decides what is lost, what landed or what was paid, and with three one may be down.
   * A single one is believed, so the main network does not start with one.
   */
  rpc: string[];
  /**
   * Sending. rpc: every address in sendRpc gets each transaction. direct: straight to the next leaders, and RPC only for what
   * they do not take. both: all of it at once. Without the program in `direct`, every choice means rpc.
   */
  route?: 'rpc' | 'direct' | 'both';
  /** Addresses used for sending, when not the same as rpc. */
  sendRpc?: string[];
  direct?: DirectSettings;
  /** An address that answers getTransactionsForAddress. Not available on testnet. */
  bulkHistory?: string;
  piecesPerSecond?: number;
  /**
   * Requests a second for each address, when the plan has a limit. Sending uses at most 80% of it, repeats included, and over
   * RPC the pieces a second follow from it. Without it a limited address only slows down after it has refused.
   */
  rpcPerSecond?: number;
  /** Highest priority fee for one transaction, in lamports. */
  maxPriorityFee?: bigint;
  /** Wallets that write one item, for the fixed cost. */
  writersPerItem?: number;
  pollMs?: number;
  resendMs?: number;
  groupSize?: number;
  parallelReads?: number;
  /** Called once when no second company has answered for half a minute while its word is needed, with the reason. Nothing counts until one answers again, and then it goes on by itself. */
  onWait?(why: string): void;
  /** For measuring. Called once for each record that is final. */
  onTiming?(t: { kind: number; order: number; sends: number; signings: number; ms: number; seenMs: number }): void;
}

// A block may hold 10 MiB for each 400 ms, whatever the slot time is. A quarter of that is 1,600 full transactions a second;
// real slots run about 8% slower than their nominal time. Compute allows many times more.
const QUARTER_BLOCK = 1400;
/** It was never more than this and only goes down. A node that says more would make people pay for nothing. */
const MOST_LEAST = 890_880n;
const DEFAULT_PIECES = 500;

export function createSolana(settings: SolanaSettings): SolanaConnector { return new SolanaConnector(settings); }

/** One bit for each record, so a very large item needs little memory. */
class Seen {
  private bits = new Map<number, Uint8Array>();
  add(kind: number, order: number): boolean {
    let b = this.bits.get(kind);
    const at = order >>> 3, bit = 1 << (order & 7);
    if (!b || at >= b.length) { const more = new Uint8Array(Math.max(1024, (at + 1) * 2)); if (b) more.set(b); this.bits.set(kind, b = more); }
    if (b[at]! & bit) return false;
    b[at]! |= bit;
    return true;
  }
}

class Disagree extends Error { constructor() { super('The Solana nodes do not agree about what is already on the chain. Nothing is sent until they do'); } }

interface Purse { key: Key; balance: bigint; reserved: bigint }
interface Work { record: RecordBytes; signings: number }

export class SolanaConnector implements Connector {
  readonly network: NetworkId;
  readonly testnet: boolean;
  private nodes: Rpc[];
  private senders: Rpc[];
  private bulk?: Rpc;
  private outbox: Outbox;
  private reader: Reader;
  private ready?: Promise<void>;
  /** How this connector really sends. */
  readonly route: 'rpc' | 'direct' | 'both';
  private price?: { at: number; perUnit: bigint };
  private leastBalance?: { at: number; value: bigint };
  /** Transfers signed lately, so two equal ones never share a signature. */
  private made = new Set<string>();
  /** The fee the chain took, for each priority fee. The rule is the same for every piece, so one look for each is enough. */
  private taken = new Map<bigint, bigint>();

  constructor(private settings: SolanaSettings) {
    if (!settings.rpc.length) throw new Error('Solana needs at least one RPC address');
    if (settings.network === 'solana' && oneEach(settings.rpc).length < 2) throw new Error('The Solana main network needs nodes of at least two different companies');
    this.network = settings.network;
    this.testnet = settings.network !== 'solana';
    const known = new Map<string, Rpc>();
    const node = (url: string, label: string) => known.get(url) ?? known.set(url, new Rpc(url, `${label} ${known.size + 1}`, { perSecond: settings.rpcPerSecond }).only(settings.network)).get(url)!;
    this.nodes = oneEach(settings.rpc).map(u => node(u, 'Solana RPC'));
    const program = settings.direct?.program;
    this.route = program && existsSync(program) ? settings.route ?? 'rpc' : 'rpc';
    this.senders = (settings.sendRpc ?? settings.rpc).map(u => node(u, 'Solana RPC'));
    if (settings.bulkHistory) this.bulk = node(settings.bulkHistory, 'Solana history');
    const perSecond = this.pace;
    let routes: Route[] = this.senders.map(r => new RpcRoute(r));
    if (this.route !== 'rpc') {
      const direct = new DirectRoute(this.nodes, { ...settings.direct, program: program!, local: settings.network === 'solana-local' });
      routes = this.route === 'both' ? [...routes, direct] : [new Standby(direct, routes)];
    }
    if (!routes.length) throw new Error('Solana has no way to send');
    this.outbox = new Outbox(this.nodes, routes, { perSecond, pollMs: settings.pollMs ?? 400, resendMs: settings.resendMs ?? 2000, window: Math.min(4000, Math.max(64, perSecond * 10)) }, why => settings.onWait?.(why));
    this.reader = new Reader(this.nodes, this.bulk, settings.network, { groupSize: settings.groupSize ?? 10, parallel: settings.parallelReads ?? 12 });
  }

  private get pace() {
    // Over RPC every piece is a request, and some must stay free for asking what landed.
    const room = this.route === 'rpc' && this.settings.rpcPerSecond ? this.settings.rpcPerSecond * this.senders.length * SEND_SHARE : Infinity;
    return Math.max(0.1, Math.min(this.settings.piecesPerSecond ?? DEFAULT_PIECES, QUARTER_BLOCK, room));
  }
  private get maxPriority() { return this.settings.maxPriorityFee ?? 5000n; }

  /** Enough nodes must be there and belong to the right network. One that is down is left out, and shows its network before it is used later. */
  private check(): Promise<void> {
    this.ready ??= (async () => {
      const all = [...new Set([...this.nodes, ...this.senders, ...(this.bulk ? [this.bulk] : [])])], need = enough(this.nodes);
      for (let tries = 0; ; tries++) {
        const said = await Promise.allSettled(all.map(n => n.check())), bad = said.flatMap(s => s.status === 'rejected' ? [s.reason] : []);
        const wrong = bad.find(e => e instanceof WrongNetwork);
        if (wrong) throw wrong;
        if (this.nodes.filter(n => said[all.indexOf(n)]!.status === 'fulfilled').length >= need && this.senders.some(n => said[all.indexOf(n)]!.status === 'fulfilled')) return;
        if (tries === 5) throw bad[0];
        await pause(250 * 2 ** tries);
      }
    })().catch(e => { this.ready = undefined; throw e; });
    return this.ready;
  }

  /** What a block's cheapest place cost lately, for each cost unit, in millionths of a lamport. Usually 0: only full blocks have a price. */
  private async unitPrice(): Promise<bigint> {
    if (this.price && Date.now() - this.price.at < 10_000) return this.price.perUnit;
    const rows: unknown = await first(this.nodes, 'getRecentPrioritizationFees', [[]]);
    if (!Array.isArray(rows)) throw new RpcError('The Solana node gave no list of prices, so look whether its address is right', 0, true);
    const sorted = rows.map(r => Number(r?.prioritizationFee)).filter(Number.isSafeInteger).sort((a, b) => a - b);
    this.price = { at: Date.now(), perUnit: BigInt(Math.ceil(sorted[Math.floor(sorted.length * 0.9)] ?? 0)) };
    return this.price.perUnit;
  }

  /** One rule for the quote and for sending. A record that ran out of time once pays more the next time. */
  private async priority(signings: number): Promise<bigint> {
    const market = (await this.unitPrice()) * PIECE_COST_UNITS / 1_000_000n * 5n / 4n;
    const again = signings > 0 ? 500n << BigInt(Math.min(signings - 1, 20)) : 0n;
    const want = market > again ? market : again;
    return want > this.maxPriority ? this.maxPriority : want;
  }

  /** The least a wallet must hold unless it is empty. Read live, because the network keeps lowering it. */
  private async least(): Promise<bigint> {
    if (this.leastBalance && Date.now() - this.leastBalance.at < 600_000) return this.leastBalance.value;
    const said = coins(await first(this.nodes, 'getMinimumBalanceForRentExemption', [0])), value = said < MOST_LEAST ? said : MOST_LEAST;
    this.leastBalance = { at: Date.now(), value };
    return value;
  }

  async rates(): Promise<Rates> {
    await this.check();
    const [priority, least] = await Promise.all([this.priority(0), this.least()]);
    const writers = BigInt(this.settings.writersPerItem ?? 1), each = BASE_FEE + priority;
    return {
      network: this.network, readAt: Date.now(), maxContent: MAX_CONTENT,
      recordCost: bytes => { if (bytes < 0 || bytes > MAX_CONTENT) throw new Error(`One Solana record holds at most ${MAX_CONTENT} bytes`); return each; },
      // For each writer: funding it, its least balance, sending the rest back.
      fixedCost: writers * (least + 2n * each) + each,
      returned: writers * least,
      piecesPerSecond: this.pace,
      finalSeconds: this.network === 'solana-local' ? 15 : 2,
    };
  }

  async newWallet(): Promise<Wallet> { return this.fromSecret(new Uint8Array(randomBytes(32))); }
  async fromSecret(secret: Uint8Array): Promise<Wallet> { const k = keyFrom(secret); return { address: k.address, secret: k.secret }; }
  validAddress(address: string): boolean { return addressBytes(address) !== null; }

  private async lamports(address: string, commitment: 'confirmed' | 'finalized'): Promise<bigint> {
    return coins((await first(this.nodes, 'getBalance', [address, { commitment, ...(this.outbox.newest ? { minContextSlot: this.outbox.newest } : {}) }], 8)).value);
  }

  /**
   * A balance for taking out everything: one that is too low would leave the rest behind for good. Two nodes must say the same.
   * When no other one answers for half a minute, this ends with an error, and nothing was signed.
   */
  private async whole(address: string): Promise<bigint> {
    const began = Date.now();
    for (let silent = true; ;) {
      const said = (await Promise.all(this.nodes.map(n => n.resting ? null : n.call('getBalance', [address, { commitment: 'finalized', ...(this.outbox.newest ? { minContextSlot: this.outbox.newest } : {}) }]).then(r => coins(r.value), () => null)))).filter(x => x !== null);
      const same = said.find(x => said.filter(y => y === x).length >= enough(this.nodes));
      if (same !== undefined) return same;
      if (said.length > 1) silent = false;
      if (Date.now() - began > 30_000) {
        throw new Error(silent ? `${said.length ? 'Only one' : 'No'} Solana node says what this wallet holds` : 'The Solana nodes do not agree about what this wallet holds');
      }
      await pause(1000);
    }
  }

  /** The most that any node knows of. Asked before a person is told that money is missing. */
  private async most(address: string): Promise<bigint> {
    const all = await Promise.allSettled([this.lamports(address, 'finalized'), ...this.nodes.map(async n => coins((await n.call('getBalance', [address, { commitment: 'finalized' }])).value))]);
    if (all[0]!.status === 'rejected') throw all[0]!.reason;
    return all.flatMap(a => a.status === 'fulfilled' ? [a.value] : []).reduce((a, b) => a > b ? a : b);
  }

  /** What the chain took. Another number than the signed one counts only when two nodes say so. */
  private async took(place: Place, expected: bigint): Promise<bigint> {
    const [row] = await this.surely([place]);
    if (row!.fee === expected || this.nodes.length === 1) return row!.fee;
    const said = (await Promise.allSettled(this.nodes.map(async n => coins((await n.retry('getTransaction', [place.id, VERSION])).meta.fee)))).flatMap(a => a.status === 'fulfilled' ? [a.value] : []);
    return said.find((x, i) => said.indexOf(x) !== i) ?? expected;
  }

  /** Pending is what has arrived but is not final yet. */
  async balance(address: string): Promise<{ final: Amount; pending: Amount }> {
    if (!this.validAddress(address)) throw new Error('This is not a Solana address');
    await this.check();
    const [final, soon] = await Promise.all([this.lamports(address, 'finalized'), this.lamports(address, 'confirmed')]);
    // Nothing is what makes others forget a wallet, so every node is asked before that is said.
    if (final === 0n && this.nodes.length > 1) {
      const sure = await this.most(address);
      if (sure > 0n) return { final: sure, pending: 0n };
    }
    return { final, pending: soon > final ? soon - final : 0n };
  }

  async transfer(from: Wallet, to: string, amount: Amount | 'all'): Promise<{ tx: string; sent: Amount; fee: Amount }> {
    await this.check();
    const key = keyFrom(from.secret), target = addressBytes(to);
    if (!target) throw new Error('This is not a Solana address');
    if (to === key.address) throw new Error('A wallet cannot pay itself');
    if (amount !== 'all' && amount <= 0n) throw new Error('The amount must be more than zero');
    let first: { balance: bigint; soon: bigint } | undefined;
    for (let signings = 0, waits = 0; ; signings++) {
      const priority = await this.priority(signings), fee = BASE_FEE + priority;
      const [balance, soon, least, there] = await Promise.all([amount === 'all' ? this.whole(key.address) : this.lamports(key.address, 'finalized'), this.lamports(key.address, 'confirmed'), this.least(), this.lamports(to, 'confirmed')]);
      // Something is still on its way. What was on its way at the first look is waited for, and nothing newer, because a stranger can send a crumb every second. Not forever, because one node says it.
      first ??= { balance, soon };
      const came = first.soon > first.balance ? balance >= first.soon : balance <= first.soon;
      if (amount === 'all' && soon !== balance && !came && waits++ < 100) { await pause(300); signings--; continue; }
      const sent = amount === 'all' ? balance - fee : amount, left = balance - sent - fee;
      if (sent <= 0n || left < 0n) throw new NeedsMoney((amount === 'all' ? 1n : amount) + fee);
      // The network looks at a wallet once more after its fee and before anything else. From one that holds too little then it takes nothing, and this would never end.
      if (balance - fee < least) throw new NeedsMoney(least + fee);
      // The network refuses both cases below, so the money would only be lost to fees.
      if (left > 0n && left < least) throw new Error(`This would leave ${left} lamports. A Solana wallet holds nothing, or at least ${least}`);
      if (there + sent < least) throw new Error(`A new Solana wallet cannot receive less than ${least} lamports`);
      const hash = await this.outbox.turn();
      let copy = 0, tx = transferTransaction(key, target, sent, hash.value, hash.lastValid, priority);
      while (this.made.has(tx.id)) tx = transferTransaction(key, target, sent, hash.value, hash.lastValid, priority, ++copy);
      this.made.add(tx.id);
      if (this.made.size > 5000) this.made.delete(this.made.values().next().value!);
      const outcome = await this.outbox.submit(tx);
      if (outcome.landed) {
        const took = await this.took({ id: tx.id, slot: outcome.slot }, fee);
        if (outcome.err !== null) throw new Error(`The transfer landed but failed: ${JSON.stringify(outcome.err)}. Its fee was ${took} lamports`);
        return { tx: tx.id, sent, fee: took };
      }
      if (outcome.refused) throw new Error(`The transfer was refused. ${outcome.refused}`);
    }
  }

  async send(records: AsyncIterable<RecordBytes>, options: SendOptions): Promise<void> {
    if (!options.wallets.length) throw new Error('Sending needs a wallet');
    await this.check();
    const { outbox } = this, bell = outbox.bell;
    const purses: Purse[] = await Promise.all(options.wallets.map(async w => { const key = keyFrom(w.secret); return { key, balance: await this.lamports(key.address, 'finalized'), reserved: 0n }; }));
    const seen = new Seen();
    for (const d of options.done ?? []) seen.add(d.kind, d.order);

    let flying = 0, reserved = 0n, turn = 0, tested = false;
    let trouble: { error: unknown } | undefined;
    const again: Work[] = [];
    const settled: { work: Work; id: string; outcome: Extract<Outcome, { landed: true }>; release(): void; purse: Purse; priority: bigint }[] = [];
    const stop = (error: unknown) => { trouble ??= { error }; bell.ring(); };
    const onAbort = () => stop(options.signal!.reason ?? new Error('Stopped'));
    if (options.signal?.aborted) throw options.signal.reason ?? new Error('Stopped');
    options.signal?.addEventListener('abort', onAbort, { once: true });

    /** Turns what is final into landed records, with the fee the chain really took. One at a time, in order. */
    let reporting = false, reportFailed = false;
    const report = async () => {
      if (reporting) return;
      reporting = true;
      while (settled.length) {
        const part = settled.splice(0, 500);
        try {
          if (reportFailed) continue;
          const look = part.filter((s, i) => s.outcome.err !== null || (!this.taken.has(s.priority) && part.findIndex(x => x.priority === s.priority) === i));
          for (const s of look) this.taken.set(s.priority, await this.took({ id: s.id, slot: s.outcome.slot }, BASE_FEE + s.priority));
          for (const s of part) {
            const { record } = s.work, { slot, err } = s.outcome, fee = this.taken.get(s.priority)!;
            s.purse.balance -= fee;
            if (err !== null) stop(new Error(`A transaction landed but failed, and cost ${fee} lamports: ${JSON.stringify(err)}`));
            else {
              await options.onLanded({ kind: record.kind, order: record.order, tx: s.id, block: slot, fee });
              this.settings.onTiming?.({ kind: record.kind, order: record.order, sends: s.outcome.sends, signings: s.work.signings + 1, ms: s.outcome.ms, seenMs: s.outcome.seenMs });
            }
            s.release();
          }
        } catch (e) { reportFailed = true; stop(e); }
        finally { for (const s of part) s.release(); }
      }
      reporting = false;
    };

    const launch = (work: Work, purse: Purse, hash: { value: string; lastValid: number }, priority: bigint) => {
      const tx = dataTransaction(purse.key, work.record.bytes, hash.value, hash.lastValid, priority);
      purse.reserved += tx.fee; reserved += tx.fee; flying++;
      let released = false;
      const release = () => { if (released) return; released = true; purse.reserved -= tx.fee; reserved -= tx.fee; flying--; bell.ring(); };
      outbox.submit(tx).then(outcome => {
        if (outcome.landed) { settled.push({ work, id: tx.id, outcome, release, purse, priority }); void report(); return; }
        release();
        if (outcome.refused) stop(new Error(`The network refuses this transaction. ${outcome.refused}`));
        else { again.push({ record: work.record, signings: work.signings + 1 }); bell.ring(); }
      }, e => { release(); stop(e); });
    };

    /** A wallet that can still pay. Waits for what is on its way before it says there is none. */
    const pay = async (work: Work, priority: bigint): Promise<Purse | undefined> => {
      const fee = BASE_FEE + priority, least = await this.least();
      const main = work.record.kind !== 2;
      for (let fresh = false; ; ) {
        if (trouble) return;
        const list = main ? purses.slice(0, 1) : purses.map((_, i) => purses[(turn + i) % purses.length]!);
        const can = list.find(p => p.balance - p.reserved - fee >= least);
        if (can && reserved + fee <= options.budget()) { turn++; return can; }
        if (flying) { fresh = false; await bell.wait(250); continue; }
        if (!can && !fresh) { fresh = true; for (const p of purses) p.balance = await this.most(p.key.address); continue; }
        stop(new NeedsMoney(can ? fee : fee + least));
        return;
      }
    };

    /** Costs nothing and shows a wrong key, price or rule before the first payment. */
    const test = async (work: Work, purse: Purse, hash: { value: string; lastValid: number }, priority: bigint) => {
      const tx = dataTransaction(purse.key, work.record.bytes, hash.value, hash.lastValid, priority);
      const r = await first(this.nodes, 'simulateTransaction', [Buffer.from(tx.wire).toString('base64'), { encoding: 'base64', sigVerify: false, replaceRecentBlockhash: true, commitment: 'finalized' }]);
      if (r.value.err !== null) throw new Error(`The network would refuse this data: ${JSON.stringify(r.value.err)}`);
    };

    const source = records[Symbol.asyncIterator]();
    try {
      let coming: Promise<IteratorResult<RecordBytes> | { failed: unknown }> | undefined, ended = false;
      while (!trouble) {
        let work = again.shift();
        if (!work) {
          if (ended) { if (!flying) break; await bell.wait(250); continue; }
          coming ??= source.next().catch(failed => ({ failed }));
          const got = await Promise.race([coming, bell.wait(1000)]);
          if (!got) continue;
          coming = undefined;
          if ('failed' in got) { stop(got.failed); break; }
          if (got.done) { ended = true; continue; }
          const record = got.value, head = decodeRecord(record.bytes);
          if (!head || head.kind !== record.kind || head.order !== record.order) { stop(new Error('This record does not match its own header')); break; }
          if (record.bytes.length > MAX_CONTENT + HEADER) { stop(new Error(`One Solana record holds at most ${MAX_CONTENT} bytes`)); break; }
          if (!seen.add(record.kind, record.order)) continue;
          work = { record, signings: 0 };
        }
        const priority = await this.priority(work.signings);
        const purse = await pay(work, priority);
        if (!purse) break;
        const hash = await outbox.turn();
        if (trouble) break;
        if (!tested) { await test(work, purse, hash, priority); tested = true; }
        launch(work, purse, hash, priority);
      }
    } catch (e) { stop(e); }
    // What is signed can still land and cost money, so its end is awaited even when stopping.
    while (flying) await bell.wait(250);
    options.signal?.removeEventListener('abort', onAbort);
    if (trouble) { void Promise.resolve(source.return?.()).catch(() => {}); throw trouble.error; }
  }

  /** Reads final transactions, however long the nodes need. They are paid, so giving up would lose track of money. */
  private async surely(places: Place[]): Promise<OnChain[]> {
    for (;;) {
      try { return await this.reader.many(places); }
      catch (e) { if (e instanceof RpcError && !e.retry) throw e; await pause(1000); }
    }
  }

  /**
   * Waits until nothing signed before this call can still land, then reads. That takes up to one blockhash lifetime, about half
   * a minute. Without it, a transaction still on its way would be missed and paid for again. Every node waits by its own count
   * and gives its own list, and a record counts when two lists have it in the same slot.
   */
  async landed(writers: string[], item: Uint8Array): Promise<Landed[]> {
    await this.check();
    // A list can be a moment behind its own node.
    for (let tries = 0; ; tries++) {
      try { return await this.compare([...new Set(writers)], item); }
      catch (e) { if (!(e instanceof Disagree) || tries === 2) throw e; await pause(1000); }
    }
  }

  private async compare(names: string[], item: Uint8Array): Promise<Landed[]> {
    const need = enough(this.nodes), awake = this.nodes.filter(n => !n.out), oldest = new Map<Rpc, Promise<number>>();
    // One that gives no answers holds nobody up, as long as enough others are there.
    const asked = await Promise.allSettled((awake.length >= need ? awake : this.nodes).map(async node => ({ node, slot: await this.settled(node, names) })));
    const ready = asked.flatMap(a => a.status === 'fulfilled' ? [a.value] : []);
    if (ready.length < need) throw (asked.find(a => a.status === 'rejected') as PromiseRejectedResult).reason;
    const rows: Landed[] = [];
    for (const writer of names) {
      const lists = await Promise.allSettled(ready.map(async r => ({ ...r, slots: new Map((await this.reader.signatures(writer, 0, Infinity, r.slot, [r.node])).map(p => [p.id, p.slot])) })));
      const good = lists.flatMap(l => l.status === 'fulfilled' ? [l.value] : []);
      if (good.length < need) throw (lists.find(l => l.status === 'rejected') as PromiseRejectedResult).reason;
      const places = new Map<string, number>();
      for (const l of good) for (const [id, slot] of l.slots) if (!places.has(id)) places.set(id, slot);
      const mine: { id: string; order: number; kind: number; fee: bigint }[] = [], take = (t: OnChain) => {
        const head = t.bytes && t.signer === writer ? decodeRecord(t.bytes) : null;
        if (head && Buffer.from(head.item).equals(item)) mine.push({ id: t.id, order: head.order, kind: head.kind, fee: t.due ?? t.fee });
      };
      for await (const t of this.reader.fast(writer, 0, Math.max(...ready.map(r => r.slot)), Math.min(...ready.map(r => r.slot)))) {
        // Whatever only this service knows is left out. Whatever it leaves out, or no longer gives, is asked for by name below.
        if (t.id && places.delete(t.id)) take(t);
      }
      const both: Place[] = [], one: Place[] = [];
      for (const [id, slot] of places) (good.filter(l => l.slots.has(id)).length >= need ? both : one).push({ id, slot });
      for (const part of chunks(both, 5000)) for (const t of await this.reader.many(part)) take(t);
      // What cannot be read here was never there, or a node hides it. Both are a reason to stop.
      for (const t of await this.reader.many(one, 4).catch(() => { throw new Disagree(); })) take(t);
      for (const { id, order, kind, fee } of mine) {
        const said = good.flatMap(l => l.slots.get(id) ?? []), slot = said.find(s => said.filter(x => x === s).length >= need) ?? await this.forgotten(good.filter(l => !l.slots.has(id)).map(l => l.node), said, need, oldest);
        rows.push({ kind, order, tx: id, block: slot, fee });
      }
    }
    // If a number is there twice, the first one counts.
    rows.sort((a, b) => a.block - b.block);
    const seen = new Seen();
    return rows.filter(l => seen.add(l.kind, l.order));
  }

  /** The slot from which this node's answers hold everything that was signed before now. */
  private async settled(node: Rpc, writers: string[]): Promise<number> {
    const balances = await Promise.all(writers.flatMap(w => ['finalized', 'confirmed'].map(async commitment => coins((await node.retry('getBalance', [w, { commitment }])).value))));
    // The servers behind one address can be a little apart.
    const last = (await node.retry('getLatestBlockhash', [{ commitment: 'processed' }])).value.lastValidBlockHeight + 20;
    if (!Number.isSafeInteger(last)) throw new Error('A Solana node gave a blockhash without an end');
    for (;;) {
      const now = await node.retry('getEpochInfo', [{ commitment: 'finalized' }], 20);
      // A wallet without money cannot have anything on its way.
      if (now.blockHeight > last || balances.every(b => b === 0n)) return now.absoluteSlot;
      await pause(Math.min(5000, Math.max(200, (last - now.blockHeight) * 150)));
    }
  }

  /** A record that is missing in a list is fine only when that node no longer keeps blocks this old. */
  private async forgotten(silent: Rpc[], said: number[], need: number, oldest: Map<Rpc, Promise<number>>): Promise<number> {
    const slot = said[0]!;
    if (said.every(s => s === slot)) {
      // Once for all records, because a public node allows only so many questions. One that does not say it is taken to have everything.
      const from = await Promise.all(silent.map(n => { const known = oldest.get(n) ?? n.retry('getFirstAvailableBlock', []).catch(() => 0); oldest.set(n, known); return known; }));
      if (said.length + from.filter(f => f > slot).length >= need && from.every(f => f > slot)) return slot;
    }
    throw new Disagree();
  }

  async read(tx: string, block?: number): Promise<{ bytes: Uint8Array; signer: string; block: number; tx: string } | null> {
    await this.check();
    const t = await this.reader.one(tx, block);
    return t && t.err === null && t.bytes && t.signer ? { bytes: t.bytes, signer: t.signer, block: t.slot, tx: t.id } : null;
  }

  /** Every final record of this wallet, oldest first. Blocks are slots, both ends included. */
  async *history(writer: string, fromBlock: number, toBlock: number): AsyncGenerator<{ bytes: Uint8Array; signer: string; block: number; tx: string }> {
    await this.check();
    for await (const t of this.reader.history(writer, fromBlock, toBlock)) if (t.bytes && t.signer === writer && t.err === null) yield { bytes: t.bytes, signer: writer, block: t.slot, tx: t.id };
  }

  /** The slot of the newest final block. */
  async height(): Promise<number> { await this.check(); return first(this.nodes, 'getSlot', [{ commitment: 'finalized' }]); }

  /** Requests, refusals and failures for each address, in order. */
  get usage() { return [...new Set([...this.nodes, ...this.senders])].map(n => ({ name: n.name, ...n.counts })); }

  async close(): Promise<void> { await this.outbox.close(); }
}
