import { schnorr } from '@noble/curves/secp256k1.js';
import type { Landed } from '../../connector';
import { recordKey, share, type Book, type Group, type Move, type Slot, type Try, type Version } from './book';
import { backKey, entryFor, MAX_EXTRA, preparedKey, reveal, revealWeight, type Entry } from './entry';
import { Full, NodeError, Refused, several, type Held, type Nodes, type Tip } from './nodes';
import { LEAST, recover } from './recover';
import { COIN_WEIGHT, dataScript, decodeTx, digests, DUST, encodeTx, equalBytes, feeFor, hex, idOf, place, rateOf, scriptOf, signAll, spend, taprootScript, weigh, type BitcoinNetwork, type Coin, type Keys, type Out, type Signer, type Tx } from './tx';

/** A quarter of a block. Records that wait for a block never weigh more than this together. */
export const QUARTER = 1_000_000;
/** Coins in one transaction. Far below what a normal node passes on. */
const MAX_COINS = 500, MAX_SWEEP = 1500, MAX_SLOTS = 64;
/** Without a block for this long, the fee goes up even when the market says it is fine. */
const STUCK_BLOCKS = 6;
/** The history of the chain is looked through again after this many blocks, so that a later start never has much to catch up with. */
const AGAIN = 72;
/** Questions at the same time. */
const AT_ONCE = 6;
/** A little more than today's price goes into each prepared amount. What is not needed comes straight back. */
const ROOM = [125n, 100n];

export interface Policy { network: BitcoinNetwork; finalBlocks: number; targetBlocks: number; maxRate: bigint; recheckMs: number; /** What payments may still cost. */ left?(): bigint }
export interface Job { kind: number; order: number; item: string; data: number; entry: Entry; slot?: Slot }
/** `data` is what is written beside it, in hex. Such a payment is made only once, also after it was reported. */
export interface Payment { to: string; amount: string; data?: string; move?: Move }
export interface Pass { landed: { job: Job; landed: Landed }[]; moving: boolean; needs?: bigint }

const total = (list: { value: bigint }[]): bigint => list.reduce((n, x) => n + x.value, 0n);
const least = (a: bigint | undefined, b: bigint): bigint => (a === undefined || b < a ? b : a);
const larger = (a: bigint, b: bigint): bigint => (a > b ? a : b);
/** What a normal node asks for an output of this kind. */
export const smallest = (script: Uint8Array): bigint => BigInt((9 + script.length + (script.length >= 4 && script.length <= 42 && (script[0] === 0 || (script[0]! >= 0x51 && script[0]! <= 0x60)) ? 67 : 148)) * 3);
const coin = ({ tx, vout, value }: Coin): Coin => ({ tx, vout, value });

type Spot = { v: Version; height: number } | 'waiting';
type Shown = { t: Try; height: number } | 'waiting' | 'unknown';

/** One wallet: its log, its coins and everything it has on its way. Every change happens in a turn, one after the other. */
export class Purse {
  private line: Promise<unknown> = Promise.resolve();
  private begun?: Promise<void>;
  private tip?: Tip;
  private lookedAt = 0;
  private spots = new Map<Group, Spot>();
  private shown = new Map<Slot, Shown>();
  /** Why every node turned something down that was in the log already. */
  private refused = new Map<Group | string, Refused>();
  /** Set when a node wants more than the market says. Holds until the next block. */
  private floor = 0n;
  private claimed = new Set<string>();
  /** When something that can never land any more was first seen as such. */
  private lost = new Map<string, number>();
  /** Coins of a full address that are final. Only this wallet can use them up, and then its log says so. */
  private sure = new Map<string, { coin: Coin; height: number }>();
  writing = 0;
  /** Missing while the wallet is only read. */
  key?: Keys;
  private readonly script: Uint8Array;

  constructor(readonly book: Book, private nodes: Nodes, private policy: Policy) { this.script = this.scriptFor(book.address); }
  private get keys(): Keys { if (!this.key) throw new Error('This needs the key of the wallet'); return this.key; }
  private scriptFor(address: string): Uint8Array {
    const script = scriptOf(this.policy.network, address);
    if (!script) throw new Error('Not an address on this network');
    return script;
  }
  mined(j: Job): boolean { return j.slot !== undefined && typeof this.shown.get(j.slot) === 'object'; }

  turn<T>(work: () => Promise<T>): Promise<T> {
    const next = this.line.then(work, work);
    this.line = next.catch(() => {});
    return next;
  }

  // ---- What the chain says ----

  private recover(): Promise<void> { return recover(this.book, this.nodes, this.policy.network, this.policy.finalBlocks); }
  begin(): Promise<void> { return (this.begun ??= this.recover().catch((e) => { this.begun = undefined; throw e; })); }
  async look(): Promise<Tip> {
    await this.begin();
    const tip = await this.nodes.tip();
    if (tip.height - this.book.at > AGAIN) await this.recover();
    if (tip.hash === this.tip?.hash && Date.now() - this.lookedAt < this.policy.recheckMs) return tip;
    if (tip.hash !== this.tip?.hash) this.floor = 0n;
    const groups = [...this.book.groups.values()].filter((g) => !g.dead);
    await several(groups.filter((g) => !g.settled), AT_ONCE, (g) => this.locate(g, tip));
    const slots = groups.flatMap((g) => { const v = g.dead ? undefined : this.version(g); return v ? g.slots.filter((s) => !s.landed && s.tries.length).map((s) => ({ s, v })) : []; });
    await several(slots, AT_ONCE, ({ s, v }) => this.follow(s, v, tip));
    await several(this.onTheirWay(), AT_ONCE, (m) => this.track(m, tip));
    this.tip = tip; this.lookedAt = Date.now();
    return tip;
  }
  private version(g: Group): Version | undefined { const s = this.spots.get(g); return g.won ?? (s && s !== 'waiting' ? s.v : undefined); }

