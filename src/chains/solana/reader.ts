import { gather } from './agree';
import { inspect, signedByPayer, type Inspected } from './codec';
import { chunks, pause } from './outbox';
import { coins, enough, first, order, Rpc, RpcError, WrongNetwork, type SolanaNetwork } from './rpc';

/** `fee` is what the node says, `due` what the signed bytes say. */
export interface OnChain { id: string; slot: number; index: number | null; err: unknown; fee: bigint; due: bigint | null; signer: string | null; bytes: Uint8Array | null }
export interface Place { id: string; slot: number }

/** A first guess of what other people's part of a block weighs, corrected by every block that is read. */
const BLOCK_BYTES: Record<SolanaNetwork, number> = { solana: 6_000_000, 'solana-devnet': 60_000, 'solana-testnet': 20_000, 'solana-local': 5_000 };
const RECORD_BYTES = 6_500;
/** Providers count questions, not bytes, so each one is treated like this much more to load. */
const QUESTION_BYTES = 60_000;
/** What some nodes have forgotten is often left only with a public one that allows about one question a second. Then a question costs as much as a whole block. */
const OLD_QUESTION_BYTES = 6_000_000;
export const VERSION = { encoding: 'base64', commitment: 'finalized', maxSupportedTransactionVersion: 1 } as const;

/** A thousand transactions each, so more than the largest item. */
const MOST_PAGES = 10_000;
/** How long one question waits for nodes that ask to slow down. Old data can be read at the pace of a public node, and failing in the middle would begin it all again. */
const PATIENCE = 600_000;
/** After a failure the node that answers getTransactionsForAddress is not asked that way for this long. */
const BULK_REST = 300_000;

/**
 * `tries`: so many times everybody is asked. `lone`: only for reading where the hash of the data proves that nothing is missing or wrong, and never
 * for what is paid. It holds what only one of several lists names. That is left out when nobody shows it, because then it was made up.
 */
interface How { tries?: number; lone?: Set<string> }

interface Row extends OnChain { raw: Inspected | null }
function onChain(row: any, slot: number, index: number | null): Row {
  const raw = inspect(new Uint8Array(Buffer.from(row.transaction[0], 'base64')));
  return { raw, id: raw?.id ?? '', slot, index, err: row.meta?.err ?? null, fee: coins(row.meta?.fee), due: raw?.fee ?? null, signer: raw?.data ? raw.signer : null, bytes: raw?.data ?? null };
}
/** A node can say anything, but it cannot sign. Whatever the payer did not sign loses its ID and its data. */
function sure({ raw, ...t }: Row): OnChain { return raw && signedByPayer(raw) ? t : { ...t, id: '', signer: null, bytes: null }; }

export class Reader {
  /** Weight of what others put in one block. */
  private others: number;
  private bulkFrom = 0;
  /** The oldest block of each node, by its own word. */
  private readonly firsts = new Map<Rpc, { until: number; block: Promise<number> }>();
  constructor(private nodes: Rpc[], private bulk: Rpc | undefined, network: SolanaNetwork, private settings: { groupSize: number; parallel: number }) { this.others = BLOCK_BYTES[network]; }

  /** Many nodes forget after some hours, and say so only here: a list is shorter then, and a transaction is just not there. */
  private oldest(n: Rpc): Promise<number> {
    const known = this.firsts.get(n), now = Date.now();
    if (known && now < known.until) return known.block;
    if (n.out) return Promise.resolve(Infinity);
    const entry = { until: now + 300_000, block: first([n], 'getFirstAvailableBlock', [], 2, 12_000).then((x: unknown) => {
      if (!Number.isSafeInteger(x)) throw new RpcError(`${n.name} does not say how far back it goes`, 0, true);
      // It goes on forgetting while this is remembered.
      return (x as number) && (x as number) + 1000;
    }).catch((e) => {
      if (e instanceof RpcError && e.code === -32601) return 0;
      entry.until = Date.now() + 15_000;
      return Infinity;
    }) };
    this.firsts.set(n, entry);
    return entry.block;
  }
  /** `able` still have this slot. `all` are these first and then the others, which sometimes have more than they say. `old` when some have forgotten it. */
  private async near(slot: number): Promise<{ able: Rpc[]; all: Rpc[]; old: boolean }> {
    const from = await Promise.all(this.nodes.map(n => this.oldest(n))), has = (n: Rpc) => from[this.nodes.indexOf(n)]! <= slot, sorted = order(this.nodes), able = sorted.filter(has);
    return { able, all: [...able, ...sorted.filter(n => !has(n))], old: from.some(x => x > slot && x !== Infinity) };
  }

