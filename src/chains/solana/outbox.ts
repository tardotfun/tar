import { base58 } from '@scure/base';
import type { Signed } from './codec';
import { enough, first, firstFrom, Rpc, RpcError } from './rpc';

export const pause = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

/** Wakes everything that waits, or lets it go after a time. */
export class Bell {
  private waiting: (() => void)[] = [];
  ring() { const w = this.waiting; this.waiting = []; for (const f of w) f(); }
  wait(ms: number): Promise<void> {
    return new Promise(done => {
      const go = () => { clearTimeout(timer); done(); };
      const timer = setTimeout(() => { this.waiting = this.waiting.filter(f => f !== go); done(); }, ms);
      this.waiting.push(go);
    });
  }
}

/** Spreads sends evenly. A repeat takes no new room in a block, so repeats have a line of their own at the same speed. */
export class Pacer {
  private next = [0, 0];
  constructor(public perSecond: number) {}
  async take(repeat: boolean): Promise<void> {
    const line = repeat ? 1 : 0;
    for (;;) {
      const now = performance.now();
      // A short burst is allowed after a pause, so a slow timer does not lower the rate.
      this.next[line] = Math.max(this.next[line]!, now - 100);
      if (this.next[line]! <= now) { this.next[line]! += 1000 / this.perSecond; return; }
      await pause(Math.max(1, Math.min(this.next[line]! - now, 50)));
    }
  }
}

/** One way to hand a transaction to the network. True means it was taken, not that it landed. */
export interface Route { readonly name: string; readonly refused?: string; send(tx: Signed, repeat: boolean): Promise<boolean>; close?(): Promise<void> }

export class RpcRoute implements Route {
  readonly name: string;
  refused?: string;
  constructor(private rpc: Rpc) { this.name = rpc.name; }
  async send(tx: Signed): Promise<boolean> {
    try {
      if (!await this.rpc.submit(Buffer.from(tx.wire).toString('base64'))) return false;
      this.refused = undefined;
      return true;
    } catch (e) {
      if (e instanceof RpcError && !e.retry) this.refused = e.message;
      return false;
    }
  }
}

/** Uses the others when the main route takes nothing, and for a few of the repeats. */
export class Standby implements Route {
  readonly name: string;
  private next = 0;
  constructor(private main: Route, private others: Route[], private repeatsPerSecond = 10) { this.name = main.name; }
  get refused() { return this.others.map(o => o.refused).find(Boolean); }
  async send(tx: Signed, repeat: boolean): Promise<boolean> {
    const taken = await this.main.send(tx, repeat).catch(() => false);
    if (taken) {
      // More would use up the requests that the questions about what landed need.
      if (!repeat || performance.now() < this.next) return true;
      this.next = performance.now() + 1000 / this.repeatsPerSecond;
    }
    const rest = Promise.all(this.others.map(o => o.send(tx, repeat).catch(() => false)));
    return taken || (await rest).some(Boolean);
  }
  async close() { await this.main.close?.(); }
}

export type Outcome = { landed: true; slot: number; err: unknown; sends: number; ms: number; seenMs: number } | { landed: false; refused?: string };

interface Flight {
  tx: Signed; sends: number; busy: boolean; lastSent: number; born: number; started: number;
  seen: boolean; seenAt: number; done(o: Outcome): void; fail(e: unknown): void;
  /** For each node, the block height after which this can never land, by that node's own count. 0 is not known yet. */
  ends: number[];
  /** For each node, what it last said if it called this final. */
  claims: ({ slot: number; err: unknown } | undefined)[];
  /** Since when nodes contradict each other about it, after its time was over. */
  disputed?: number;
}

/** How long a blockhash lives, in blocks. */
const LIFE = 150;
/** The servers behind one address can be this many blocks apart. */
const APART = 20;
/** When no other node answers for this long, it is said once. One node alone is never believed, neither about what landed nor about what is lost. */
const ALONE_MS = 30_000;
/** What waits for the word of a second node, at most. A node gives the last five thousand of a wallet in a few lists, and the memory has an end. */
const WAITING = 5000;
const DISPUTE_MS = 30_000;
const SLOW_MS = 5000;
const CROWD = 100;

export interface OutboxSettings { perSecond: number; pollMs: number; resendMs: number; window: number }