  private async locate(g: Group, tip: Tip): Promise<void> {
    const newest = g.versions.at(-1)!;
    this.refused.delete(g);
    for (const v of [...g.versions].reverse()) {
      const at = await this.nodes.where(v.tx);
      if (at === null) continue;
      if (at === 'waiting' && v !== newest && newest.raw) await this.push(newest.raw);
      this.spots.set(g, at === 'waiting' ? at : { v, height: at });
      if (at !== 'waiting' && tip.height - at + 1 >= this.policy.finalBlocks) { this.book.add({ t: 'settled', of: g.id, tx: v.tx, block: at }); this.spots.delete(g); }
      return;
    }
    this.spots.set(g, 'waiting');
    if (!newest.raw) return;
    const answer = await this.push(newest.raw);
    if (answer instanceof Refused) this.refused.set(g, answer);
    if (answer === 'missing' && await this.gone(newest, g.versions, tip)) { this.book.add({ t: 'dead', of: g.id }); this.spots.delete(g); }
  }
  private async follow(s: Slot, v: Version, tip: Tip): Promise<void> {
    for (const t of [...s.tries].reverse()) {
      if (t.commit !== v.tx) continue;
      const at = await this.nodes.where(t.tx);
      if (at === null) continue;
      if (at !== 'waiting' && s.group.settled && tip.height - at + 1 >= this.policy.finalBlocks) {
        this.book.add({ t: 'landed', of: s.group.id, vout: s.vout, tx: t.tx, block: at, fee: t.fee + share(v.fee, s.group.slots.length, s.vout) });
        this.shown.delete(s);
      } else this.shown.set(s, at === 'waiting' ? at : { t, height: at });
      return;
    }
    this.shown.set(s, 'unknown');
  }
  private async track(newest: Move, tip: Tip): Promise<void> {
    const family = this.family(newest);
    this.refused.delete(newest.tx);
    for (const m of family) {
      const at = await this.nodes.where(m.tx);
      if (at === null) continue;
      if (at === 'waiting') { if (m !== newest && newest.raw) await this.push(newest.raw); }
      else if (tip.height - at + 1 >= this.policy.finalBlocks) this.book.add({ t: 'moved', tx: m.tx });
      return;
    }
    // Read from the chain when it was in a block already. The nodes keep it.
    if (!newest.raw) return;
    const answer = await this.push(newest.raw);
    if (answer instanceof Refused) this.refused.set(newest.tx, answer);
    if (answer === 'missing' && await this.gone(newest, family, tip)) this.book.add(...family.map((m) => ({ t: 'lost' as const, tx: m.tx })));
  }
  /**
   * Its coins went into something else for good, so it can never land any more. This is what allows paying again, so nobody may know any version of it, and
   * it must have been so for as many blocks as anything needs to be final.
   */
  private async gone(v: { tx: string; ins: Coin[]; at: number }, versions: { tx: string }[], tip: Tip): Promise<boolean> {
    if (tip.height - v.at < this.policy.finalBlocks) return false;
    let gone = false;
    for (const c of v.ins) { const used = await this.nodes.used(c.tx, c.vout); if (used === 'block' || (used === null && await this.nodes.nowhere(c.tx))) { gone = true; break; } }
    for (const x of versions) if (gone && !await this.nodes.nowhere(x.tx)) gone = false;
    if (!gone) { this.lost.delete(v.tx); return false; }
    const since = this.lost.get(v.tx) ?? tip.height;
    this.lost.set(v.tx, since);
    return tip.height - since >= this.policy.finalBlocks;
  }

  /** Sends what is already in the log. No answer is fine, because every look sends it again until it is on the chain. */
  private async push(raw: string | Uint8Array): Promise<'sent' | 'fee' | 'missing' | 'unsure' | Refused> {
    try { await this.nodes.push(typeof raw === 'string' ? hex.decode(raw) : raw); return 'sent'; }
    catch (e) {
      if (e instanceof NodeError) return 'unsure';
      if (!(e instanceof Refused)) throw e;
      if (e.why === 'fee') { const now = await this.nodes.rate(this.policy.targetBlocks); this.floor = this.cap(larger(this.floor, now) * 5n / 4n); return 'fee'; }
      return e.why === 'missing' ? 'missing' : e;
    }
  }

  // ---- Coins and prices ----

