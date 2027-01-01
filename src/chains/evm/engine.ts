import { getAddress, keccak256, parseTransaction } from 'viem';
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { NeedsMoney, OverLimit } from '../../connector';
import { decodeRecord } from '../../format/record';
import { Fees, plus, receipt, receiptKey, type Offer, type Receipt } from './fees';
import { holdLists } from '../lock';
import { Journal, type Attempt, type Work } from './journal';
import { big, Disagree, hash, head, hex, Nodes, num, Refused, sleep, Unreachable, voices, type Head, type Hex, type Node } from './nodes';
import { proven, provenBytes, type ChainTx, type Proven } from './proof';
import type { EvmSettings } from './settings';
import { grouped, reached } from './votes';

export const toHexText = (b: Uint8Array): string => Buffer.from(b).toString('hex');
export const sha = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');
export const recordKey = (item: string, kind: number, order: number): string => `${item}:${kind}:${order}`;
const most = (a: bigint, b: bigint): bigint => (a > b ? a : b);
/** What a transaction of this wallet was for, by its signed bytes alone. */
function workOf({ to, value, input }: Pick<Proven, 'to' | 'value' | 'input'>, own: string): Work {
  const bytes = Buffer.from(input.slice(2), 'hex'), record = decodeRecord(bytes);
  if (record) return { t: 'record', item: toHexText(record.item), kind: record.kind, order: record.order, sha: sha(bytes) };
  if (!to) return { t: 'other' };
  if (bytes.length) return { t: 'move', to: to.toLowerCase(), amount: String(value), data: sha(bytes) };
  return to.toLowerCase() === own.toLowerCase() && value === 0n ? { t: 'fill' } : { t: 'move', to: to.toLowerCase(), amount: String(value) };
}

/** What is signed, before the number and the fee are known. */
export interface Plan { to: Hex; data: Hex; value: bigint; gas: bigint; extra: bigint }
/** Numbers a wallet may have in the waiting room of a node beyond what is in blocks. More than this is not believed. */
const MOST_PENDING = 16;
/** More transactions of one wallet than any item here can need. */
const MOST_COUNT = 2_000_000;
/** Blocks read one by one to find an old transaction, and how many at once. */
const MOST_BLOCKS = 20_000, BLOCKS_AT_ONCE = 4;
/** With only one company answering, sending goes on for this long. After that it stops and says why. */
const ALONE_MS = 600_000;

/** One number of one wallet. Whatever happens, at most one transaction can ever land for it. */
export class Entry {
  state: 'waiting' | 'included' | 'final' | 'taken' = 'waiting';
  attempts: Attempt[] = [];
  planned: bigint;
  gas: bigint;
  tx = ''; block = 0; blockHash = ''; cost = 0n; ok = true;
  /** The caller knows the result. */
  told = false;
  /** Somebody in this process waits for it. */
  claimed = false;
  /** Read from the chain, because the journal did not know it. */
  found = false;
  accepted = false;
  /** Raise the fee now, without waiting. */
  hurry = false;
  noFunds = 0;
  refusals = 0; refusal = '';
  sentAt = 0; missingSince = 0; doubt = 0; lost = 0; lookedAt = 0;
  /** Enough companies gave the same receipt. Until then nothing of it is counted or reported. */
  sure = false;
  /** Nodes that took the newest attempt. The others get it again. */
  readonly took = new Set<Node>();
  repeats = 0;
  /** Went to every node a second time, because one that said yes may have lost it. */
  renewed = false;
  /** Since when nodes contradict each other about it. */
  disputed = 0;
  /** Asked before the fee is raised. No means that it would go over the budget. */
  permit: ((more: bigint) => boolean) | null = null;
  overBudget = 0n;
  /** It is a payment, and its fee would go over what the caller allows for those. */
  overLimit = false;
  /** The highest fee before it is signed. */
  fee = 0n;
  constructor(readonly lane: Lane, readonly nonce: number, public work: Work, planned = 0n, gas = 0n) { this.planned = planned; this.gas = gas; }
  get worst(): bigint { return this.attempts.reduce((m, a) => most(m, a.gas * a.maxFee + a.value + a.extra), this.planned); }
  /** The same without the amount that is paid. */
  get worstFee(): bigint { return this.state === 'final' ? this.cost : this.attempts.reduce((m, a) => most(m, a.gas * a.maxFee + a.extra), this.fee); }
  get landedAttempt(): Attempt | undefined { return this.attempts.find((a) => a.tx === this.tx); }
  /** What it takes from the wallet: the real cost once that is known, until then the most it can be. */
  get reserve(): bigint { return this.state === 'waiting' || !this.sure ? this.worst : this.cost + (this.landedAttempt?.value ?? 0n); }
  get key(): string | null { return this.work.t === 'record' ? recordKey(this.work.item, this.work.kind, this.work.order) : null; }
}

export class Lane {
  readonly entries = new Map<number, Entry>();
  readonly open = new Set<Entry>();
  readonly records = new Map<string, Entry>();
  readonly unsettled = new Set<number>();
  account: PrivateKeyAccount | null = null;
  next = 0;
  explained = 0;
  head: { nonce: number; since: number } | null = null;
  balance: { amount: bigint; count: number; at: number } | null = null;
  /** What enough companies say it holds at most. Missing when too few answered. */
  ceiling: { amount: bigint; count: number } | null = null;
  /** Since when nodes differ about whether there is enough. */
  unsure = 0;
  fresh = true;
  users = 0;
  settling = false;
  failure: Error | null = null;
  private tail: Promise<unknown> = Promise.resolve();
  constructor(readonly address: Hex, readonly journal: Journal) {}