/** Keeps every signed transaction moving until the chain shows it as final, or shows that it can never land. */
export class Outbox {
  private flights = new Map<string, Flight>();
  private running = false;
  private closed = false;
  private hash?: { value: string; lastValid: number; at: number };
  private hashing?: Promise<{ value: string; lastValid: number }>;
  /** The newest final block of each node, by its own word. One that lies speaks only for itself. */
  private views: { slot: number; height: number }[];
  private looking: (Promise<void> | undefined)[] = [];
  private need: number;
  /** Counts blockhashes that led to nothing, so the next one comes from another node. */
  private lost = 0;
  private alone = { since: 0, times: 0, told: false };
  private seconding?: Promise<void>;
  private secondAt = 0;
  /** The newest slot in which something of ours became final. Balances from an older slot would be wrong. */
  newest = 0;
  readonly pacer: Pacer;
  readonly bell = new Bell();

  constructor(private nodes: Rpc[], private routes: Route[], readonly settings: OutboxSettings, private onWait: (why: string) => void = () => {}) {
    this.pacer = new Pacer(settings.perSecond);
    this.need = enough(nodes);
    this.views = nodes.map(() => ({ slot: 0, height: 0 }));
  }

  get size() { return this.flights.size; }

  /** Waits for its turn. Signing happens after this, so the blockhash is as fresh as it can be. */
  async turn(): Promise<{ value: string; lastValid: number }> {
    const unsent = () => { let n = 0; for (const f of this.flights.values()) if (!f.sends) n++; return n; };
    // What one node calls final needs no more room, only the word of a second one. When that one is gone, nothing new is paid after a while.
    const open = () => { let n = 0; for (const f of this.flights.values()) if (!f.claims.some(Boolean)) n++; return n; };
    while (!this.closed && (open() >= this.settings.window || this.flights.size - open() >= WAITING || unsent() > Math.max(16, this.settings.perSecond / 2))) await this.bell.wait(100);
    await this.pacer.take(false);
    return this.blockhash();
  }

  async blockhash(): Promise<{ value: string; lastValid: number }> {
    if (this.hash && Date.now() - this.hash.at < 2000) return this.hash;
    const from = this.lost % this.nodes.length;
    this.hashing ??= first([...this.nodes.slice(from), ...this.nodes.slice(0, from)], 'getLatestBlockhash', [{ commitment: 'finalized' }]).then(r => {
      this.hash = { value: r.value.blockhash, lastValid: r.value.lastValidBlockHeight, at: Date.now() };
      if (base58.decode(this.hash.value).length !== 32 || !Number.isSafeInteger(this.hash.lastValid)) throw new Error('The node gave a blockhash that cannot be used');
      return this.hash;
    }).finally(() => { this.hashing = undefined; });
    return this.hashing;
  }

  /** Resolves when the transaction is final, or when no node can ever accept it any more. */
  submit(tx: Signed): Promise<Outcome> {
    return new Promise((done, fail) => {
      if (this.closed) return fail(new Error('The connector is closed'));
      if (this.flights.has(tx.id)) return fail(new Error('This transaction is already on its way'));
      const f: Flight = { tx, sends: 0, busy: false, lastSent: 0, born: performance.now(), started: 0, seen: false, seenAt: 0, done, fail, ends: this.nodes.map(() => 0), claims: [] };
      this.flights.set(tx.id, f);
      this.push(f);
      this.start();
    });
  }

  private push(f: Flight) {
    f.busy = true;
    let open = this.routes.length, taken = false;
    const end = (ok: boolean) => {
      open--;
      const now = performance.now();
      if (ok && !taken) { taken = true; f.busy = false; f.sends++; f.lastSent = now; f.started ||= now; this.bell.ring(); }
      // No route took it, so it is tried again soon instead of after the usual time.
      else if (!open && !taken) { f.busy = false; f.lastSent = now - this.settings.resendMs + 250; }
    };
    const repeat = f.sends > 0;
    for (const r of this.routes) r.send(f.tx, repeat).then(end, () => end(false));
  }

  private start() {
    if (this.running) return;
    this.running = true;
    void Promise.all([this.repeat(), this.watch()]).finally(() => { this.running = false; if (this.flights.size && !this.closed) this.start(); });
  }

  private async repeat() {
    while (this.flights.size && !this.closed) {
      const now = performance.now();
      for (const f of [...this.flights.values()]) {
        if (f.busy || f.seen || now - f.lastSent < this.settings.resendMs || this.over(f)) continue;
        await this.pacer.take(true);
        if (this.closed) return;
        if (this.flights.has(f.tx.id) && !f.seen && !f.busy) this.push(f);
      }
      await this.bell.wait(50);
    }
  }