  private cap(rate: bigint): bigint { return rate > this.policy.maxRate ? this.policy.maxRate : rate; }
  private async rate(): Promise<bigint> { return larger(await this.nodes.rate(this.policy.targetBlocks), this.floor); }
  /** The rate to replace a waiting transaction with, or null to leave it alone. */
  private lift(fee: bigint, weight: number, at: number, rate: bigint): bigint | null {
    const now = rateOf(fee, weight), waited = this.tip!.height - at;
    const want = this.cap(this.floor > now ? larger(rate, this.floor) : waited < 1 ? 0n : waited >= STUCK_BLOCKS ? larger(rate, now * 5n / 4n) : rate > now * 11n / 10n ? rate : 0n);
    return want > now + 1n ? want : null;
  }
  /** What lies on the address, without the crumbs of strangers. When there are too many coins to be listed, the log says which ones to ask for. */
  async holdings(): Promise<Held[]> {
    const { book, nodes } = this, taken = book.taken(), odd = (c: Coin) => taken.has(place(c)) || (c.value < LEAST && !book.knows(c.tx));
    let all: Held[];
    try { all = await nodes.coins(book.address, odd); } catch (e) {
      if (!(e instanceof Full)) throw e;
      // What arrived since the last look is in the newest part of the history.
      await this.recover();
      const tip = await nodes.tip(), expected = book.expected();
      all = expected.flatMap((c) => { const s = this.sure.get(place(c)); return s ? [{ ...c, depth: Math.max(1, tip.height - s.height + 1) }] : []; });
      for (const c of await nodes.check(expected.filter((c) => !this.sure.has(place(c))), tip)) {
        all.push(c);
        if (c.depth >= Math.max(6, this.policy.finalBlocks)) this.sure.set(place(c), { coin: coin(c), height: tip.height - c.depth + 1 });
      }
    }
    // The transaction behind it proves the amount and that it is ours. Looked at once for each coin.
    const out = all.filter((c) => c.depth === 0 || book.knows(c.tx) || book.gifts.has(place(c))), fresh = all.filter((c) => !out.includes(c)).sort((a, b) => (a.value < b.value ? 1 : -1)).slice(0, MAX_COINS);
    await several(fresh, AT_ONCE, async (c) => {
      const o = (await nodes.outs(c.tx))[c.vout];
      if (o?.value !== c.value || !equalBytes(o.script, this.script)) return;
      out.push(c);
      if (book.whole) book.add({ t: 'coin', ...coin(c) });
    });
    return out;
  }
  /**
   * Coins that can be spent, the largest first. The wallet's own change needs one block. Money from others must be final: a block can disappear
   * again, and everything built on that money would disappear with it.
   * `change`: own change still waits for a block. `soon`: waiting can help, because own change is on its way, or money from others that is in a block, not
   * final yet, and at least what is missing. A few coins of a stranger are no reason to wait, and neither is change that only comes with something `stuck`.
   */
  private async free(): Promise<{ list: Held[]; change: boolean; soon(missing: bigint, stuck?: Set<string>): boolean }> {
    const all = await this.holdings();
    const own = (c: Held) => this.book.knows(c.tx), ready = (c: Held) => c.depth >= (own(c) ? 1 : this.policy.finalBlocks);
    const list = all.filter(ready).sort((a, b) => (a.value < b.value ? 1 : a.value > b.value ? -1 : place(a) < place(b) ? -1 : 1));
    const change = all.filter((c) => c.depth === 0 && own(c)), others = total(all.filter((c) => c.depth > 0 && !ready(c)));
    return { list, change: change.length > 0, soon: (missing, stuck) => change.some((c) => !stuck?.has(c.tx)) || (others > 0n && others >= missing) };
  }
  private weight(coins: number, outs: Out[]): number {
    const one = spend({ tx: '', vout: 0, value: 0n }, this.script);
    return weigh({ version: 2, lockTime: 0, ins: Array<typeof one>(coins).fill(one), outs });
  }
  /** Takes more coins until the outputs and the fee are covered. `spare` is what is too small to come back as change. `short` is all it takes, and `lacks` what one more coin has to bring. */
  private cover(outs: Out[], ins: Coin[], more: Coin[], rate: bigint, floor: (weight: number) => bigint = () => 0n): { ins: Coin[]; fee: bigint; change: bigint; spare: bigint } | { short: bigint; lacks: bigint } {
    const out = total(outs), queue = [...more], price = (w: number) => larger(feeFor(w, rate), floor(w));
    for (let used = [...ins]; ; used = [...used, coin(queue.shift()!)]) {
      const have = total(used), fee = price(this.weight(used.length, [...outs, { value: 0n, script: this.script }]));
      if (used.length) {
        if (have - out - fee >= DUST) return { ins: used, fee, change: have - out - fee, spare: 0n };
        const bare = price(this.weight(used.length, outs));
        if (have - out - bare >= 0n) return { ins: used, fee: bare, change: 0n, spare: have - out - bare };
      }
      if (!queue.length || used.length >= MAX_COINS) return { short: out + price(this.weight(Math.max(used.length, 1), outs)), lacks: out + price(this.weight(used.length + 1, outs)) - have };
    }
  }
  /** Which key opens a coin: the wallet's own, or the second one for an amount that was prepared. */
  private opener(c: Coin): { script: Uint8Array; signer: Signer } {
    const slot = this.book.owner(c), secret = this.keys.secret;
    return slot?.note.leaf ? { script: taprootScript(hex.decode(slot.note.q)), signer: { secret: backKey(this.keys), root: hex.decode(slot.note.leaf) } } : { script: this.script, signer: { secret } };
  }
  private sign(ins: Coin[], outs: Out[]): { tx: string; raw: string } {
    const open = ins.map((c) => this.opener(c)), tx: Tx = { version: 2, lockTime: 0, ins: ins.map((c, n) => spend(c, open[n]!.script)), outs };
    signAll(tx, open.map((o) => o.signer));
    return { tx: idOf(tx), raw: hex.encode(encodeTx(tx)) };
  }
  /**
   * A line of the log says what was signed, and the signed bytes in it prove that. Only what they pay is signed again with a higher fee, for the same places and
   * amounts. Without them nothing is known that could be raised.
   */
  private proven({ tx, raw, ins }: { tx: string; raw: string; ins: Coin[] }, outs: Out[]): boolean {
    try {
      const t = decodeTx(hex.decode(raw)), from = ins.map((c) => {
        const leaf = this.book.owner(c)?.note.leaf;
        return { ...c, script: leaf ? taprootScript(preparedKey(this.keys, hex.decode(leaf))[0]) : this.script };
      });
      if (idOf(t) !== tx || t.ins.length !== ins.length || t.outs.length !== outs.length || !t.ins.every((i, n) => place(i) === place(ins[n]!)) || !t.outs.every((o, n) => o.value === outs[n]!.value && equalBytes(o.script, outs[n]!.script))) return false;
      // The signature covers the amounts of all coins as well. Each one was made with the key of this wallet that opens its coin.
      const digest = digests({ ...t, ins: t.ins.map((i, n) => ({ ...i, value: from[n]!.value, script: from[n]!.script })) });
      return t.ins.every((i, n) => i.witness.length === 1 && i.witness[0]!.length === 64 && schnorr.verify(i.witness[0]!, digest(n), from[n]!.script.slice(2)));
    } catch { return false; }
  }
  private withChange(outs: Out[], change: bigint): Out[] { return change ? [...outs, { value: change, script: this.script }] : outs; }