  /** One at a time, in order: a wallet's numbers must reach the node in order. */
  turn<T>(work: () => Promise<T>): Promise<T> {
    const run = this.tail.then(work);
    this.tail = run.catch(() => {});
    return run;
  }
  get waitingCount(): number { let n = 0; for (const e of this.open) if (e.state === 'waiting') n++; return n; }
  /** The first number that has no place in a block yet. All later ones wait for it. */
  get first(): Entry | undefined { return this.waiting[0]; }
  /** What the first waiting transaction needs, when it may not have it. */
  get short(): bigint | null { const e = this.first; return e && (e.overBudget > 0n || e.noFunds >= 3) ? e.worst + e.overBudget : null; }
  /** The same as an error. */
  lack(needed: bigint): NeedsMoney { return this.first?.overLimit ? new OverLimit(needed) : new NeedsMoney(needed); }
  get waiting(): Entry[] { return [...this.open].filter((e) => e.state === 'waiting').sort((a, b) => a.nonce - b.nonce); }
  /** What can still be promised. Counts everything that the balance does not show yet at its highest cost. */
  free(balance = this.balance): bigint {
    if (!balance) return 0n;
    let left = balance.amount;
    for (const e of this.open) if (e.nonce >= balance.count) left -= e.worst;
    return left;
  }
  /** Somebody says that there is this much, and too few say that there is not. */
  maybe(cost: bigint): boolean { return !this.ceiling || this.free({ ...this.ceiling, at: 0 }) >= cost; }
  forget(e: Entry): void { const key = e.key; if (key && this.records.get(key) === e) this.records.delete(key); }
  put(e: Entry): void {
    this.entries.set(e.nonce, e);
    if (e.state === 'waiting' || e.state === 'included') this.open.add(e);
    const key = e.key;
    // A record that landed without success is not a record.
    if (key && (e.state !== 'final' || e.ok)) {
      const old = this.records.get(key);
      if (!old || old.state === 'taken' || (old !== e && e.block && old.block && (e.block < old.block || (e.block === old.block && e.tx < old.tx)))) this.records.set(key, e);
    }
  }
}

class Bell {
  private wake: () => void = () => {};
  private next = new Promise<void>((r) => { this.wake = r; });
  ring(): void { const wake = this.wake; this.next = new Promise((r) => { this.wake = r; }); wake(); }
  async wait(ms: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout>;
    await Promise.race([this.next, new Promise<void>((r) => { timer = setTimeout(r, ms); })]);
    clearTimeout(timer!);
  }
}

export class Engine {
  readonly bell = new Bell();
  readonly lanes = new Map<string, Lane>();
  failure: Error | null = null;
  private closed = false;
  private users = 0;
  private passing: Promise<void> | null = null;
  private running: Promise<void> | null = null;
  private unlock: (() => void) | null = null;
  private finalAt = 0;
  /** The moment up to which TAR's share is used up. */
  private usedUntil = 0;
  private perMs = 1;
  /** What wallets cost that are closed again. Only for a caller with a limit. */
  private readonly past = new Map<string, Costs>();

  constructor(readonly nodes: Nodes, readonly fees: Fees, readonly s: EvmSettings, private readonly directory: string, private readonly own: { seal?: Uint8Array; alone?: boolean; left?(): bigint } = {}) {}

  // ---- opening a wallet and finding out what it already did

  /** The folder of the lists, which no other program uses now. */
  private held(): string {
    const folder = join(this.directory, String(this.s.chainId));
    if (!this.own.alone) this.unlock ??= holdLists(join(folder, 'running'));
    return folder;
  }