  private async watch() {
    let lookedAt = -Infinity;
    while (this.flights.size && !this.closed) {
      const began = performance.now();
      try {
        await this.poll();
        if (this.secondDue) this.seconding ??= this.second().catch(() => {}).finally(() => { this.secondAt = performance.now(); this.seconding = undefined; });
        // Each node in its own time, so a slow one holds nobody up.
        if (performance.now() - lookedAt > 2000) { lookedAt = performance.now(); this.nodes.forEach((_, i) => { this.looking[i] ??= this.look(i).catch(() => {}).finally(() => { this.looking[i] = undefined; }); }); }
        const late = [...this.flights.values()].filter(f => this.over(f));
        if (late.length) await this.bury(late);
      } catch (e) {
        if (!(e instanceof RpcError)) { for (const f of this.flights.values()) f.fail(e); this.flights.clear(); return; }
      }
      const rest = this.settings.pollMs - (performance.now() - began);
      if (this.flights.size) await pause(Math.max(20, rest));
    }
  }

  /**
   * Where this node stands, and how long what is signed by now can live by its count. What the node said that gave the blockhash
   * is not enough: with a height that is too low, everything would look lost at once and be paid for again.
   */
  private async look(i: number) {
    const began = performance.now(), node = this.nodes[i]!;
    const [now, hash] = await Promise.all([node.call('getEpochInfo', [{ commitment: 'finalized' }]), node.call('getLatestBlockhash', [{ commitment: 'processed' }])]);
    const slot = now.absoluteSlot, height = now.blockHeight, end = hash.value.lastValidBlockHeight;
    if (![slot, height, end].every(Number.isSafeInteger)) return;
    this.views[i] = { slot, height };
    for (const f of this.flights.values()) if (!f.ends[i] && f.born <= began) f.ends[i] = Math.max(end + APART, Math.min(f.tx.lastValid, end + LIFE));
  }

  private overAt(f: Flight, i: number) { return f.ends[i]! > 0 && this.views[i]!.height > f.ends[i]!; }
  private over(f: Flight) { return this.nodes.filter((_, i) => this.overAt(f, i)).length >= this.need; }

  /** What is not called final yet. Also those no node confirmed taking: a request that timed out may still have arrived. */
  private async poll() {
    await Promise.all(chunks([...this.flights.values()].filter(f => !f.claims.some(Boolean)), 256).map(async part => {
      const { value: r, node } = await firstFrom(this.nodes, 'getSignatureStatuses', [part.map(f => f.tx.id)], 1), i = this.nodes.indexOf(node);
      if (Array.isArray(r?.value)) part.forEach((f, k) => this.note(f, r.value[k], i));
    }));
  }

  /** Null when it did not answer. One that asked to slow down is left in peace instead of waited for. */
  private async ask(i: number, list: Flight[], options?: object): Promise<{ slot: number; value: any[] } | null> {
    const node = this.nodes[i]!;
    // Whether one that gave no answers is back shows in look(), which asks everybody.
    if (node.resting || node.out) return null;
    const r = await node.call('getSignatureStatuses', [list.map(f => f.tx.id), ...(options ? [options] : [])]).catch(e => { if (e instanceof RpcError) return null; throw e; });
    return Array.isArray(r?.value) && Number.isSafeInteger(r.context?.slot) ? { slot: r.context.slot, value: r.value } : null;
  }

