import { chunks, pause } from './outbox';
import { enough, order, RpcError, type Rpc } from './rpc';

/** A node that takes longer than this gets company from the next one. */
const SLOW_MS = 1500;

/** Several nodes of different companies, of which one may lie. What decides about money counts only when two of them say the same. */
export class Voices {
  readonly need: number;
  constructor(readonly nodes: readonly Rpc[]) { this.need = enough(nodes); }

  /** One that asked to slow down is left in peace, as long as others can answer. */
  ask<T>(node: Rpc, work: (node: Rpc) => Promise<T>): Promise<T> {
    return node.resting && this.nodes.length > this.need ? Promise.reject(new RpcError(`${node.name} asks to slow down`, 429, true)) : work(node);
  }

  /** The first answer that two nodes give. `words` holds everything that must be equal. While they differ they are asked again, because often one is only a moment behind. */
  async same<T>(what: string, work: (node: Rpc) => Promise<T>, words: (value: T) => string, patienceMs = 8000): Promise<T> {
    for (const end = Date.now() + patienceMs; ; await pause(400)) {
      const r = await this.round(work, words);
      if ('value' in r) return r.value;
      // An answer that no waiting changes, such as a wrong address.
      if (r.answers < this.need && r.why instanceof RpcError && !r.why.retry && this.nodes.length - r.refusals < this.need) throw r.why;
      if (Date.now() > end) throw r.answers < this.need ? this.few(r.why) : new Error(`The Solana nodes do not agree about ${what}`);
    }
  }
  few(why: unknown): Error { return new Error(`Too few Solana nodes answer: ${why instanceof Error ? why.message : 'no reason given'}`); }

  /** The first two are asked at once, another one when these fail, differ or take long. */
  private round<T>(work: (node: Rpc) => Promise<T>, words: (value: T) => string): Promise<{ value: T } | { answers: number; refusals: number; why: unknown }> {
    const left = order(this.nodes), votes = new Map<string, number>();
    let open = 0, answers = 0, refusals = 0, best = 0, over = false, why: unknown;
    return new Promise((done) => {
      const end = (r: { value: T } | { answers: number; refusals: number; why: unknown }) => { if (!over) { over = true; clearInterval(timer); done(r); } };
      const more = () => {
        const node = left.shift();
        if (!node) { if (!open) end({ answers, refusals, why }); return; }
        open++;
        this.ask(node, work).then((value) => {
          const w = words(value), n = (votes.get(w) ?? 0) + 1;
          answers++; votes.set(w, n); best = Math.max(best, n);
          if (n >= this.need) end({ value });
        }).catch((e) => { why = e; if (e instanceof RpcError && !e.retry) refusals++; }).finally(() => { open--; if (!over && best + open < this.need) more(); });
      };
      const timer = setInterval(more, SLOW_MS);
      for (let i = 0; i < this.need; i++) more();
    });
  }

  /** What each wallet holds for good. Wallet by wallet, so one that changes all the time does not hold up the others. */
  async balances(addresses: string[], patienceMs = 8000): Promise<bigint[]> {
    const sure = new Map<string, bigint>();
    for (const end = Date.now() + patienceMs; ; await pause(400)) {
      let few: Error | null = null;
      for (const part of chunks([...new Set(addresses)].filter((a) => !sure.has(a)), 100)) {
        const said = new Map<string, bigint[]>(), left = order(this.nodes);
        let answers = 0, why: unknown;
        for (let width = this.need; left.length && part.some((a) => !sure.has(a)); width = 1) {
          const open = part.filter((a) => !sure.has(a));
          for (const r of await Promise.allSettled(left.splice(0, width).map((n) => this.ask(n, () => holdings(n, open, 'finalized'))))) {
            if (r.status === 'rejected') { why = r.reason; continue; }
            answers++;
            open.forEach((a, i) => { const all = [...(said.get(a) ?? []), r.value[i]!]; said.set(a, all); if (all.filter((x) => x === r.value[i]).length >= this.need) sure.set(a, r.value[i]!); });
          }
        }
        if (answers < this.need) few = this.few(why);
      }
      if (addresses.every((a) => sure.has(a))) return addresses.map((a) => sure.get(a)!);
      if (Date.now() > end) throw few ?? new Error('The Solana nodes do not agree about what a wallet holds');
    }
  }
  /** The most that any of two nodes knows of, final or not. A reason to look closer, nothing more. */
  async hint(addresses: string[]): Promise<bigint[]> {
    const out: bigint[] = [];
    for (const part of chunks(addresses, 100)) {
      const left = shuffled(this.nodes), good: bigint[][] = [];
      let why: unknown;
      while (left.length && good.length < this.need) for (const r of await Promise.allSettled(left.splice(0, this.need - good.length).map((n) => this.ask(n, () => holdings(n, part, 'confirmed'))))) if (r.status === 'fulfilled') good.push(r.value); else why = r.reason;
      if (!good.length) throw this.few(why);
      out.push(...part.map((_, i) => good.map((g) => g[i]!).reduce((a, b) => (a > b ? a : b))));
    }
    return out;
  }
}

/** Takes answers as they come. Ends as soon as `enough` gives something, or when all have answered or failed. */
export function gather<T, R>(work: Promise<T>[], enough: (got: T[]) => R | undefined): Promise<{ got: T[]; found?: R; why?: unknown }> {
  const got: T[] = [];
  let open = work.length, why: unknown;
  return new Promise((done, fail) => {
    const look = () => { try { const found = enough(got); if (found !== undefined || !open) { clearInterval(timer); done({ got, found, why }); } } catch (e) { clearInterval(timer); fail(e); } };
    const timer = setInterval(look, 250);
    for (const w of work) void w.then((x) => { got.push(x); }, (e) => { why = e; }).then(() => { open--; look(); });
  });
}

/** Another one begins each time, so one that hides something can do so only now and then. */
export function shuffled<T>(list: readonly T[]): T[] {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [out[i], out[j]] = [out[j]!, out[i]!]; }
  return out;
}

async function holdings(node: Rpc, addresses: string[], commitment: 'confirmed' | 'finalized'): Promise<bigint[]> {
  const r = await node.call('getMultipleAccounts', [addresses, { commitment, encoding: 'base64', dataSlice: { offset: 0, length: 0 } }]);
  if (!Array.isArray(r?.value) || r.value.length !== addresses.length) throw new RpcError(`${node.name} gave a list that does not fit`, 0, true);
  return r.value.map((a: any) => {
    if (a === null) return 0n;
    // Above nine million SOL a number is no longer exact here. No wallet that saves data holds that much, and for others it only matters that there is something.
    if (typeof a?.lamports !== 'number' || !Number.isInteger(a.lamports) || a.lamports < 0) throw new RpcError(`${node.name} gave an amount that cannot be read`, 0, true);
    return BigInt(a.lamports);
  });
}