  /** The first node that shows it whole, unchanged and where it should be. Null only when nodes that must know it do not. */
  async one(id: string, slot?: number): Promise<OnChain | null> {
    const { able, all } = slot === undefined ? { able: this.nodes, all: order(this.nodes) } : await this.near(slot);
    let failed: OnChain | null = null, trouble: unknown, heard = 0, left = all;
    const fits = (t: OnChain | null | undefined) => { if (!t || t.id !== id || (slot !== undefined && t.slot !== slot)) return false; if (t.err !== null) failed = t; return t.err === null; };
    // One quick question for each, so that nobody waits for one that gives no answer. Those that did not answer are asked again with patience.
    for (const tries of [1, 6]) {
      const silent: Rpc[] = [];
      for (const node of left) {
        const row = await first([node], 'getTransaction', [id, VERSION], tries).catch(e => { trouble = e; return undefined; });
        const t = row && sure(onChain(row, row.slot, null));
        if (fits(t)) return t;
        if (!able.includes(node)) continue;
        if (row === undefined) silent.push(node); else heard++;
      }
      if (heard >= Math.max(1, enough(able))) break;
      left = silent;
    }
    // Some nodes forget old transaction IDs but still have the block.
    if (slot !== undefined) for (const node of all) {
      const block = await this.block(slot, 1, [node]).catch(e => { if (e instanceof RpcError) return null; throw e; });
      const there = block?.find(t => t.id === id), t = there && sure(there);
      if (t && fits(t)) return t;
    }
    if (!failed && heard < Math.max(1, enough(able))) throw trouble ?? new RpcError('No Solana node that answers has blocks this old', 0, true);
    return failed;
  }

  private async block(slot: number, ours = 1, nodes?: Rpc[]): Promise<Row[] | null> {
    if (!nodes) { const { able, all } = await this.near(slot); nodes = able.length ? able : all; }
    const block = await first(nodes, 'getBlock', [slot, { ...VERSION, transactionDetails: 'full', rewards: false }], 5, PATIENCE);
    if (!block) return null;
    const size = block.transactions.reduce((n: number, t: any) => n + t.transaction[0].length + 1200, 0);
    this.others = this.others * 0.8 + Math.max(0, size - ours * RECORD_BYTES) * 0.2;
    return block.transactions.map((row: any, i: number) => onChain(row, slot, i));
  }

  /** Splits places in chain order into questions: a whole block where that is less to load, otherwise groups of single transactions. */
  private async questions(places: Place[], how: How): Promise<(() => Promise<OnChain[]>)[]> {
    if (!places.length) return [];
    const question = (await this.near(places[0]!.slot)).old ? OLD_QUESTION_BYTES : QUESTION_BYTES;
    const out: (() => Promise<OnChain[]>)[] = [];
    let single: Place[] = [];
    const flush = () => { for (const g of chunks(single, this.settings.groupSize)) out.push(() => this.singles(g, how)); single = []; };
    for (let at = 0; at < places.length;) {
      const slot = places[at]!.slot;
      let end = at;
      while (end < places.length && places[end]!.slot === slot) end++;
      const part = places.slice(at, end);
      if (part.length > 1 && part.length * (RECORD_BYTES + question) > this.others + part.length * RECORD_BYTES + question) { flush(); out.push(() => this.fromBlock(slot, part, how)); }
      else single.push(...part);
      at = end;
    }
    flush();
    return out;
  }

  private async fromBlock(slot: number, part: Place[], how: How): Promise<OnChain[]> {
    // A node that no longer has the block may still know the transactions by name.
    const block = await this.block(slot, part.length).catch(e => { if (e instanceof RpcError) return null; throw e; });
    const by = new Map<string, OnChain>(), wanted = new Set(part.map(p => p.id));
    for (const row of block ?? []) if (wanted.has(row.id)) { const t = sure(row); if (t.id) by.set(t.id, t); }
    // Whatever the block did not show is asked for by name. Missing data is an error, never a shorter list.
    const missing = part.filter(p => !by.has(p.id));
    for (const g of chunks(missing, this.settings.groupSize)) for (const t of await this.singles(g, how)) by.set(t.id, t);
    return part.flatMap(p => by.get(p.id) ?? []);
  }