  /**
   * The same slot and the same end from a second node. Otherwise one node could make up a landing, or put it in a wrong block.
   * That node is often a public one, which allows about ten questions of a kind in ten seconds. So a crowd is asked for with the
   * list of its wallet, a thousand in one answer, and only a few or stubborn ones by name.
   */
  private async second() {
    const now = performance.now();
    let asked = false, answered = false;
    for (const [i, node] of this.nodes.entries()) {
      // What takes unusually long is asked for everywhere, so one node cannot hide it.
      const claimed = () => [...this.flights.values()].filter(f => f.claims.some(Boolean) && !f.claims[i]), slow = [...this.flights.values()].filter(f => !f.claims.some(Boolean) && now - f.born > SLOW_MS);
      const first = claimed();
      if (first.length) asked = true;
      if (first.length > CROWD) {
        const oldest = Math.min(...first.map(f => f.claims.find(Boolean)!.slot));
        for (const signer of new Set(first.map(f => f.tx.signer))) {
          let before: string | undefined;
          for (let page = 0; page < 5 && !node.resting && !node.out; page++) {
            const rows = await node.call('getSignaturesForAddress', [signer, { limit: 1000, commitment: 'finalized', ...(before ? { before } : {}) }]).catch(e => { if (e instanceof RpcError) return null; throw e; });
            if (!Array.isArray(rows)) break;
            answered = true;
            for (const r of rows) { const f = this.flights.get(r?.signature); if (f) this.note(f, { ...r, confirmationStatus: 'finalized' }, i); }
            if (rows.length < 1000 || !(rows.at(-1).slot >= oldest)) break;
            before = rows.at(-1).signature;
          }
        }
      }
      const left = claimed(), few = left.length <= CROWD ? left : left.filter(f => now - f.born > SLOW_MS);
      for (const part of chunks([...few, ...slow], 256)) {
        const r = await this.ask(i, part);
        if (!r) break;
        answered = true;
        part.forEach((f, k) => {
          const was = f.claims.some(Boolean);
          this.note(f, r.value[k], i);
          // Not known here, so the first word is asked again, and it is sent again too: the same signature, which can only count once.
          if (was && !r.value[k]) f.claims = [];
        });
      }
    }
    if (answered || !asked) { this.alone = { since: 0, times: 0, told: false }; return; }
    if (!this.alone.times++) this.alone.since = now;
    // Everything stays on its way. When another node is back, it is asked what landed, and it all goes on from there.
    if (this.alone.told || this.alone.times <= 10 || now - this.alone.since <= ALONE_MS) return;
    this.alone.told = true;
    this.onWait('only one node answers, and a record counts when a second one has seen it too. Nothing is lost, and it goes on by itself when another node answers again');
  }

  /** A moment when the second node can be asked: soon for a few, in larger steps for a crowd. */
  private get secondDue() {
    if (this.need === 1) return false;
    let n = 0;
    for (const f of this.flights.values()) if (f.claims.some(Boolean)) n++;
    return performance.now() - this.secondAt > (n > CROWD ? 1250 : 350);
  }

  /** What one node says now. Final counts when enough nodes say it with the same slot. */
  private note(f: Flight, s: any, i: number) {
    f.claims[i] = s?.confirmationStatus === 'finalized' ? { slot: s.slot, err: s.err ?? null } : undefined;
    f.seen = !!s;
    if (!s) return;
    f.seenAt ||= performance.now();
    const c = f.claims[i];
    if (c && f.claims.filter(x => x && x.slot === c.slot && !x.err === !c.err).length >= this.need) this.finish(f, c);
  }

  private finish(f: Flight, s: any) {
    if (!this.flights.delete(f.tx.id)) return;
    this.newest = Math.max(this.newest, s.slot);
    const from = f.started || f.born;
    f.done({ landed: true, slot: s.slot, err: s.err ?? null, sends: Math.max(1, f.sends), ms: performance.now() - from, seenMs: f.seenAt - from });
    this.bell.ring();
  }

  /**
   * The blockhash is over for good once a final block is past its last height. A missing status only counts from a node that has
   * itself seen that final block. Two nodes must say so, when there are two, and none may know it. Anything less could lead to
   * paying twice.
   */
  private async bury(list: Flight[]) {
    for (const part of chunks(list, 256)) {
      const before = [...this.views];
      const answers = await Promise.all(this.nodes.map((_, i) => this.ask(i, part, { searchTransactionHistory: true })));
      let lost = false;
      part.forEach((f, i) => {
        const known = answers.some(a => a?.value[i]), gone = answers.filter((a, n) => a && !a.value[i] && this.overAt(f, n) && a.slot >= before[n]!.slot).length;
        answers.forEach((a, n) => { if (a && this.flights.has(f.tx.id)) this.note(f, a.value[i], n); });
        if (!this.flights.has(f.tx.id)) return;
        if (known) {
          // Usually it became final a moment ago and the next question settles it.
          if (!gone) f.disputed = undefined;
          else if (performance.now() - (f.disputed ??= performance.now()) > DISPUTE_MS && this.flights.delete(f.tx.id)) f.fail(new Error('The Solana nodes do not agree about a transaction, so nothing is sent again'));
          return;
        }
        if (gone < this.need || !this.flights.delete(f.tx.id)) return;
        lost = true;
        const refused = this.routes.map(r => r.refused).find(Boolean);
        f.done(f.sends ? { landed: false } : { landed: false, refused });
        this.bell.ring();
      });
      if (lost) { this.lost++; this.hash = undefined; }
    }
  }

  async close() {
    this.closed = true;
    for (const f of this.flights.values()) f.fail(new Error('The connector was closed while a transaction was on its way'));
    this.flights.clear();
    this.bell.ring();
    await Promise.all(this.routes.map(r => r.close?.()));
  }
}

export function chunks<T>(list: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}