  /**
   * The fees of everything for one item: what prepared its amounts, the newest version of what waits, and payments. Amounts that were prepared and never used
   * have cost their part as well. `other` is what payments cost that are final.
   */
  costs(item: string): { all: bigint; other: bigint } {
    let all = 0n, other = 0n;
    for (const g of this.book.groups.values()) {
      if (g.dead || !g.slots.some((s) => s.note.item === item)) continue;
      const v = this.version(g) ?? g.versions.at(-1)!;
      all += v.fee;
      for (const { landed, tries } of g.slots) all += (landed ? tries.find((t) => t.tx === landed.tx) : tries.filter((t) => t.commit === v.tx).at(-1))?.fee ?? 0n;
    }
    for (const m of this.book.moves) if (m.landed) { all += m.fee; other += m.fee; }
    for (const m of this.onTheirWay()) all += m.fee;
    return { all, other };
  }

  // ---- Writing records ----

  job(item: Uint8Array, kind: number, order: number, bytes: Uint8Array): Job {
    return { kind, order, item: hex.encode(item), data: bytes.length, entry: entryFor(this.keys, bytes) };
  }
  /** Of several amounts for the same record, the one that is used. */
  private best(q: string): Slot | undefined {
    const score = (s: Slot) => (s.landed ? 4 : 0) + (s.tries.length ? 2 : 0) + (this.version(s.group) ? 1 : 0);
    return this.book.for(q).sort((a, b) => score(b) - score(a))[0];
  }
  /** What was already prepared or written for this record: same wallet, same bytes. */
  private attach(job: Job): Slot | undefined {
    const key = recordKey(job.item, job.kind, job.order), same = this.best(hex.encode(job.entry.q));
    if (same) {
      if (!same.note.leaf) this.book.add({ t: 'note', of: same.group.id, vout: same.vout, leaf: hex.encode(job.entry.leaf), item: job.item, kind: job.kind, order: job.order, size: job.data });
      return same;
    }
    const twins = this.book.sameNumber(key), twin = twins.find((s) => s.landed);
    if (!twin && twins.some((s) => s.tries.length)) throw new Error(`Record ${job.kind}:${job.order} is already on its way with other contents`);
    return twin;
  }

  /**
   * What is in work for records: amounts that lie ready and that nothing has used yet, and what records that are not final have used up, without the rest
   * that came back. `write` uses each amount that lies ready, with more coins when the price went up. One that does not even pay the lowest price the nodes
   * take does not count, and neither does one that only the chain knows, because nobody can tell what it is for.
   */
  async ready(): Promise<bigint> {
    await this.begin();
    const { book, nodes } = this, open = (): Group[] => [...book.groups.values()].filter((g) => !g.dead && g.slots.some((s) => s.note.leaf && !s.landed)), behind = new Set<Group>();
    // As long as the nodes do not have the preparing transaction, its coins are still in the balance. The look below sends it again.
    await several(open().filter((g) => !g.settled), AT_ONCE, async (g) => {
      for (const v of [...g.versions].reverse()) if (await nodes.where(v.tx) !== null) return;
      behind.add(g);
    });
    await this.look();
    const { floor } = await nodes.limits(), slots = open().filter((g) => !behind.has(g) && !this.refused.has(g)).flatMap((g) => g.slots.filter(({ note, landed }) => note.leaf && !landed));
    let sum = 0n;
    await several(slots, AT_ONCE, async (s) => {
      const { q, size, value, item, kind, order } = s.note, v = this.version(s.group);
      if (this.best(q) !== s || book.sameNumber(recordKey(item!, kind!, order!)).some((x) => x.landed)) return;
      for (const t of [...s.tries].reverse()) if (await nodes.where(t.tx) !== null) { sum += t.fee; return; }
      if (size !== undefined && value - feeFor(revealWeight(size), floor) < DUST) return;
      // A preparing transaction without a block has not been used by anything that the nodes know.
      if (!v || await nodes.used(v.tx, s.vout) === 'no') sum += value;
    });
    return sum;
  }