  /** Reads many transactions. Keeps the given order. */
  async many(places: Place[], tries?: number): Promise<OnChain[]> {
    const at = new Map(places.map((p, i) => [p.id, i])), out: OnChain[] = [];
    for await (const part of ahead(await this.questions([...places].sort((a, b) => a.slot - b.slot), { tries }), this.settings.parallel)) out.push(...part);
    return out.sort((a, b) => at.get(a.id)! - at.get(b.id)!);
  }

  private async singles(group: Place[], { tries: most = 12, lone }: How): Promise<OnChain[]> {
    const found = new Map<string, OnChain>(), { able, all } = await this.near(group[0]!.slot), asked = able.length ? able : all, end = Date.now() + PATIENCE;
    /** Not readable, or not what was asked for. Taken as a transaction without data only when a second node says the same. Where only one still has it, that one is enough for reading. */
    const odd = new Map<string, Set<Rpc>>(), need = lone ? Math.min(enough(this.nodes), asked.length) : enough(this.nodes);
    /** What these can never answer. The others may. */
    const never = new Set<Rpc>();
    let left = group, last: unknown, spare = all.filter(n => !asked.includes(n));
    const ask = async (node: Rpc): Promise<'answered' | 'failed' | 'slow'> => {
      let how: 'answered' | 'failed' | 'slow' = 'answered';
      const bad = (e: unknown) => {
        last = e;
        if (!(e instanceof RpcError || e instanceof WrongNetwork)) throw e;
        if (e instanceof RpcError && e.code === 429) how = 'slow'; else if (how !== 'slow') how = 'failed';
        if (e instanceof WrongNetwork || !e.retry) never.add(node);
      };
      const answers = await node.group(left.map(p => ({ method: 'getTransaction', params: [p.id, VERSION] }))).catch(e => { bad(e); return []; });
      answers.forEach((a: any, i) => {
        if (a instanceof Error) bad(a);
        else if (a) {
          const id = left[i]!.id, t = sure(onChain(a, a.slot, null)), by = odd.get(id) ?? new Set();
          if (t.id === id) { found.set(id, t); return; }
          odd.set(id, by.add(node));
          if (by.size >= need) found.set(id, { ...t, id, signer: null, bytes: null });
        }
      });
      left = left.filter(p => !found.has(p.id));
      return how;
    };
    /** The others sometimes have more than they say, so they are asked once. */
    const others = async () => { for (const n of spare.splice(0)) if (left.length && !n.resting && !n.out) await ask(n); };
    for (let tries = 1; ; tries++) {
      // Being told to slow down costs time and is no answer. The node itself waits before it asks again.
      let open = order(asked).filter(n => !never.has(n)), clear = open.length > 0;
      while (open.length && left.length) {
        const slow: Rpc[] = [];
        for (const node of open) if (left.length) { const how = await ask(node); if (how === 'slow' && Date.now() < end) slow.push(node); else if (how !== 'answered') clear = false; }
        if (slow.length) { await others(); await pause(100); }
        open = slow;
      }
      await others();
      if (!left.length || (lone && clear && tries > 1 && left.every(p => lone.has(p.id)))) return group.flatMap(p => found.get(p.id) ?? []);
      if (tries >= most || asked.every(n => never.has(n))) break;
      await pause(Math.min(200 * 2 ** tries, 4000));
    }
    throw last instanceof Error ? last : new Error(`${left.length} final transactions could not be read yet`);
  }

  /**
   * All transactions of one wallet that succeeded, oldest first, whole and final. When the node that answers getTransactionsForAddress
   * fails in the middle, the others go on from the slot it had reached, without what was given out of that slot already.
   */
  async *history(address: string, from: number, to: number): AsyncGenerator<OnChain> {
    const last = { slot: from, ids: new Set<string>() };
    // Whoever lists must itself have seen the last slot, or the list would be too short without a word.
    if (yield* this.fast(address, from, to, Number.isSafeInteger(to) ? to : undefined, last)) return;
    for await (const t of this.bySignatures(address, last.slot, to)) if (!last.ids.has(t.id)) yield t;
  }

