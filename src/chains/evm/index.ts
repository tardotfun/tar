import { getAddress, isAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { CallFailed, NeedsMoney, OverLimit, type Amount, type Call, type Connector, type Landed, type NetworkId, type Rates, type RecordBytes, type SendOptions, type Wallet } from '../../connector';
import { decodeRecord, HEADER } from '../../format/record';
import { Engine, recordKey, sha, toHexText, type Entry, type Lane, type Plan } from './engine';
import { Fees, LEAST_GAS, type Offer, type Price } from './fees';
import { big, Disagree, hash, head, hex, Nodes, num, Refused, sleep, TooFew, Unreachable, voices, type Hex, type Node } from './nodes';
import { proven, type ChainTx } from './proof';
import { EVM, type EvmSettings } from './settings';
import { reached } from './votes';

export { EVM };
export type { EvmSettings };

export interface EvmConnectorSettings {
  network: NetworkId;
  /**
   * Full addresses with any token in them. They never appear in errors. A main network needs nodes of two companies, and three are better: nothing counts
   * before two agree, so with only two everything waits as soon as one is down or wrong. Put one that keeps old states first.
   */
  rpc: string[];
  /** Addresses that get each transaction, all at once, when not the same as rpc. */
  sendRpc?: string[];
  /** A folder that survives a restart. What each wallet signed is written here before it is sent. No keys. One process at a time. */
  journal: string;
  /** Wallets that write one item, for the fixed cost. */
  writersPerItem?: number;
  /** A key that nobody else has, for a folder that others can write in. Every line then carries a seal, and a journal that somebody else changed is not used. */
  seal?: Uint8Array;
  /** The caller keeps every other program away from this folder. Without it this is done with a lock in the folder, which some network drives do not know. */
  alone?: boolean;
  /**
   * For a caller with one limit for everything: what may still be spent. Asked before a payment or an empty transaction is signed, and before its fee is raised.
   * Records have the budget of `send`. Without this a fee can go up to the limit of the network.
   */
  left?(): Amount;
  /** Other values than the usual ones of this network. */
  change?: Partial<Pick<EvmSettings, 'recordBytes' | 'share' | 'ahead' | 'headroomPercent' | 'pollMs' | 'stuckMs' | 'waiting'>>;
}
export function createEvm(settings: EvmConnectorSettings): EvmConnector { return new EvmConnector(settings); }

interface Read { bytes: Uint8Array; signer: string; block: number; tx: string }
interface Known { hash: string; txs: ReadonlySet<string> }
const TX = /^0x[0-9a-f]{64}$/;
/** More data than a payment to a contract has, for its cost before the data is known. Far more gas than one may ask for. */
const CALL_BYTES = 6_000, CALL_GAS = 10_000_000;
interface Order { to: Hex; amount: bigint; data: Hex; gas: bigint; /** the hash of the data */ of: string }
const gasOf = (gas: number): bigint => { if (!Number.isSafeInteger(gas) || gas < LEAST_GAS || gas > CALL_GAS) throw new Error('This is no usable amount of gas'); return BigInt(gas); };
function orderOf(to: Hex, amount: Amount | 'all', { data, gas }: Call): Order {
  if (amount === 'all') throw new Error('A payment with a call needs an exact amount');
  if (!/^0x([0-9a-f]{2})+$/i.test(data)) throw new Error('The data of a call is not readable');
  return { to, amount, data: data.toLowerCase() as Hex, gas: gasOf(gas), of: sha(new Uint8Array(Buffer.from(data.slice(2), 'hex'))) };
}

export class EvmConnector implements Connector {
  readonly network: NetworkId;
  readonly testnet: boolean;
  /** Wallets that together fill TAR's share of a block. */
  readonly writers: number;
  private readonly s: EvmSettings;
  private readonly nodes: Nodes;
  private readonly fees: Fees;
  private readonly engine: Engine;
  private readonly perItem: number;
  /** Balances seen before their block was final, for nodes that do not keep older states. Without a hash the block was final already. */
  private readonly seen = new Map<string, { block: number; hash?: string; amount: bigint }[]>();
  /** The list of transactions of blocks that were just looked at, from each node. */
  private readonly blocks = new Map<string, { at: number; known: Promise<Known | null> }>();

  constructor(settings: EvmConnectorSettings) {
    const usual = EVM[settings.network];
    if (!usual) throw new Error(`${settings.network} is not an EVM network`);
    this.s = { ...usual, ...settings.change };
    this.network = usual.network;
    this.testnet = usual.testnet;
    this.writers = usual.writers;
    this.perItem = settings.writersPerItem ?? 1;
    this.nodes = new Nodes(settings.rpc, usual.chainId, settings.sendRpc);
    if (!this.testnet && this.nodes.companies < 2) throw new Error('A main network needs nodes of at least two companies, because no single one is believed');
    this.fees = new Fees(this.nodes, this.s);
    this.engine = new Engine(this.nodes, this.fees, this.s, settings.journal, { seal: settings.seal, alone: settings.alone, left: settings.left });
  }

  // ---- wallets and prices. None of this needs the journal

  async newWallet(): Promise<Wallet> { return this.fromSecret(crypto.getRandomValues(new Uint8Array(32))); }
  async fromSecret(secret: Uint8Array): Promise<Wallet> {
    if (secret.length !== 32) throw new Error('A key is 32 bytes');
    let address: string;
    try { ({ address } = privateKeyToAccount(`0x${toHexText(secret)}`)); } catch { throw new Error('This is not a usable key'); }
    return { address, secret: secret.slice() };
  }
  validAddress(address: string): boolean { return isAddress(address); }

  async rates(): Promise<Rates> {
    const { s, fees } = this;
    const [price, allowed, { finalSeconds, blockSeconds }, moveGas] = await Promise.all([fees.now(), fees.allowed(), fees.pace(), fees.newWalletGas(), fees.measure()]);
    const each = price.base + price.tip, maxContent = s.recordBytes - HEADER;
    // One wallet can have only so many large transactions waiting at a node, and each waits for a block and an answer.
    const perSecond = Math.min(allowed / Number(fees.gasFor(s.recordBytes)), this.perItem * s.waiting / (blockSeconds + 1.5));
    const move = moveGas * (await fees.offer()).maxFee + await fees.transferDataFee(moveGas);
    return {
      network: this.network, readAt: Date.now(), maxContent,
      recordCost: (bytes) => {
        if (!Number.isInteger(bytes) || bytes < 0 || bytes > maxContent) throw new Error(`One record holds at most ${maxContent} bytes here`);
        return fees.gasFor(bytes + HEADER) * each + fees.dataFeeFor(bytes + HEADER);
      },
      // Filling every wallet but the first, and emptying all of them. Nothing has to stay behind.
      fixedCost: BigInt(2 * this.perItem - 1) * move,
      returned: 0n, piecesPerSecond: perSecond, finalSeconds,
    };
  }

  async balance(address: string): Promise<{ final: Amount; pending: Amount }> {
    if (!isAddress(address)) throw new Error('This is not an EVM address');
    const [soon, final] = await Promise.all([this.nodes.least(async (n) => big(await n.call('eth_getBalance', [address, 'latest'])), 'a balance'), this.finalBalance(address)]);
    return { final, pending: soon > final ? soon - final : 0n };
  }
  private newest(tag: 'latest' | 'finalized'): Promise<number> { return this.nodes.least(async (n) => head(await n.call('eth_getBlockByNumber', [tag, false])).number, 'the newest block'); }
  private balanceAt(address: string, block: number): Promise<bigint> { return this.nodes.agreed('eth_getBalance', [address, hex(block)], big, String, 'a balance', 6_000); }
  /** Some nodes know this state only by its name, and not by its number. Their answer counts when that block has not changed meanwhile. */
  private balanceFinal(address: string, block: number): Promise<bigint> {
    return this.nodes.agree(async (n) => {
      try { return big(await n.call('eth_getBalance', [address, hex(block)])); } catch (e) {
        if (!(e instanceof Refused)) throw e;
        const same = async (): Promise<void> => { if (head(await n.call('eth_getBlockByNumber', ['finalized', false])).number !== block) throw e; };
        await same();
        const amount = big(await n.call('eth_getBalance', [address, 'finalized']));
        await same();
        return amount;
      }
    }, String, 'a balance', 6_000);
  }
  private hashAt(block: number): Promise<string | null> { return this.nodes.agreed('eth_getBlockByNumber', [hex(block), false], (b) => (b === null ? null : hash(b.hash)), String, 'a block', 6_000); }
  /** At one block that two companies call final, so that nodes that are not equally far still say the same. */
  private async finalBalance(address: string): Promise<bigint> {
    const final = await this.newest('finalized'), key = address.toLowerCase();
    try {
      const amount = await this.balanceFinal(address, final);
      // Goes on from here when one of the few nodes that keep old states is down later.
      this.seen.delete(key);
      this.seen.set(key, [{ block: final, amount }]);
      for (const k of this.seen.keys()) { if (this.seen.size <= 10_000) break; this.seen.delete(k); }
      return amount;
    } catch (e) { if (!(e instanceof Refused) && !(e instanceof TooFew && e.refused)) throw e; }
    // Too few nodes here keep that state. So the balance is noted now and counts once its block is final.
    const block = await this.newest('latest'), list = this.seen.get(key) ?? [];
    let best: (typeof list)[number] | undefined;
    for (const x of list) if (x.block <= final) best = x;
    if (best?.hash && await this.hashAt(best.block) !== best.hash) best = undefined;
    const kept = list.filter((x) => x.block > final || x === best);
    if ((kept.at(-1)?.block ?? -1) < block) {
      const [own, amount] = await Promise.all([this.hashAt(block), this.balanceAt(address, block).catch((e) => { if (e instanceof Refused) return null; throw e; })]);
      if (own !== null && amount !== null) kept.push({ block, hash: own, amount });
    }
    // Balances in between are not needed one by one.
    if (kept.length > 200) kept.splice(1, kept.length - 200);
    this.seen.set(key, kept);
    return best?.amount ?? 0n;
  }
  /** The newest block that enough companies call final. */
  async height(): Promise<number> { return this.newest('finalized'); }

  /** Hash and transactions of a block, from one node. Asked once for all records in it. */
  private blockOf(node: Node, block: number): Promise<Known | null> {
    const key = `${this.nodes.nodes.indexOf(node)}:${block}`, old = this.blocks.get(key);
    if (old && Date.now() - old.at < 60_000) return old.known;
    const known = node.call('eth_getBlockByNumber', [hex(block), false]).then((b): Known | null => {
      if (b === null) return null;
      if (!Array.isArray(b.transactions) || num(b.number) !== block) throw new Unreachable('A node gave the wrong block');
      return { hash: hash(b.hash), txs: new Set(b.transactions.map((t: unknown) => (typeof t === 'string' ? t.toLowerCase() : ''))) };
    });
    known.catch(() => { if (this.blocks.get(key)?.known === known) this.blocks.delete(key); });
    this.blocks.delete(key);
    this.blocks.set(key, { at: Date.now(), known });
    for (const k of this.blocks.keys()) { if (this.blocks.size <= 64) break; this.blocks.delete(k); }
    return known;
  }
  /** What one node has of it: the bytes and the signer are proven, the block is its word. Null when it is in no block there. */
  private async readAt(node: Node, tx: string, block?: number): Promise<(Read & { hash: string }) | null> {
    let found = await node.call('eth_getTransactionByHash', [tx]) as ChainTx | null;
    // Some nodes forget old transaction IDs but keep the blocks.
    if (!found?.blockNumber && block !== undefined && (await this.blockOf(node, block))?.txs.has(tx)) {
      const whole = await node.call('eth_getBlockByNumber', [hex(block), true]);
      found = (whole?.transactions as ChainTx[] | undefined)?.find((t) => typeof t?.hash === 'string' && t.hash.toLowerCase() === tx) ?? null;
    }
    if (!found?.blockNumber) return null;
    const p = await proven(found, tx);
    if (!p) { if (Number(found.type ?? 0) > 2) return null; throw new Unreachable('A node gave a transaction that does not fit its ID'); }
    if (p.type === 1) return null;
    return { bytes: new Uint8Array(Buffer.from(p.input.slice(2), 'hex')), signer: getAddress(p.from), block: num(found.blockNumber), tx, hash: hash(found.blockHash) };
  }
  /**
   * Being in a block is enough, because an item names each of its transactions. Only the two types of the format count. One node gives the bytes, which
   * prove themselves, and another company must have it in the same block. Null only when enough companies say that there is nothing.
   */
  async read(tx: string, block?: number): Promise<Read | null> {
    if (!TX.test(tx)) return null;
    const { need } = this.nodes, until = Date.now() + 15_000;
    for (let round = 0; ; round++) {
      let why: Error | null = null;
      const none = new Set<string>(), alone = new Set<string>();
      for (const node of this.nodes.order) {
        let found: (Read & { hash: string }) | null;
        try { const answer = this.readAt(node, tx, block); found = await (round || this.nodes.nodes.length < 2 ? answer : node.soon(answer)); } catch (e) { why ??= e as Error; continue; }
        if (!found) { none.add(node.company); continue; }
        const inside = new Set([node.company]), { block: at, hash: own, ...read } = found, there = (a: { value?: Known | null }): boolean => a.value?.hash === own && a.value.txs.has(tx);
        if (inside.size < need) for (const a of await this.nodes.all((n) => (n.company === node.company ? Promise.reject(new Unreachable('the same company')) : this.blockOf(n, at)), (list) => list.some(there))) if (there(a)) inside.add(a.node.company);
        if (inside.size >= need) return { ...read, block: at };
        // Nobody else has it there. The next node may have it in another place, so this one cannot hold up the others.
        alone.add(node.company);
        why = new Disagree('Only one company has this transaction in its block');
      }
      if (none.size >= need && (!alone.size || (Date.now() >= until && none.size > alone.size))) return null;
      if (Date.now() >= until) throw why ?? new Unreachable('Too few nodes answer about a transaction');
      await sleep(Math.min(250 * 2 ** round, 2_000));
    }
  }

  // ---- writing

  async landed(writers: string[], item: Uint8Array): Promise<Landed[]> {
    const { engine } = this, id = toHexText(item), lanes = await engine.look(writers.map((address) => ({ address })));
    try {
      await engine.pass(true);
      const first = new Map<string, Entry>();
      for (const lane of lanes) for (const e of lane.entries.values()) {
        const key = e.state === 'final' && e.ok && e.work.t === 'record' && e.work.item === id ? e.key! : null, old = key && first.get(key);
        // If a number is there twice, the first one counts.
        if (key && (!old || e.block < old.block || (e.block === old.block && e.tx < old.tx))) first.set(key, e);
      }
      return [...first.values()].map(landedOf);
    } finally { await engine.leave(lanes); }
  }

  /**
   * Returns when every record is final. Stopping early is safe at any moment: what is on its way stays in the journal,
   * and the next send with the same wallets picks it up and reports it before anything new is paid.
   */
  async send(records: AsyncIterable<RecordBytes>, options: SendOptions): Promise<void> {
    const { engine, fees, s } = this, { signal } = options;
    if (!options.wallets.length) throw new Error('Sending needs a wallet');
    signal?.throwIfAborted();
    const lanes = await engine.use(options.wallets), main = lanes[0]!;
    /** Known to the caller, or waited for here. */
    const taken = new Set<string>(), mine = new Set<Entry>(), again: RecordBytes[] = [];
    const done = new Set((options.done ?? []).map((d) => `${d.kind}:${d.order}`));
    let reserved = 0n, item: string | null = null;
    const onAbort = () => engine.bell.ring();
    signal?.addEventListener('abort', onAbort, { once: true });

    const wait = (e: Entry) => {
      e.claimed = true;
      // It was held up while nobody could allow more. That is decided again now.
      e.overBudget = 0n;
      e.permit = (more) => { if (reserved + more > options.budget()) return false; reserved += more; return true; };
      mine.add(e);
      reserved += e.reserve;
    };
    /** Hands over what is final, and works out again what the rest can still cost. */
    const report = async () => {
      let left = 0n;
      for (const e of mine) {
        if (e.state === 'taken') {
          mine.delete(e);
          const bytes = engine.dataOf(e), head = bytes && decodeRecord(bytes);
          if (!head) throw e.lane.failure ?? engine.failure ?? new Error('A record lost its place and its data is gone. Send it again.');
          again.push({ kind: head.kind, order: head.order, bytes });
        } else if (e.state === 'final') {
          mine.delete(e);
          if (e.work.t !== 'record') throw new Error('A record was cancelled while it was being sent');
          if (!e.ok) throw new Error(`A transaction landed but failed, and cost ${e.cost}: ${e.tx}`);
          await options.onLanded(landedOf(e));
          if (!e.told) { e.told = true; e.lane.journal.add({ n: e.nonce, e: 'told' }); }
        } else left += e.reserve;
      }
      reserved = left;
    };
    const check = () => {
      signal?.throwIfAborted();
      const failed = engine.failure ?? lanes.find((l) => l.failure)?.failure;
      if (failed) throw failed;
    };

    const source = records[Symbol.asyncIterator]();
    let coming: Promise<{ got: IteratorResult<RecordBytes> } | { error: unknown }> | null = null, ended = false, held: RecordBytes | null = null, finished = false;
    try {
      for (;;) {
        await report();
        check();
        const stuck = lanes.map((l) => l.short);
        const stop = lanes.every((l, i) => !l.waitingCount || stuck[i] !== null) && stuck.some((x) => x !== null);
        held ??= again.shift() ?? null;
        if (!held) {
          if (ended) {
            if (!mine.size) break;
            if (stop) throw lacking(lanes, stuck);
            await engine.bell.wait(500);
            continue;
          }
          coming ??= source.next().then((got) => ({ got }), (error: unknown) => ({ error }));
          const next = await Promise.race([coming, engine.bell.wait(500)]);
          if (!next) continue;
          coming = null;
          if ('error' in next) throw next.error;
          if (next.got.done) { ended = true; continue; }
          held = next.got.value;
        }
        const record: RecordBytes = held, { bytes } = record, head = decodeRecord(bytes);
        if (!head || head.kind !== record.kind || head.order !== record.order) throw new Error('This record does not match its own header');
        if (bytes.length > s.recordBytes) throw new Error(`One record holds at most ${s.recordBytes - HEADER} bytes here`);
        const of = toHexText(head.item), short = `${record.kind}:${record.order}`, key = recordKey(of, record.kind, record.order);
        if (item === null) {
          item = of;
          // What an earlier run signed and nobody was told about counts against the money first.
          for (const l of lanes) for (const e of l.records.values()) if (e.work.t === 'record' && e.work.item === item && !e.told) {
            const k = `${e.work.kind}:${e.work.order}`;
            if (!done.has(k) && !taken.has(k)) { taken.add(k); wait(e); }
          }
        } else if (item !== of) throw new Error('One send holds one item only');
        if (done.has(short)) { held = null; continue; }
        const known = lanes.map((l) => l.records.get(key)).find((e) => e !== undefined);
        if (known) {
          if (known.work.t !== 'record' || known.work.sha !== sha(bytes)) throw new Error('This record was already written with other content');
          if (!mine.has(known) && !taken.has(short)) wait(known);
          taken.add(short);
          held = null;
          continue;
        }

        const lists = record.kind === 2 ? lanes : [main], ready = lists.filter((l, i) => l.waitingCount < s.waiting && l.short === null);
        if (!ready.length) {
          if (stop && lists.every((l) => l.short !== null)) throw lacking(lanes, stuck);
          await engine.bell.wait(500);
          continue;
        }
        await fees.measure();
        const gas = engine.gasFor(bytes.length), extra = fees.dataFeeMost(bytes.length), pause = await engine.room(gas);
        if (pause > 0) { await engine.bell.wait(pause); continue; }
        const offer = await fees.offer(), price = await fees.now();
        const lane = await this.richest(ready, gas * offer.maxFee + extra);
        const most = options.budget() - reserved, can = lane.free() < most ? lane.free() : most;
        const fit = this.fit(offer, price, gas, extra, can);
        if (!fit) {
          // What waits is counted at its highest price, so there may be more once it lands.
          if (lanes.some((l) => l.waitingCount) && !stop) { await engine.bell.wait(500); continue; }
          if (can < most && lane.maybe(gas * (price.base + price.tip) + extra)) { await engine.unsure(lane); continue; }
          throw new NeedsMoney(gas * offer.maxFee + extra);
        }
        check();
        const plan: Plan = { to: main.address, data: `0x${toHexText(bytes)}`, value: 0n, gas, extra };
        taken.add(short);
        wait(engine.start(lane, { t: 'record', item: of, kind: record.kind, order: record.order, sha: sha(bytes) }, plan, fit));
        held = null;
      }
      finished = true;
    } finally {
      signal?.removeEventListener('abort', onAbort);
      for (const e of mine) { e.claimed = false; e.permit = () => false; }
      if (!finished) void Promise.resolve(source.return?.()).catch(() => {});
      await engine.leave(lanes);
    }
  }

  /** The wallet that has the most left, so that all of them run down together. */
  private async richest(lanes: Lane[], cost: bigint): Promise<Lane> {
    await Promise.all(lanes.map(async (l) => { if (!l.balance || Date.now() - l.balance.at > (l.free() < cost ? 500 : 10_000)) await this.engine.refresh(l); }));
    return lanes.reduce((a, b) => { const x = a.free(), y = b.free(); return y > x || (y === x && b.waitingCount < a.waitingCount) ? b : a; });
  }
  /** The usual offer, or one with less room above the price when money is short. Null when even the price of now is too much. */
  private fit(offer: Offer, { base, tip }: Price, gas: bigint, extra: bigint, money: bigint): Offer | null {
    if (gas * offer.maxFee + extra <= money) return offer;
    const highest = money > extra ? (money - extra) / gas : 0n;
    if (highest < base + tip) return null;
    return { maxFee: highest, tip: offer.tip < highest ? offer.tip : highest };
  }

  /**
   * Returns when the payment is final. When the same payment was signed before and never reported, for example because
   * the process ended, that one is finished and returned instead of paying again. A payment with a call is made only once, also after it was reported.
   */
  async transfer(from: Wallet, to: string, amount: Amount | 'all', call?: Call): Promise<{ tx: string; sent: Amount; fee: Amount }> {
    if (!isAddress(to)) throw new Error('This is not an EVM address');
    const target = getAddress(to).toLowerCase() as Hex;
    if (target === from.address.toLowerCase()) throw new Error('A wallet cannot pay itself');
    if (amount !== 'all' && amount <= 0n) throw new Error('The amount must be more than zero');
    const order = call && orderOf(target, amount, call);
    const { engine } = this, lanes = await engine.use([from]), lane = lanes[0]!;
    let e: Entry | null = null;
    try {
      if (order) e = this.called(lane, order) ?? await this.sendCall(lane, order);
      else {
        const earlier = [...lane.entries.values()].filter((x) => x.work.t === 'move' && x.work.to === target && x.work.data === undefined && x.ok && x.state !== 'taken');
        e = earlier.find((x) => !x.told && !x.claimed && x.work.t === 'move' && x.work.amount === String(amount)) ?? null;
        if (e) e.claimed = true;
        else if (amount !== 'all') e = await this.sendSome(lane, target, amount);
        else {
          const made = await this.sendAll(lane, target);
          // Nothing left to send: then an earlier payment to the same place already took all of it.
          e = typeof made === 'bigint' ? earlier.filter((x) => x.work.t === 'move' && (x.work.amount === 'all' || (x.found && !x.told))).at(-1) ?? null : made;
          if (!e) throw new NeedsMoney(made as bigint);
        }
      }
      e.claimed = true;
      e.permit = null;
      if (e.overLimit) { e.overBudget = 0n; e.overLimit = false; }
      while (e.state !== 'final') {
        const failed = lane.failure ?? engine.failure;
        if (failed) throw failed;
        if (e.state === 'taken') throw new Error('The number of this payment was used by another transaction. Nothing was paid.');
        // Its own fee, or that of something signed before it. The payment stays in the journal and goes on with the next call.
        if (lane.short !== null && !(lane.first !== e && lane.first?.claimed)) throw order ? new Error('The price rose while this payment was on its way. It still counts, and goes on when it is asked for again') : lane.lack(lane.short);
        await engine.bell.wait(1_000);
      }
      const told = (): void => { if (!e!.told) { e!.told = true; lane.journal.add({ n: e!.nonce, e: 'told' }); } };
      if (order && (!e.ok || e.work.t !== 'move')) { told(); throw new CallFailed(`The payment to a contract ${e.ok ? 'was cancelled' : 'landed but failed'}, and cost ${e.cost}: ${e.tx}`, e.cost); }
      if (!e.ok) throw new Error(`The payment landed but failed, and cost ${e.cost}: ${e.tx}`);
      if (e.work.t !== 'move') throw new Error('The payment was cancelled');
      told();
      return { tx: e.tx, sent: e.landedAttempt!.value, fee: e.cost };
    } finally {
      if (e) e.claimed = false;
      await engine.leave(lanes);
    }
  }
  async callCost(gas: number): Promise<Amount> { const most = gasOf(gas); return most * (await this.fees.offer()).maxFee + await this.engine.callFee(CALL_BYTES, most); }
  /** The same payment to a contract, signed before. One that failed is over once that was reported. */
  private called(lane: Lane, { to, amount, of }: Order): Entry | null {
    return [...lane.entries.values()].find((x) => x.work.t === 'move' && x.work.data === of && x.work.to === to && x.work.amount === String(amount) && x.state !== 'taken' && (x.ok || !x.told)) ?? null;
  }
  private async sendCall(lane: Lane, order: Order): Promise<Entry> {
    const { to, amount, data, gas, of } = order, extra = await this.engine.callFee((data.length - 2) / 2, gas);
    for (let sure = false; ;) {
      const offer = await this.fees.offer(), price = await this.fees.now();
      await this.engine.refresh(lane);
      const fit = this.fit(offer, price, gas, extra + amount, lane.free());
      // Somebody else in this process may have asked for the same meanwhile.
      if (fit && sure) return this.called(lane, order) ?? this.engine.start(lane, { t: 'move', to, amount: String(amount), data: of }, { to, data, value: amount, gas, extra }, fit);
      if (fit) {
        if (!await this.fees.goes([{ from: lane.address, to, value: hex(amount), data, gas: hex(gas) }])) throw new CallFailed('The contract would not take this payment now, so nothing was sent', 0n);
        this.allowed(gas * fit.maxFee + extra);
        sure = true;
      } else if (lane.waitingCount) await this.settled(lane);
      else if (lane.maybe(amount + gas * (price.base + price.tip) + extra)) await this.engine.unsure(lane);
      else throw new NeedsMoney(amount + gas * offer.maxFee + extra);
    }
  }
  private async sendSome(lane: Lane, to: Hex, amount: bigint): Promise<Entry> {
    for (;;) {
      const { gas, extra } = await this.engine.moveGas(lane.address, to, amount).catch((e) => { throw e instanceof Refused && /insufficient|exceeds/i.test(e.message) ? new NeedsMoney(amount) : e; });
      const offer = await this.fees.offer(), price = await this.fees.now();
      await this.engine.refresh(lane);
      const fit = this.fit(offer, price, gas, extra + amount, lane.free());
      if (fit) { this.allowed(gas * fit.maxFee + extra); return this.engine.start(lane, { t: 'move', to, amount: String(amount) }, { to, data: '0x', value: amount, gas, extra }, fit); }
      if (lane.waitingCount) await this.settled(lane);
      else if (lane.maybe(amount + gas * (price.base + price.tip) + extra)) await this.engine.unsure(lane);
      else throw new NeedsMoney(amount + gas * offer.maxFee + extra);
    }
  }
  /** Gives the fee when the wallet does not even hold that. */
  private async sendAll(lane: Lane, to: Hex): Promise<Entry | bigint> {
    for (let behind = 0; ;) {
      for (const e of lane.waiting) if (e.work.t === 'record') await this.engine.cancel(e); else if (!e.claimed) e.permit = null;
      await this.settled(lane);
      const { count, amount } = await this.engine.exactly(lane);
      if (lane.waitingCount || count !== lane.next) { await this.engine.bell.wait(200); continue; }
      // A payment of nothing can cost less than one that carries something, so that is what is asked about. A node that is behind may not know the money yet.
      const fee = await this.engine.moveGas(lane.address, to, amount > 0n ? 1n : 0n).catch((e) => { if (e instanceof Refused && /insufficient|exceeds/i.test(e.message) && ++behind < 20) return null; throw e; });
      if (!fee) { await this.engine.bell.wait(500); continue; }
      const { gas, extra } = fee, offer = this.fees.flat(await this.fees.offer()), value = amount - gas * offer.maxFee - extra;
      // Somebody else in this process may have used the wallet meanwhile.
      if (lane.waitingCount || count !== lane.next) continue;
      if (value <= 0n) return gas * offer.maxFee + extra;
      this.allowed(gas * offer.maxFee + extra);
      return this.engine.start(lane, { t: 'move', to, amount: 'all' }, { to, data: '0x', value, gas, extra }, offer);
    }
  }
  /** Waits until everything this wallet signed has a place in a block. */
  private async settled(lane: Lane): Promise<void> {
    while (lane.waitingCount) {
      const failed = lane.failure ?? this.engine.failure;
      if (failed) throw failed;
      if (lane.short !== null) throw lane.lack(lane.short);
      await this.engine.bell.wait(500);
    }
  }

  /** A payment with this fee stays below the limit of the caller, or nothing is signed. */
  private allowed(fee: bigint): void { if (this.engine.over(fee)) throw new OverLimit(fee); }
  costs(wallets: string[], item: Uint8Array): { all: Amount; other: Amount } { return this.engine.costs(wallets, toHexText(item)); }

  async close(): Promise<void> { await this.engine.close(); }
}
/** Why none of these wallets goes on. */
const lacking = (lanes: Lane[], short: (bigint | null)[]): NeedsMoney => { const n = short.findIndex((x) => x !== null); return lanes[n]!.lack(short[n]!); };
const landedOf = (e: Entry): Landed => { const w = e.work as Extract<Entry['work'], { t: 'record' }>; return { kind: w.kind, order: w.order, tx: e.tx, block: e.block, fee: e.cost }; };