  async write(jobs: Job[], budget: () => bigint): Promise<Pass> {
    const tip = await this.look(), rate = await this.rate(), pass: Pass = { landed: [], moving: false };
    for (const j of jobs) if (!j.slot || j.slot.group.dead) j.slot = this.attach(j);
    for (const j of jobs) if (j.slot?.landed) pass.landed.push({ job: j, landed: { kind: j.kind, order: j.order, ...j.slot.landed } });

    const weightOf = (j: Job) => revealWeight(j.data);
    // What has been promised to the network and not been reported yet. The caller cannot know about it.
    const owed = (j: Job): bigint => {
      if (!j.slot) return 0n;
      if (j.slot.landed) return j.slot.landed.fee;
      const { group: g, vout, tries } = j.slot;
      return share((this.version(g) ?? g.versions.at(-1)!).fee, g.slots.length, vout) + (tries.at(-1)?.fee ?? 0n);
    };
    const reserved = jobs.reduce((n, j) => n + owed(j), 0n), money = { left: budget() - reserved };
    const later = (j: Job) => { if (!j.slot!.tries.length) money.left -= feeFor(weightOf(j), rate); };
    const open = jobs.filter((j) => !j.slot?.landed), stuck = new Set<string>();
    /** What one more coin has to bring, and never less than a coin that is seen at all. A transaction that waited long and cannot pay more will not bring its own change either, so nobody waits for that. */
    const lacks = (n: bigint, sent: { tx: string; at: number }[] = []) => {
      pass.needs = least(pass.needs, larger(n, LEAST));
      if (sent.length && tip.height - sent.at(-1)!.at >= STUCK_BLOCKS) for (const { tx } of sent) stuck.add(tx);
    };
    let coins: Awaited<ReturnType<Purse['free']>> | undefined;
    const free = async () => (coins ??= await this.free());

    for (const j of open) if (j.slot && this.refused.has(j.slot.group)) throw this.refused.get(j.slot.group)!;
    for (const [g, spot] of this.spots) {
      if (spot !== 'waiting' || !g.slots.some((s) => s.note.leaf)) continue;
      const short = await this.liftGroup(g, rate, tip, free, money);
      if (short === null) pass.moving = true; else lacks(short, g.versions);
    }

    let waiting = open.reduce((n, j) => n + (j.slot && this.shown.get(j.slot) === 'waiting' ? weightOf(j) : 0), 0);
    for (const j of open) {
      const v = j.slot && this.version(j.slot.group), at = j.slot && this.shown.get(j.slot);
      if (!v) { if (j.slot) later(j); continue; }
      if (at && typeof at === 'object') { pass.moving = true; continue; }
      if (at !== 'waiting') {
        if (waiting && waiting + weightOf(j) > QUARTER) { pass.moving = true; later(j); continue; }
        waiting += weightOf(j);
      }
      const short = await this.show(j, v, at === 'waiting', rate, tip, free, money);
      if (short === null) pass.moving = true; else lacks(short, j.slot!.tries.filter((t) => t.commit === v.tx));
    }

    const fresh = open.filter((j) => !j.slot).slice(0, MAX_SLOTS);
    if (fresh.length) {
      const short = await this.prepare(fresh, rate, tip, await free(), money);
      if (short === null) pass.moving = true; else lacks(short);
    }
    if (pass.needs !== undefined && (await free()).soon(pass.needs, stuck)) pass.moving = true;
    return pass;
  }

  /** Sets aside an amount for each record, in one transaction. Spends every loose coin that is worth it, so small ones never pile up. */
  private async prepare(jobs: Job[], rate: bigint, tip: Tip, coins: { list: Held[] }, money: { left: bigint }): Promise<bigint | null> {
    const worth = coins.list.filter((c) => c.value > feeFor(COIN_WEIGHT, rate)).slice(0, MAX_COINS).map(coin);
    let need: bigint | undefined;
    const plan = (count: number, room: bigint) => {
      const part = jobs.slice(0, count), fees = part.map((j) => feeFor(revealWeight(j.data), rate));
      const outs = part.map((j, n) => ({ value: (fees[n]! * room + 99n) / 100n + DUST, script: j.entry.pay }));
      const made = this.cover(outs, worth, [], rate);
      if ('short' in made) { need = least(need, made.lacks); return null; }
      const cost = made.fee + fees.reduce((a, b) => a + b, 0n);
      if (cost > money.left) { need = least(need, cost); return null; }
      outs[0]!.value += made.spare;
      return { part, outs, made, cost };
    };
    let found = plan(jobs.length, ROOM[0]!) ?? plan(jobs.length, ROOM[1]!);
    for (let n = jobs.length - 1; !found && n > 0; n--) found = plan(n, ROOM[1]!);
    if (!found) return need!;
    const { part, outs, made, cost } = found, signed = this.sign(made.ins, this.withChange(outs, made.change));
    money.left -= cost;
    this.book.add({
      t: 'prepare', of: signed.tx, ...signed, fee: made.fee, change: made.change, ins: made.ins, at: tip.height,
      notes: part.map((j, n) => ({ q: hex.encode(j.entry.q), value: outs[n]!.value, leaf: hex.encode(j.entry.leaf), item: j.item, kind: j.kind, order: j.order, size: j.data })),
    });
    const g = this.book.groupOf(signed.tx)!;
    this.spots.set(g, 'waiting');
    part.forEach((j, n) => { j.slot = g.slots[n]; });
    const answer = await this.push(signed.raw);
    if (answer instanceof Refused) { this.book.add({ t: 'dead', of: g.id }); for (const j of part) j.slot = undefined; throw answer; }
    return null;
  }