  /** Opens a wallet. Every open needs one release. */
  private async lane(address: string, secret?: Uint8Array): Promise<Lane> {
    const folder = this.held(), key = address.toLowerCase();
    let lane = this.lanes.get(key);
    if (!lane) { lane = new Lane(getAddress(address), new Journal(folder, key, this.own.seal)); this.load(lane); this.lanes.set(key, lane); }
    const known = lane;
    known.users++;
    try {
      if (secret && !known.account) {
        const account = privateKeyToAccount(`0x${toHexText(secret)}`);
        if (account.address !== known.address) throw new Error('The key does not belong to this address');
        known.account = account;
      }
      await known.turn(() => this.reconcile(known));
      return known;
    } catch (e) { await this.release(known); throw e; }
  }
  /** Everything about a wallet is on disk, so one that nobody uses is closed and read again when it is needed. */
  private async release(lane: Lane): Promise<void> {
    lane.users--;
    await lane.turn(async () => {});
    while (this.passing) await this.passing.catch(() => {});
    const key = lane.address.toLowerCase();
    if (lane.users > 0 || this.lanes.get(key) !== lane) return;
    if (this.own.left) this.past.set(key, this.costsOf(lane));
    this.lanes.delete(key);
    lane.journal.close();
  }
  private costsOf(lane: Lane): Costs {
    const out: Costs = new Map();
    for (const e of lane.entries.values()) {
      const { work: w } = e, fee = e.worstFee;
      // What only the chain knew can also be of another program. A payment counts when it went to one of the wallets that are asked about.
      const of = w.t === 'record' ? w.item : !e.found || w.t === 'fill' ? '' : w.t === 'move' ? w.to : null, sum = (of !== null && out.get(of)) || { all: 0n, other: 0n };
      if (of === null) continue;
      sum.all += fee;
      if (e.state === 'final' && (w.t !== 'record' || !e.ok)) sum.other += fee;
      out.set(of, sum);
    }
    return out;
  }
  /** All fees of these wallets for one item and for payments. One that is not open is read from the disk, and no node is asked. */
  costs(wallets: string[], item: string): { all: bigint; other: bigint } {
    const keys = wallets.map((w) => w.toLowerCase());
    let all = 0n, other = 0n;
    for (const key of keys) {
      const lane = this.lanes.get(key);
      let c = lane ? this.costsOf(lane) : this.past.get(key);
      if (!c) {
        const folder = this.held(), read = new Lane(getAddress(key), new Journal(folder, key, this.own.seal));
        try { this.load(read); } finally { read.journal.close(); }
        this.past.set(key, c = this.costsOf(read));
      }
      for (const of of new Set([item, '', ...keys])) { const sum = c.get(of); if (sum) { all += sum.all; other += sum.other; } }
    }
    return { all, other };
  }
  /** The caller has one limit for everything, and a payment with this much more of a fee would go over it. */
  over(more: bigint): boolean { return more > 0n && this.own.left !== undefined && more > this.own.left(); }
  private load(lane: Lane): void {
    for (const l of lane.journal.lines) {
      const e = lane.entries.get(l.n);
      if (l.e === 'try' || l.e === 'found') {
        const a: Attempt = { tx: l.a.tx as Hex, gas: BigInt(l.a.gas), maxFee: BigInt(l.a.maxFee), tip: BigInt(l.a.tip), value: BigInt(l.a.value), extra: BigInt(l.a.extra), blank: l.a.blank === 'true' };
        const entry = e && l.e === 'try' ? e : new Entry(lane, l.n, l.w, 0n, a.gas);
        entry.attempts.push(a); entry.gas = a.gas; entry.found = l.e === 'found';
        // Only a send that is running now may pay more for a record.
        if (l.w.t === 'record') entry.permit = () => false;
        lane.put(entry);
      } else if (e && l.e === 'final') this.setFinal(e, l.tx, l.block, BigInt(l.cost), l.ok);
      else if (e && l.e === 'taken') { e.state = 'taken'; lane.open.delete(e); lane.entries.delete(l.n); lane.forget(e); }
      else if (e && l.e === 'told') e.told = true;
    }
    lane.journal.lines.length = 0;
    lane.journal.tidy((nonce) => { const e = lane.entries.get(nonce); return e !== undefined && lane.open.has(e); });
  }
  /** `agreed` is what enough companies reach, or the word of the only one that answers. `highest` is what anybody says. */
  private async counts(lane: Lane): Promise<{ agreed: number; highest: number }> {
    const said = voices(await this.nodes.every('eth_getTransactionCount', [lane.address, 'latest'], num));
    if (!said.length) throw new Unreachable('No node answered');
    return { agreed: reached(said, this.nodes.need) ?? said[0]!.value, highest: Math.max(...said.map((v) => v.value)) };
  }
  /** Before a wallet is used, enough companies must agree on how much it has written. */
  private async counted(lane: Lane): Promise<number> {
    const n = await this.nodes.agreed('eth_getTransactionCount', [lane.address, 'latest'], num, String, 'how much a wallet has sent', 20_000);
    if (n > MOST_COUNT) throw new Error('A wallet cannot have sent this much');
    return n;
  }
  /** Waiting rooms differ from node to node, so the highest number counts, but only a little above what is in blocks. `sure` is what enough companies say. */
  private async pending(lane: Lane, mined: number): Promise<{ most: number; sure: number }> {
    const said = voices(await this.nodes.every('eth_getTransactionCount', [lane.address, 'pending'], num));
    const fit = (n: number): number => Math.min(Math.max(n, mined), mined + MOST_PENDING);
    return { most: fit(Math.max(mined, ...said.map((v) => v.value))), sure: fit(reached(said, this.nodes.need) ?? mined) };
  }
  /** Every number the chain has seen must be explained: by the journal, or else by finding the transaction. Otherwise something could be paid twice. */
  private async reconcile(lane: Lane): Promise<void> {
    let highestFinal = -1;
    if (lane.fresh) await this.prove(lane);
    if (lane.fresh) for (const e of lane.entries.values()) if (e.state === 'final' && e.nonce > highestFinal) highestFinal = e.nonce;
    let mined = 0;
    for (let round = 0; ; round++) {
      mined = await this.counted(lane);
      if (mined > highestFinal) break;
      if (round === 10) throw new Error('The journal says more was written than the chain knows. Wrong journal or wrong chain.');
      await sleep(1_000);
    }
    const { most } = await this.pending(lane, mined);
    await this.explain(lane, mined);
    let highest = -1;
    for (const e of lane.open) if (e.nonce > highest) highest = e.nonce;
    lane.next = Math.max(lane.next, mined, most, highest + 1);
    for (let n = mined; n < lane.next; n++) {
      const e = lane.entries.get(n);
      if (!e || (e.state === 'waiting' && e.attempts.length && !e.attempts.some((a) => lane.journal.kept(n, a.tx)))) lane.unsettled.add(n);
    }
    lane.fresh = false;
  }
  /**
   * The list says what was signed, and the signed bytes beside it prove that. Only what they say is signed again with a higher fee. When they do not carry
   * the signature of this wallet for this number, nothing was signed here and the number counts as unknown. Bytes that are missing are looked for by their hash.
   */
  private async prove(lane: Lane): Promise<void> {
    for (const e of [...lane.open]) {
      const good: Attempt[] = [];
      let work = e.work;
      for (const a of e.attempts) {
        const raw = lane.journal.kept(e.nonce, a.tx), t = raw && await provenBytes(raw);
        if (!raw) { good.push(a); continue; }
        if (!t || t.from !== lane.address || t.nonce !== e.nonce || t.chain !== this.s.chainId) continue;
        const real = workOf(t, lane.address);
        good.push({ ...a, gas: t.gas, maxFee: t.maxFee, tip: t.tip, value: t.value, blank: real.t === 'fill' });
        if (real.t !== 'fill') work = real.t === 'move' && e.work.t === 'move' && e.work.amount === 'all' ? { ...real, amount: 'all' } : real;
      }
      lane.forget(e);
      if (good.length) { e.attempts = good; e.gas = good.at(-1)!.gas; e.work = work; lane.put(e); continue; }
      lane.entries.delete(e.nonce); lane.open.delete(e);
    }
  }
  private async explain(lane: Lane, mined: number): Promise<void> {
    const unknown = new Set<number>();
    for (let n = lane.explained; n < mined; n++) if (!lane.entries.has(n)) unknown.add(n);
    if (unknown.size) for (const f of await this.identify(lane.address, unknown)) await this.adopt(lane, f.tx, f.receipt);
    lane.explained = Math.max(lane.explained, mined);
  }
  /** Before anything new is signed, numbers whose transaction is unknown must be decided one way or the other. */
  private async settle(lane: Lane): Promise<void> {
    const until = Date.now() + this.s.stuckMs * 2;
    lane.settling = true;
    try { while (lane.unsettled.size) {
      const mined = await this.counted(lane);
      await this.explain(lane, mined);
      const over = Date.now() >= until, { sure } = over ? await this.pending(lane, mined) : { sure: 0 };
      for (const n of [...lane.unsettled].sort((a, b) => a - b)) {
        if (n < mined) { lane.unsettled.delete(n); continue; }
        if (!over) continue;
        // Only one node speaks of it. Whatever it is, the next thing signed here gets the same number, so only one of them can ever land.
        if (n >= sure && ![...lane.entries.keys()].some((k) => k >= n)) { lane.unsettled.delete(n); lane.next = Math.min(lane.next, n); continue; }
        const { gas, extra } = await this.moveGas(lane.address, lane.address, 0n), old = lane.entries.get(n), e = old ?? new Entry(lane, n, { t: 'fill' }, 0n, gas);
        const now = await this.fees.offer(), last = old?.attempts.at(-1), offer = last ? await this.fees.raise(last) : { maxFee: now.maxFee * 2n < this.s.mostFee ? now.maxFee * 2n : this.s.mostFee, tip: now.tip * 2n < this.s.mostTip ? now.tip * 2n : this.s.mostTip };
        if (!offer) throw new Error('A number of this wallet is held up, and a higher fee would go over the limit of this network');
        if (this.over(gas * offer.maxFee + extra - e.worstFee)) throw new OverLimit(gas * offer.maxFee + extra);
        e.fee = most(e.fee, gas * offer.maxFee + extra);
        await this.sign(e, { to: lane.address, data: '0x', value: 0n, gas, extra }, offer, true);
        lane.put(e);
        await this.push(e);
        lane.unsettled.delete(n);
      }
      if (lane.unsettled.size) await sleep(this.s.pollMs);
    } } finally { lane.settling = false; }
  }