  /** What getTransactionsForAddress gives, for as long as it works. True when it got to the end. `last` says how far it came. */
  async *fast(address: string, from: number, to: number, minSlot?: number, last = { slot: from, ids: new Set<string>() }): AsyncGenerator<OnChain, boolean> {
    const { bulk } = this;
    if (!bulk || bulk.out || Date.now() < this.bulkFrom) return false;
    const page = async (paginationToken?: string): Promise<{ data: any[]; paginationToken?: string }> => {
      // Others can answer too, so it gets a few tries within some seconds and no more.
      for (let tries = 1, began = Date.now(); ; tries++) {
        try {
          const r = await bulk.call('getTransactionsForAddress', [address, {
            ...VERSION, transactionDetails: 'full', sortOrder: 'asc', limit: 1000, ...(paginationToken ? { paginationToken } : {}), ...(minSlot ? { minContextSlot: minSlot } : {}),
            filters: { slot: { gte: from, lte: to }, status: 'succeeded' },
          }]);
          if (!Array.isArray(r?.data)) throw new RpcError(`${bulk.name} gave no list`, 0, true);
          return r;
        } catch (e) { if (!(e instanceof RpcError && e.retry) || tries === 4 || Date.now() - began > 5_000) throw e; }
        await pause(400 * tries);
      }
    };
    try {
      // The next page loads while this one is used.
      for (let next: ReturnType<typeof page> | undefined = page(); next;) {
        const now: Awaited<ReturnType<typeof page>> = await next;
        next = now.paginationToken ? page(now.paginationToken) : undefined;
        next?.catch(() => {});
        for (const row of now.data) {
          const t = sure(onChain(row, row.slot, row.transactionIndex));
          if (!(t.slot >= last.slot)) throw new RpcError(`${bulk.name} gave a list that is not in order`, 0, true);
          if (t.slot > last.slot) { last.slot = t.slot; last.ids.clear(); }
          if (t.id) last.ids.add(t.id);
          yield t;
        }
      }
      return true;
    } catch { this.bulkFrom = Date.now() + BULK_REST; return false; }
  }

  private async *bySignatures(address: string, from: number, to: number): AsyncGenerator<OnChain> {
    const { places, lone } = await this.listed(address, from, to);
    for await (const part of ahead(await this.questions(places, { lone }), this.settings.parallel)) for (const t of part) if (t.err === null) yield t;
  }

  /**
   * What the nodes that still have the first slot list, put together, oldest first. Two when two can be had, because one alone can leave something out,
   * and some addresses have many machines behind them of which not all have what they say. Whoever reads it has the hash and sees what is missing.
   */
  private async listed(address: string, from: number, to: number): Promise<{ places: Place[]; lone: Set<string> }> {
    const { able } = await this.near(from), began = Date.now();
    if (!able.length) throw new RpcError('No Solana node that answers has blocks this old', 0, true);
    const { got, why } = await gather(able.map(n => this.signatures(address, from, to, Number.isSafeInteger(to) ? to : undefined, [n], PATIENCE)), all => (all.length && Date.now() - began > (all.length >= enough(able) ? 3_000 : 60_000) ? true : undefined));
    if (!got.length) throw why;
    const lists = [...got].sort((a, b) => b.length - a.length), places = lists[0]!, times = new Map(places.map(p => [p.id, 1]));
    if (lists.length === 1) return { places, lone: new Set() };
    for (const l of lists.slice(1)) for (const p of l) { const n = times.get(p.id) ?? 0; if (!n) places.push(p); times.set(p.id, n + 1); }
    return { places: places.sort((a, b) => a.slot - b.slot), lone: new Set(places.filter(p => times.get(p.id) === 1).map(p => p.id)) };
  }

  /** Newest first on the node, returned oldest first. */
  async signatures(address: string, from: number, to: number, minSlot?: number, nodes = this.nodes, patienceMs?: number): Promise<Place[]> {
    const out: Place[] = [];
    let before: string | undefined;
    for (let pages = 0; ; pages++) {
      if (pages === MOST_PAGES) throw new Error('A Solana node gave a list without an end');
      const page: any[] = await first(nodes, 'getSignaturesForAddress', [address, { limit: 1000, commitment: 'finalized', ...(before ? { before } : {}), ...(minSlot ? { minContextSlot: minSlot } : {}) }], 8, patienceMs);
      for (const s of page) if (s.err === null && s.slot >= from && s.slot <= to) out.push({ id: s.signature, slot: s.slot });
      if (page.length < 1000 || page.at(-1).slot < from) return out.reverse();
      before = page.at(-1).signature;
    }
  }
}

/** Runs several at once and gives the results in order. */
async function* ahead<T>(jobs: (() => Promise<T>)[], width: number): AsyncGenerator<T> {
  const running: Promise<T>[] = [];
  let at = 0;
  const fill = () => { while (at < jobs.length && running.length < width) { const p = jobs[at++]!(); p.catch(() => {}); running.push(p); } };
  for (fill(); running.length;) {
    const result = await running.shift()!;
    fill();
    yield result;
  }
}