  /** Replaces a preparing transaction that waits too long. Same inputs and same amounts set aside, so only one can land. Null when nothing is missing. */
  private async liftGroup(g: Group, rate: bigint, tip: Tip, free: () => Promise<{ list: Held[] }>, money: { left: bigint }): Promise<bigint | null> {
    const old = g.versions.at(-1)!;
    if (g.slots.some(({ note: { q, leaf } }) => !q || (leaf && !equalBytes(preparedKey(this.keys, hex.decode(leaf))[0], hex.decode(q))))) return null;
    const outs = g.slots.map((s) => ({ value: s.note.value, script: taprootScript(hex.decode(s.note.q)) }));
    const want = this.lift(old.fee, this.weight(old.ins.length, this.withChange(outs, old.change)), old.at, rate);
    if (want === null || !this.proven(old, this.withChange(outs, old.change))) return null;
    const { step } = await this.nodes.limits(), coins = await free();
    const made = this.cover(outs, old.ins, coins.list, want, (w) => old.fee + feeFor(w, step));
    // What is set aside already is counted by the caller, so only the rest is missing.
    if ('short' in made) return made.lacks;
    const fee = made.fee + made.spare, extra = fee - old.fee;
    if (extra > money.left) return extra;
    money.left -= extra;
    coins.list = coins.list.filter((c) => !made.ins.some((i) => place(i) === place(c)));
    const signed = this.sign(made.ins, this.withChange(outs, made.change));
    this.book.add({ t: 'prepare', of: g.id, notes: [], ...signed, fee, change: made.change, ins: made.ins, at: tip.height });
    await this.push(signed.raw);
    return null;
  }

  /** Publishes a record, sends it again, or replaces it with a higher fee. All of them spend the same prepared amount, so only one can land. */
  private async show(j: Job, v: Version, waiting: boolean, rate: bigint, tip: Tip, free: () => Promise<{ list: Held[] }>, money: { left: bigint }): Promise<bigint | null> {
    const slot = j.slot!, keys = this.keys, from: Coin = { tx: v.tx, vout: slot.vout, value: slot.note.value };
    const old = slot.tries.filter((t) => t.commit === v.tx).at(-1);
    let want: bigint | null = rate;
    if (old) {
      want = this.lift(old.fee, revealWeight(j.data, old.extra.length), old.at, rate);
      if (want === null) {
        if (waiting) return null;
        const again = reveal(keys, j.entry, from, old.extra, old.back);
        if (idOf(again) !== old.tx) throw new Error('The log of this wallet is damaged');
        const answer = await this.push(encodeTx(again));
        if (answer instanceof Refused) throw answer;
        if (answer !== 'missing') { this.shown.set(slot, 'waiting'); return null; }
        // An added coin is gone while the prepared amount is still there, so it is built again with other coins.
        if (!old.extra.length || await this.nodes.used(from.tx, from.vout) !== 'no') return null;
        want = rate;
      }
    }
    const { step } = await this.nodes.limits(), coins = await free(), queue = [...coins.list], extra: Coin[] = [];
    for (const c of old?.extra ?? []) if (['no', 'waiting'].includes(await this.nodes.used(c.tx, c.vout) as string)) extra.push(c);
    let fee: bigint;
    for (;;) {
      const weight = revealWeight(j.data, extra.length);
      fee = larger(feeFor(weight, want), old ? old.fee + feeFor(weight, step) : 0n);
      if (from.value + total(extra) - fee >= DUST) break;
      const next = queue.find((c) => c.value > feeFor(COIN_WEIGHT, want!));
      // The same here. One more coin has to bring its own fee too.
      if (!next || extra.length >= MAX_EXTRA) return fee + feeFor(COIN_WEIGHT, want) + DUST - from.value - total(extra);
      queue.splice(queue.indexOf(next), 1);
      extra.push(coin(next));
    }
    const more = fee - (old?.fee ?? 0n);
    if (more > money.left) return more;
    money.left -= more;
    coins.list = queue;
    const back = from.value + total(extra) - fee, tx = reveal(keys, j.entry, from, extra, back);
    this.book.add({ t: 'write', of: slot.group.id, vout: slot.vout, tx: idOf(tx), commit: v.tx, fee, extra, back, at: tip.height });
    this.shown.set(slot, 'waiting');
    const answer = await this.push(encodeTx(tx));
    if (answer instanceof Refused) throw answer;
    return null;
  }