  /**
   * Finds the transactions behind some numbers of a wallet. Nodes keep no list for an address, so this asks for the count at older blocks, and reads
   * block by block where a node no longer knows that. One node leads the search, and the next one takes over what it did not find. What is found carries
   * the signature of the wallet, and enough companies must have it in the same block.
   */
  async identify(address: Hex, wanted: Set<number>): Promise<{ tx: Proven; receipt: Receipt }[]> {
    const found = new Map<number, { tx: Proven; receipt: Receipt }>();
    let last: Error | null = null;
    for (let round = 0; round < 3 && found.size < wanted.size; round++) {
      if (round) await sleep(1_000);
      for (const node of this.nodes.order) {
        if (found.size === wanted.size) break;
        try { await this.search(node, address, wanted, found); } catch (e) { if (!(e instanceof Unreachable) && !(e instanceof Refused)) throw e; last = e; }
      }
    }
    if (found.size < wanted.size) {
      const text = `Could not find ${wanted.size - found.size} earlier transactions of a wallet, so nothing new is sent`;
      throw last instanceof Unreachable ? new Unreachable(`${text}: ${last.message}`) : new Error(text);
    }
    return [...found.values()].sort((a, b) => a.tx.nonce - b.tx.nonce);
  }
  private async search(node: Node, address: Hex, wanted: ReadonlySet<number>, found: Map<number, { tx: Proven; receipt: Receipt }>): Promise<void> {
    const missing = (): number[] => [...wanted].filter((n) => !found.has(n)), own = address.toLowerCase(), few = new Few(BLOCKS_AT_ONCE);
    const readBlock = (block: number): Promise<void> => few.run(async () => {
      const whole = await node.call('eth_getBlockByNumber', [hex(block), true]);
      if (!Array.isArray(whole?.transactions)) throw new Unreachable('A block could not be read');
      for (const t of whole.transactions as ChainTx[]) {
        if (typeof t?.from !== 'string' || t.from.toLowerCase() !== own) continue;
        const tx = await proven(t);
        if (!tx || tx.from.toLowerCase() !== own || !wanted.has(tx.nonce)) continue;
        const seen = await this.receipts(tx.hash);
        if (!seen.sure) throw new Unreachable('Only one node knows an earlier transaction');
        found.set(tx.nonce, { tx, receipt: seen.sure });
      }
    });
    const countAt = async (block: number): Promise<number> => num(await node.call('eth_getTransactionCount', [address, hex(block)]));
    let lowest = Infinity, highest = -1;
    for (const n of missing()) { lowest = Math.min(lowest, n); highest = Math.max(highest, n); }
    let low = 0, lowCount = -1;
    for (let round = 0; round < 20; round++) {
      if (round) await sleep(500);
      low = num(await node.call('eth_blockNumber', []));
      lowCount = await countAt(low).catch((e) => { if (e instanceof Refused) return -1; throw e; });
      if (lowCount > highest) break;
    }
    let known = lowCount >= 0;
    const split = async (a: number, ca: number, b: number, cb: number): Promise<void> => {
      if (ca === cb || !missing().some((n) => n >= ca && n < cb)) return;
      if (b - a === 1) return readBlock(b);
      const m = a + Math.floor((b - a) / 2), cm = await countAt(m);
      if (cm < ca || cm > cb) throw new Unreachable('A node contradicts itself');
      await Promise.all([split(a, ca, m, cm), split(m, cm, b, cb)]);
    };
    for (let step = 64; known && lowCount > lowest && low > 0; step *= 2) {
      const below = Math.max(0, low - step);
      let count: number;
      try { count = await countAt(below); await split(below, count, low, lowCount); } catch (e) { if (!(e instanceof Refused)) throw e; known = false; break; }
      low = below; lowCount = count;
    }
    // From here down the node does not know old counts any more.
    for (let block = low, read = 0; missing().length && block >= 0 && read < MOST_BLOCKS; block -= BLOCKS_AT_ONCE, read += BLOCKS_AT_ONCE) {
      await Promise.all(Array.from({ length: Math.min(BLOCKS_AT_ONCE, block + 1) }, (_, i) => readBlock(block - i)));
    }
  }
  /** What the nodes say about a transaction. `sure` when enough companies give the same receipt, `any` when somebody gives one, `against` when somebody has none or another one. */
  private async receipts(tx: string): Promise<{ sure: Receipt | null; any: Receipt | null; against: boolean }> {
    const answers = await this.nodes.every('eth_getTransactionReceipt', [tx], (r) => receipt(r, tx)), said = voices(answers), some = said.filter((v) => v.value !== null) as { from: string; value: Receipt }[];
    if (!said.length) throw answers[0]!.error!;
    const [best, other] = grouped(some, receiptKey), sure = best && best.companies.size >= this.nodes.need && best.companies.size > (other?.companies.size ?? 0) ? best.value : null;
    return { sure, any: best?.value ?? null, against: some.length < said.length || !!other };
  }
  private async adopt(lane: Lane, tx: Proven, receipt: Receipt): Promise<Entry> {
    const { nonce } = tx, work = workOf(tx, lane.address);
    const e = new Entry(lane, nonce, work, 0n, tx.gas), a: Attempt = { tx: tx.hash, gas: tx.gas, maxFee: tx.maxFee, tip: tx.tip, value: tx.value, extra: 0n, blank: false };
    lane.journal.add({ n: nonce, e: 'found', w: work, a: text(a) });
    e.attempts.push(a);
    e.found = true;
    lane.put(e);
    await this.include(e, receipt, true);
    lane.put(e);
    return e;
  }