  // ---- Payments ----

  /** One step of a payment. Gives the result once it is final, and null while it has to wait. */
  async pay(p: Payment): Promise<{ tx: string; sent: bigint; fee: bigint } | null | 'nothing'> {
    const tip = await this.look(), rate = await this.rate();
    if (!p.move) {
      // A payment that was on its way when the program stopped is continued, never made a second time.
      const made = this.book.moves.findLast((m) => !m.lost && m.to === p.to && m.amount === p.amount && m.data === p.data && (p.data !== undefined || (!m.returned && !this.claimed.has(this.root(m)))))
        ?? (p.amount === 'all' ? undefined : this.adopt(p))
        ?? await (p.amount === 'all' ? this.sweep(p, rate, tip) : this.give(p, rate, tip));
      if (!made || made === 'nothing') return made ?? null;
      p.move = made;
      this.claimed.add(this.root(p.move));
    }
    const family = this.family(p.move), landed = family.find((m) => m.landed), newest = family[0]!;
    if (landed) { if (!landed.returned) this.book.add({ t: 'returned', tx: landed.tx }); return { tx: landed.tx, sent: landed.sent, fee: landed.fee }; }
    if (family.every((m) => m.lost)) throw new Error('This payment can never land, because its coins were used by another transaction. Nothing was paid');
    if (this.refused.has(newest.tx)) throw this.refused.get(newest.tx)!;
    await this.liftMove(newest, rate, tip);
    return null;
  }
  release(p: Payment): void { if (p.move) this.claimed.delete(this.root(p.move)); }

  /**
   * A payment that only the chain knows, because the log was lost or old. Without this it would be made a second time.
   * It counts once. When in doubt, such as after two equal payments, this errs on the side of not paying.
   */
  private adopt(p: Payment): Move | undefined {
    const to = hex.encode(this.scriptFor(p.to)), text = p.data === undefined ? undefined : hex.encode(dataScript(hex.decode(p.data)));
    let best: Version | undefined;
    for (const g of this.book.groups.values()) {
      const v = g.won ?? g.versions.at(-1)!, [note, second] = g.slots.map((s) => s.note);
      if (g.dead || g.slots.length !== (text ? 2 : 1) || second?.to !== text || note!.leaf || note!.to !== to || (p.amount === 'all' ? v.change !== 0n : note!.value !== BigInt(p.amount)) || this.book.moves.some((m) => m.tx === v.tx)) continue;
      if (!best || v.at > best.at) best = v;
    }
    if (!best) return;
    const { tx, raw, fee, ins, at, change } = best;
    this.book.add({ t: 'move', tx, raw, to: p.to, amount: p.amount, ...(p.data !== undefined && { data: p.data }), fee, sent: total(ins) - fee - change, ins, at });
    this.lookedAt = 0;
    return this.book.moves.at(-1);
  }
  private root(m: Move): string { let at = m; while (at.replaces) at = this.book.moves.find((x) => x.tx === at.replaces)!; return at.tx; }
  /** A payment and everything it replaced, newest first. */
  private family(m: Move): Move[] { const root = this.root(m); return this.book.moves.filter((x) => this.root(x) === root).reverse(); }
  /** The newest version of each payment that has not ended. */
  private onTheirWay(): Move[] {
    const newest = new Map<string, Move>();
    for (const m of this.book.moves) if (!m.landed && !m.lost) newest.set(this.root(m), m);
    return [...newest.values()];
  }

  /** First the payment, then what is written beside it. Change comes last. */
  private outs({ to, data }: { to: string; data?: string }, sent: bigint): Out[] {
    return [{ value: sent, script: this.scriptFor(to) }, ...(data === undefined ? [] : [{ value: 0n, script: dataScript(hex.decode(data)) }])];
  }
  /** The caller has one limit for everything, and this would go over it. */
  private over(more: bigint): boolean { return this.policy.left !== undefined && more > this.policy.left(); }
  private async start({ to, amount, data }: { to: string; amount: string; data?: string }, ins: Coin[], sent: bigint, fee: bigint, change: bigint, tip: Tip, replaces?: Move): Promise<Move | null> {
    if (this.over(fee - (replaces?.fee ?? 0n))) { if (replaces) return null; throw new Over(fee); }
    const signed = this.sign(ins, this.withChange(this.outs({ to, data }, sent), change));
    this.book.add({ t: 'move', ...signed, to, amount, ...(data !== undefined && { data }), fee, sent, ins, at: tip.height, ...(replaces && { replaces: replaces.tx }) });
    const made = this.book.moves.at(-1)!, answer = await this.push(signed.raw);
    if (!(answer instanceof Refused)) return made;
    this.book.add({ t: 'lost', tx: signed.tx });
    // The one it should have replaced is still on its way.
    if (replaces) return null;
    throw answer;
  }
  private async give(p: Payment, rate: bigint, tip: Tip): Promise<Move | null> {
    const { list, soon } = await this.free(), sent = BigInt(p.amount), made = this.cover(this.outs(p, sent), [], list, rate);
    if (!('short' in made)) return this.start(p, made.ins, sent, made.fee + made.spare, made.change, tip);
    if (await this.othersFirst(rate, tip) || soon(made.lacks)) return null;
    throw new Short(made.short);
  }
  /** Payments that nobody waits for any more, such as after a restart, still have to land before the rest of the money is clear. */
  private async othersFirst(rate: bigint, tip: Tip): Promise<boolean> {
    const others = this.onTheirWay();
    for (const m of others) if (!this.claimed.has(this.root(m))) await this.liftMove(m, rate, tip);
    return others.length > 0;
  }

  /** What a payment with data costs now, twice so that its fee can go up later. With more coins than one payment takes, the smallest ones stay out. */
  async callCost(bytes: number): Promise<bigint> {
    await this.look();
    const rate = this.cap(await this.rate() * 2n), { list } = await this.free(), outs = [{ value: 0n, script: new Uint8Array(34) }, { value: 0n, script: dataScript(new Uint8Array(bytes)) }, { value: 0n, script: this.script }];
    return feeFor(this.weight(Math.min(Math.max(list.length, 1), MAX_COINS), outs), rate) + DUST + total(list.slice(MAX_COINS));
  }

  /** Everything: loose coins, and amounts that were prepared and never used. Null for now, and 'nothing' when bringing it home is not worth it. */
  private async sweep(p: Payment, rate: bigint, tip: Tip): Promise<Move | null | 'nothing'> {
    if (this.writing) throw new Error('This wallet is still writing');
    const { list, change, soon } = await this.free(), coins: Coin[] = list.map(coin), script = this.scriptFor(p.to), home = p.to === this.book.address, aside: Coin[] = [];
    // A crumb from a stranger must not hold up a refund, so new money is only waited for when there is nothing else.
    // On the way home only what is prepared matters. The rest lies there already, or comes by itself.
    let wait = (await this.othersFirst(rate, tip) || change) && !home;
    for (const g of this.book.groups.values()) {
      if (g.dead || !g.slots.some((s) => s.note.leaf && !s.landed)) continue;
      const v = this.version(g);
      if (!v) { wait = true; await this.liftGroup(g, rate, tip, async () => ({ list: [] }), { left: this.policy.left?.() ?? 1n << 62n }); continue; }
      for (const s of g.slots) {
        if (s.landed || !s.note.leaf || this.book.movedAway({ tx: v.tx, vout: s.vout })) continue;
        const shown = this.shown.get(s);
        // Already paid for and on its way. It gives its rest back when it lands.
        if (shown === 'waiting') { wait ||= !home; continue; }
        if (typeof shown === 'object' || !equalBytes(preparedKey(this.keys, hex.decode(s.note.leaf))[0], hex.decode(s.note.q))) continue;
        const used = await this.nodes.used(v.tx, s.vout);
        if (used === 'no') aside.push({ tx: v.tx, vout: s.vout, value: s.note.value });
        // Something of ours is on its way with it, or the nodes are not sure yet. Going on would leave it behind.
        else if (used !== 'block' && !(home && used === 'waiting')) wait = true;
      }
    }
    if (wait) return null;
    const cost = feeFor(COIN_WEIGHT, rate), worth = aside.filter((c) => c.value > cost);
    if (home && total(worth) - feeFor(this.weight(Math.max(worth.length, 1), [{ value: 0n, script }]), rate) < smallest(script)) return 'nothing';
    const ins = [...aside, ...coins].filter((c) => c.value > cost).sort((a, b) => (a.value < b.value ? 1 : -1)).slice(0, MAX_SWEEP);
    const fee = feeFor(this.weight(Math.max(ins.length, 1), [{ value: 0n, script }]), rate), sent = total(ins) - fee;
    if (sent < smallest(script)) {
      const more = soon(0n), before = more ? undefined : this.adopt(p);
      if (before || more) return before ?? null;
      throw new Short(fee + smallest(script));
    }
    return this.start(p, ins, sent, fee, 0n, tip);
  }

  /** Replaces a payment that waits too long. When it cannot be raised, the old one simply keeps waiting. */
  private async liftMove(old: Move, rate: bigint, tip: Tip): Promise<void> {
    const outs = this.outs(old, old.sent), change = total(old.ins) - old.sent - old.fee;
    const weight = this.weight(old.ins.length, this.withChange(outs, change)), want = this.lift(old.fee, weight, old.at, rate);
    if (want === null || !this.proven(old, this.withChange(outs, change))) return;
    const { step } = await this.nodes.limits(), floor = (w: number) => old.fee + feeFor(w, step);
    if (old.amount === 'all') {
      const fee = larger(feeFor(weight, want), floor(weight)), sent = total(old.ins) - fee;
      if (sent >= smallest(outs[0]!.script)) await this.start(old, old.ins, sent, fee, 0n, tip, old);
      return;
    }
    const made = this.cover(outs, old.ins, (await this.free()).list, want, floor);
    if (!('short' in made)) await this.start(old, made.ins, old.sent, made.fee + made.spare, made.change, tip, old);
  }
}
/** The wallet does not hold enough. Becomes NeedsMoney for the caller. */
export class Short extends Error { constructor(readonly needed: bigint) { super('The wallet does not hold enough'); } }
/** The fee of a payment would go over the limit of the caller. */
export class Over extends Short {}