  // ---- sending

  /** Wallets to send from, ready. Each use needs one leave. */
  async use(wallets: { address: string; secret: Uint8Array }[]): Promise<Lane[]> {
    const lanes = await this.look(wallets);
    try {
      await Promise.all(lanes.map((l) => l.turn(() => this.settle(l))));
      return lanes;
    } catch (e) { await this.leave(lanes); throw e; }
  }
  /** The same without keys, to see what they already did. */
  async look(wallets: { address: string; secret?: Uint8Array }[]): Promise<Lane[]> {
    if (new Set(wallets.map((w) => w.address.toLowerCase())).size !== wallets.length) throw new Error('The same wallet is named twice');
    if (this.closed) throw new Error('The connector is closed');
    this.users++;
    const all = await Promise.allSettled(wallets.map((w) => this.lane(w.address, w.secret)));
    const lanes = all.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : [])), bad = all.find((r) => r.status === 'rejected');
    if (bad) { await this.leave(lanes); throw bad.reason; }
    // The nodes just answered, so an old failure is over.
    this.failure = null;
    this.watchOn();
    return lanes;
  }
  private watchOn(): void { this.running ??= this.run().finally(() => { this.running = null; if (this.users > 0) this.watchOn(); }); }
  async leave(lanes: Lane[]): Promise<void> {
    this.users--;
    await Promise.all(lanes.map((l) => this.release(l)));
  }
  async close(): Promise<void> {
    this.closed = true;
    this.users = 0;
    this.fail(new Error('The connector was closed'));
    await this.running;
    await Promise.all([...this.lanes.values()].map((l) => l.turn(async () => {})));
    while (this.passing) await this.passing.catch(() => {});
    for (const l of this.lanes.values()) l.journal.close();
    this.lanes.clear();
    this.unlock?.();
    this.unlock = null;
  }

  /** The count comes first: whatever lands in between is then counted twice, never forgotten. */
  private readonly purse = (lane: Lane) => async (n: Node): Promise<{ count: number; amount: bigint }> => {
    const count = num(await n.call('eth_getTransactionCount', [lane.address, 'latest']));
    return { count, amount: big(await n.call('eth_getBalance', [lane.address, 'latest'])) };
  };
  /** What the wallet holds. When nodes differ, what counts is what enough companies leave free to spend. */
  async refresh(lane: Lane): Promise<void> {
    const said = voices(await this.nodes.all(this.purse(lane))).map((v) => ({ ...v, free: lane.free({ ...v.value, at: 0 }) }));
    if (!said.length) throw new Unreachable('No node answered');
    const free = reached(said.map((v) => ({ from: v.from, value: v.free })), this.nodes.need), of = said.find((v) => v.free === free) ?? said.reduce((a, b) => (b.free < a.free ? b : a));
    const most = reached(said.map((v) => ({ from: v.from, value: -v.free })), this.nodes.need), top = most === null ? undefined : said.find((v) => v.free === -most);
    lane.balance = { ...of.value, at: Date.now() };
    lane.ceiling = top ? top.value : null;
    if (free !== null && free === -(most ?? 0n)) lane.unsure = 0;
  }
  /** Nodes differ about whether a wallet holds enough. Asking for money would be wrong then, so this waits for a while and then says why. */
  async unsure(lane: Lane): Promise<void> {
    lane.unsure ||= Date.now();
    if (Date.now() - lane.unsure > 60_000) { lane.unsure = 0; throw new Disagree('The nodes do not agree about what a wallet holds, so nothing is sent'); }
    await sleep(Math.max(200, Math.min(2_000, this.s.pollMs * 2)));
    await this.refresh(lane);
  }
  /** The same, to the last unit, for a wallet that has nothing on its way. */
  async exactly(lane: Lane): Promise<{ count: number; amount: bigint }> {
    const b = await this.nodes.agree(this.purse(lane), (v) => `${v.count}:${v.amount}`, 'what a wallet holds', 20_000);
    lane.balance = { ...b, at: Date.now() };
    return b;
  }
  async moveGas(from: string, to: string, value: bigint): Promise<{ gas: bigint; extra: bigint }> {
    const gas = await this.fees.moveGas([{ from, to, value: hex(value) }]), fee = await this.fees.transferDataFee(gas);
    return { gas: this.spare(gas), extra: plus(fee, 20) };
  }
  /** The fee for the data of a call, with room for a change before it lands. */
  async callFee(bytes: number, gas: bigint): Promise<bigint> { return plus(await this.fees.transferDataFee(gas, bytes), 20); }
  /** On nitro a part of the gas follows the price of another chain. What is not used is not paid. */
  private spare(gas: bigint): bigint { return this.s.kind === 'nitro' ? plus(gas, 10) : gas; }
  gasFor(bytes: number): bigint { return this.spare(this.fees.limitFor(bytes)); }

  /** Milliseconds until there is room for this much gas in TAR's share, over all saves on this network together. */
  async room(gas: bigint): Promise<number> {
    this.perMs = Math.max(1, await this.fees.allowed() / 1000);
    const early = this.usedUntil - Date.now();
    if (early > 0) return early;
    if (this.s.kind === 'nitro') return 0;
    let used = 0n;
    for (const l of this.lanes.values()) for (const e of l.open) if (e.state === 'waiting') used += e.gas;
    return used === 0n || used + gas <= (await this.fees.now()).blockGas / BigInt(this.s.share) * BigInt(this.s.ahead) ? 0 : this.s.pollMs;
  }

  /** The number is taken at once. Signing, writing down and sending follow in the wallet's own order. */
  start(lane: Lane, work: Work, plan: Plan, offer: Offer): Entry {
    const e = new Entry(lane, lane.next++, work, plan.gas * offer.maxFee + plan.value + plan.extra, plan.gas);
    e.fee = plan.gas * offer.maxFee + plan.extra;
    lane.unsure = 0;
    lane.put(e);
    // A late turn is made up for, up to a quarter of a second.
    if (work.t === 'record') this.usedUntil = Math.max(Date.now() - 250, this.usedUntil) + Math.min(60_000, Number(plan.gas) / this.perMs);
    lane.turn(async () => {
      try {
        if (lane.failure ?? this.failure) return this.discard(e);
        await this.sign(e, plan, offer);
        await this.push(e);
      } catch (x) {
        if (!e.attempts.length) this.discard(e);
        lane.failure ??= x as Error;
        this.bell.ring();
      }
    });
    return e;
  }
  /** Gives back a number that was never signed. All later ones are given back too, because the wallet has failed. */
  private discard(e: Entry): void {
    e.state = 'taken';
    e.lane.entries.delete(e.nonce);
    e.lane.open.delete(e);
    e.lane.forget(e);
    e.lane.next = Math.min(e.lane.next, e.nonce);
    this.bell.ring();
  }
  private fail(e: Error): void { this.failure ??= e; this.bell.ring(); }

  private async sign(e: Entry, plan: Plan, offer: Offer, blank = false): Promise<void> {
    if (!e.lane.account) throw new Error('No key for this wallet');
    const raw = await e.lane.account.signTransaction({
      type: 'eip1559', chainId: this.s.chainId, nonce: e.nonce, to: plan.to, data: plan.data, value: plan.value,
      gas: plan.gas, maxFeePerGas: offer.maxFee, maxPriorityFeePerGas: offer.tip,
    });
    const tx = keccak256(raw), a: Attempt = { tx, gas: plan.gas, maxFee: offer.maxFee, tip: offer.tip, value: plan.value, extra: plan.extra, blank };
    // On disk first, then out. After a crash the same bytes go out again, with the same number.
    e.lane.journal.keep(e.nonce, tx, raw);
    e.lane.journal.add({ n: e.nonce, e: 'try', w: e.work, a: text(a) });
    e.attempts.push(a);
    e.gas = plan.gas;
    e.accepted = false; e.hurry = false; e.took.clear(); e.repeats = 0; e.renewed = false;
  }
  /** Goes to every node that did not take it yet. The same bytes can only count once, so this is always safe. */
  private async push(e: Entry): Promise<void> {
    const last = e.attempts.at(-1), raw = last && e.lane.journal.kept(e.nonce, last.tx);
    if (!raw || e.state === 'final' || e.state === 'taken') return;
    e.sentAt = Date.now();
    const { accepted, errors } = await this.nodes.broadcast(raw, e.took, (node) => { if (e.attempts.at(-1) === last) e.took.add(node); });
    e.sentAt = Date.now();
    if (accepted) { e.accepted = true; e.noFunds = 0; e.refusals = 0; return; }
    if (e.state !== 'waiting' || e.took.size) return;
    const no = errors.filter((x) => x.error instanceof Refused).map((x) => ({ from: x.from, m: x.error.message })), all = new Set(no.map((x) => x.from)).size >= this.nodes.needSent;
    // What one company says about it changes nothing. Its age decides then.
    const says = (what: RegExp): string | undefined => { const own = no.filter((x) => what.test(x.m)); return new Set(own.map((x) => x.from)).size >= this.nodes.needSent ? own[0]!.m : undefined; };
    if (no.some((x) => /nonce too low|nonce.*(already|lower)|invalid nonce/i.test(x.m))) { e.accepted = true; return; }
    const large = says(/oversized|too large|exceeds.*size|size.*exceed/i);
    if (large) { e.lane.failure = new Error(`The network refuses a transaction of this size: ${large}`); this.bell.ring(); return; }
    if (says(/insufficient (funds|balance)/i)) { e.noFunds++; this.bell.ring(); return; }
    if (says(/intrinsic|floor|gas (limit )?too low|out of gas/i)) { this.fees.outdated(); e.hurry = true; return; }
    if (says(/underpriced|less than block base fee|fee cap|below (the )?(minimum|base)|fee too low|max fee per gas/i)) { e.hurry = true; return; }
    if (all) e.refusal = no[0]!.m;
    // Silence says nothing. The chain is asked again in the next round.
    if (all && ++e.refusals >= 30) { e.lane.failure = new Error(`Every node refuses a transaction: ${e.refusal}`); this.bell.ring(); }
  }
  /** Nodes that did not take it get it again, less and less often. */
  private again(e: Entry): boolean { return e.took.size < this.nodes.takers && this.rested(e); }
  private rested(e: Entry): boolean { return Date.now() - e.sentAt > Math.min(60_000, Math.max(1_000, this.s.pollMs * 10) * 2 ** Math.min(e.repeats, 6)); }
  private async repeat(e: Entry): Promise<void> { e.repeats++; await this.push(e); }
  private async raise(e: Entry): Promise<void> {
    const last = e.attempts.at(-1)!, raw = e.lane.journal.kept(e.nonce, last.tx);
    if (!raw || e.state !== 'waiting' || !e.lane.account) return;
    const old = parseTransaction(raw), data = old.data ?? '0x', offer = await this.fees.raise(last), now = await this.fees.now();
    // Far above the market already, or at the limit: then it goes out again as it is. Every node gets it, because one may have lost it.
    if (!offer || (last.maxFee > plus(now.base + now.tip, this.s.headroomPercent) * 4n && last.tip > now.tip * 4n)) { e.took.clear(); e.hurry = false; await this.push(e); return; }
    let gas: bigint, extra: bigint;
    if (data === '0x') ({ gas, extra } = await this.moveGas(e.lane.address, old.to!, last.value > 0n ? 1n : 0n));
    // A contract gets the same gas, because with less it could do something else.
    else if (e.work.t === 'move') { gas = last.gas; extra = await this.callFee((data.length - 2) / 2, gas); }
    else { await this.fees.measure(); const size = (data.length - 2) / 2; gas = this.gasFor(size); extra = this.fees.dataFeeMost(size); }
    // What was set aside for the data fee is not in the signed bytes, so it can lower the amount and never raise it.
    let value = last.value;
    if (e.work.t === 'move' && e.work.amount === 'all' && !last.blank) value += last.gas * last.maxFee - gas * offer.maxFee + (last.extra < extra ? last.extra - extra : 0n);
    if (value < 0n) return;
    const more = gas * offer.maxFee + extra + value - e.worst, fee = gas * offer.maxFee + extra - e.worstFee;
    if ((e.work.t !== 'record' || last.blank) && this.over(fee)) { e.overBudget = fee; e.overLimit = true; this.bell.ring(); return; }
    e.fee = most(e.fee, gas * offer.maxFee + extra);
    if (more > 0n) {
      if (e.permit && !e.permit(more)) { e.overBudget = more; this.bell.ring(); return; }
      await this.refresh(e.lane);
      if (e.lane.free() < more) { if (!e.lane.maybe(more)) { e.noFunds++; this.bell.ring(); } e.took.clear(); await this.push(e); return; }
    }
    e.overBudget = 0n; e.overLimit = false;
    await this.sign(e, { to: old.to as Hex, data, value, gas, extra }, offer, last.blank);
    await this.push(e);
  }
  /** Replaces a record that waits with an empty transaction of the same number, which costs very little. If the record is faster, it simply lands. */
  async cancel(e: Entry): Promise<void> {
    await e.lane.turn(async () => {
      const last = e.attempts.at(-1);
      if (e.state !== 'waiting' || !last || last.blank) return;
      const { gas, extra } = await this.moveGas(e.lane.address, e.lane.address, 0n), offer = await this.fees.raise(last);
      // At the limit of the network it cannot be replaced, so it lands or waits.
      if (!offer || this.over(gas * offer.maxFee + extra - e.worstFee)) return;
      e.fee = most(e.fee, gas * offer.maxFee + extra);
      await this.sign(e, { to: e.lane.address, data: '0x', value: 0n, gas, extra }, offer, true);
      await this.push(e);
    });
  }
  /** The signed bytes of something that did not get its number. */
  dataOf(e: Entry): Uint8Array | null {
    for (const a of e.attempts) {
      const raw = a.blank ? null : e.lane.journal.kept(e.nonce, a.tx);
      if (raw) return new Uint8Array(Buffer.from((parseTransaction(raw).data ?? '0x').slice(2), 'hex'));
    }
    return null;
  }

  // ---- watching

  private async run(): Promise<void> {
    this.nodes.heardAt = Date.now();
    while (this.users > 0) {
      try { await this.pass(); if (!this.closed) this.failure = null; } catch (e) { if (!(e instanceof Unreachable) && !(e instanceof Refused)) this.fail(e as Error); }
      const quiet = Date.now() - this.nodes.heardAt;
      if (quiet > ALONE_MS) this.fail(new Unreachable(`Too few nodes have answered for ${Math.round(quiet / 60_000)} minutes. Nothing is lost, and it goes on when they do`));
      await sleep(this.s.pollMs);
    }
  }
  /** One look at the chain for all wallets. Never two at once. */
  async pass(now = false): Promise<void> {
    if (now) { this.finalAt = 0; while (this.passing) await this.passing.catch(() => {}); }
    return (this.passing ??= (async () => {
      await Promise.all([...this.lanes.values()].filter((l) => l.open.size).map((l) => this.watch(l)));
      if (Date.now() - this.finalAt >= Math.min(5_000, this.s.pollMs * 3)) { this.finalAt = Date.now(); await this.finality(); }
    })().finally(() => { this.passing = null; }));
  }
  private async watch(lane: Lane): Promise<void> {
    const { agreed, highest } = await this.counts(lane), signed = lane.waiting.filter((e) => e.attempts.length);
    await Promise.all(signed.filter((e) => e.nonce < agreed).map((e) => this.lookFor(e)));
    for (const e of [...lane.open]) if (e.state === 'included') {
      if (e.nonce < (e.sure ? highest : agreed)) e.doubt = 0;
      else if (++e.doubt >= 3) await this.recheck(e);
    }
    const waiting = lane.waiting.filter((e) => e.attempts.length && e.nonce >= agreed), first = waiting[0];
    if (!first || !lane.account || lane.settling) return;
    if (lane.head?.nonce !== first.nonce) lane.head = { nonce: first.nonce, since: Date.now() };
    const age = Date.now() - lane.head.since;
    // One node may already know that it landed. Then a higher fee would only be wasted effort, but one node cannot forbid it for ever.
    const landing = first.nonce < highest && age < this.s.stuckMs * 5;
    if (!landing && (first.hurry || age > this.s.stuckMs)) {
      if (Date.now() - first.sentAt < Math.min(1_000, this.s.pollMs * 2)) return;
      await lane.turn(() => this.raise(first));
      lane.head.since = Date.now();
      return;
    }
    if (first.accepted && !first.renewed && age > this.s.stuckMs / 2) { first.renewed = true; first.took.clear(); await lane.turn(() => this.repeat(first)); return; }
    for (const e of waiting) if (e.accepted ? this.again(e) : Date.now() - e.sentAt > Math.min(2_000, this.s.pollMs * 5)) await lane.turn(() => this.repeat(e));
  }
  private async lookFor(e: Entry): Promise<void> {
    // The receipt of one node while others say no is asked for again, but not all the time.
    if (Date.now() - e.lookedAt < (e.disputed ? Math.max(this.s.pollMs, 1_000) : 0)) return;
    e.lookedAt = Date.now();
    if (await this.found(e)) return;
    e.missingSince ||= Date.now();
    if (Date.now() - e.missingSince < Math.max(this.s.pollMs * 10, 2_000)) return;
    // The number is used, but by none of ours.
    const [other] = await this.identify(e.lane.address, new Set([e.nonce]));
    if (!other) return;
    if (e.attempts.some((a) => a.tx === other.tx.hash)) return this.include(e, other.receipt, true);
    if (!await this.settled(other.receipt)) return;
    e.state = 'taken';
    e.lane.open.delete(e);
    e.lane.journal.add({ n: e.nonce, e: 'taken' });
    e.lane.forget(e);
    await this.adopt(e.lane, other.tx, other.receipt);
    this.bell.ring();
  }
  /** Looks for any of its attempts. True when it is in a block as far as anybody who answers can tell. */
  private async found(e: Entry): Promise<boolean> {
    let doubt = false;
    for (const a of [...e.attempts].reverse()) {
      const { sure, any, against } = await this.receipts(a.tx);
      if (sure) { await this.include(e, sure, true); return true; }
      if (any && !against) { await this.include(e, any, false); return true; }
      doubt ||= any !== null;
    }
    if (doubt) {
      e.disputed ||= Date.now();
      if (e.state === 'included' && !e.sure) e.state = 'waiting';
      // Whoever does not know it gets it again.
      if (this.rested(e)) { e.took.clear(); void this.repeat(e).catch(() => {}); }
      if (Date.now() - e.disputed > ALONE_MS) this.fail(new Disagree('The nodes do not agree about a transaction, so it is not reported as saved and nothing is paid again'));
    }
    return doubt;
  }
  private async include(e: Entry, r: Receipt, sure: boolean): Promise<void> {
    const cost = await this.fees.paid(r);
    if (e.state === 'final' || e.state === 'taken') return;
    e.cost = cost; e.sure = sure;
    e.tx = r.tx; e.block = r.block; e.blockHash = r.blockHash; e.ok = r.ok;
    e.state = 'included'; e.missingSince = 0; e.doubt = 0; e.lost = 0; e.overBudget = 0n; e.noFunds = 0;
    if (sure) e.disputed = 0;
    this.bell.ring();
  }
  /** A block can still be replaced before it is final. Then the same bytes go out again. */
  private async recheck(e: Entry): Promise<void> {
    e.doubt = 0; e.lost = 0;
    e.state = 'waiting'; e.sure = false;
    if (await this.found(e)) { this.bell.ring(); return; }
    e.accepted = false; e.sentAt = 0; e.took.clear(); e.lane.head = null;
    this.bell.ring();
  }
  /** The newest final block of each node, by its own word, and its hash of any block up to there. */
  private async heads(): Promise<{ node: Node; final: Head; at(block: number): Promise<string | null> }[]> {
    const answers = await this.nodes.every('eth_getBlockByNumber', ['finalized', false], head);
    return answers.filter((a) => a.value !== undefined).map(({ node, value }) => {
      const known = new Map<number, Promise<string | null>>([[value!.number, Promise.resolve(value!.hash)]]);
      return { node, final: value!, at: (block) => {
        let h = known.get(block);
        if (!h) known.set(block, (h = node.call('eth_getBlockByNumber', [hex(block), false]).then((b) => (b === null ? null : hash(b.hash))).catch((x) => { if (x instanceof Unreachable || x instanceof Refused) return null; throw x; })));
        return h;
      } };
    });
  }
  /** Enough companies call this block final and know it under the same hash. */
  private async settled(r: { block: number; blockHash: string }, heads?: Awaited<ReturnType<Engine['heads']>>): Promise<boolean> {
    const list = (heads ?? await this.heads()).filter((h) => h.final.number >= r.block), same = new Set<string>();
    // A slow node holds nothing up when the others are enough.
    return new Promise((done, failed) => {
      Promise.all(list.map(async (h) => { if (await h.at(r.block) === r.blockHash && same.add(h.node.company).size >= this.nodes.need) done(true); })).then(() => done(same.size >= this.nodes.need), failed);
    });
  }
  async finality(): Promise<void> {
    const open = [...this.lanes.values()].flatMap((l) => [...l.open].filter((e) => e.state === 'included'));
    if (!open.length) return;
    // What only one company knows so far needs a second one, whatever its block.
    await Promise.all(open.filter((e) => !e.sure).map((e) => this.found(e)));
    const heads = await this.heads();
    await Promise.all(open.map(async (e) => {
      if (e.state !== 'included' || !e.sure || !heads.some((h) => h.final.number >= e.block)) return;
      const { block, blockHash } = e;
      if (!await this.settled(e, heads)) {
        // Somebody has another block in this place. Then it is looked for again.
        const others = await Promise.all(heads.filter((h) => h.final.number >= block).map((h) => h.at(block)));
        if (others.some((h) => h !== null && h !== blockHash) && ++e.lost >= 3) await this.recheck(e);
        return;
      }
      if (e.state !== 'included' || e.blockHash !== blockHash) return;
      e.lane.journal.add({ n: e.nonce, e: 'final', tx: e.tx, block: e.block, cost: String(e.cost), ok: e.ok });
      e.lane.journal.drop(e.nonce, e.attempts.map((a) => a.tx));
      this.setFinal(e, e.tx, e.block, e.cost, e.ok);
      this.bell.ring();
    }));
  }
  private setFinal(e: Entry, tx: string, block: number, cost: bigint, ok: boolean): void {
    const { lane } = e;
    e.tx = tx; e.block = block; e.cost = cost; e.ok = ok; e.state = 'final';
    e.attempts = e.attempts.filter((a) => a.tx === tx);
    lane.open.delete(e);
    // The balance was read before this landed, and from now on nothing else remembers that.
    if (lane.balance && e.nonce >= lane.balance.count) lane.balance = null;
    if (!ok || e.attempts[0]?.blank) lane.forget(e);
    if (e.attempts[0]?.blank) e.work = { t: 'fill' };
  }
}
/** Few at a time, because each of these answers can be very large. */
class Few {
  private readonly line: (() => void)[] = [];
  constructor(private free: number) {}
  async run<T>(work: () => Promise<T>): Promise<T> {
    if (this.free > 0) this.free--; else await new Promise<void>((r) => this.line.push(r));
    try { return await work(); } finally { const next = this.line.shift(); if (next) next(); else this.free++; }
  }
}
/** By item. What belongs to no item has no name here, and a payment that only the chain knew has that of its receiver. */
type Costs = Map<string, { all: bigint; other: bigint }>;
const text = (a: Attempt): Record<keyof Attempt, string> => ({ tx: a.tx, gas: String(a.gas), maxFee: String(a.maxFee), tip: String(a.tip), value: String(a.value), extra: String(a.extra), blank: String(a.blank) });
