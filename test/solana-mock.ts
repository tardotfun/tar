// A small Solana for tests: one chain, and nodes in front of it that can lie, lag, refuse and lose things.
import { createPublicKey, randomBytes, verify } from 'node:crypto';
import { base58 } from '@scure/base';

const SPKI = Buffer.from('302a300506032b6570032100', 'hex'), SYSTEM = '11111111111111111111111111111111';
export interface MockTx { id: string; slot: number; wire: Uint8Array; signer: string; keys: string[]; fee: bigint; err: unknown }
export interface Wire { id: string; signer: string; keys: string[]; blockhash: string; priority: bigint; compute: number; program: string; data: Uint8Array; to?: string; lamports?: bigint }

export function readWire(w: Uint8Array): Wire {
  const v = new DataView(w.buffer, w.byteOffset, w.length), count = w[41]!, keys = Array.from({ length: count }, (_, i) => base58.encode(w.subarray(42 + 32 * i, 74 + 32 * i)));
  if (w[0] !== 129 || w[1] !== 1 || w.length > 4096 || v.getUint32(4, true) !== 15) throw new Error('not a version 1 transaction');
  let at = 42 + 32 * count;
  const priority = v.getBigUint64(at, true), compute = v.getUint32(at + 8, true);
  at += 16;
  const program = keys[w[at]!]!, accounts = w[at + 1]!, length = v.getUint16(at + 2, true), data = w.slice(at + 4 + accounts, at + 4 + accounts + length);
  if (at + 4 + accounts + length + 64 !== w.length) throw new Error('wrong length');
  const signature = w.subarray(w.length - 64), key = createPublicKey({ key: Buffer.concat([SPKI, w.subarray(42, 74)]), format: 'der', type: 'spki' });
  if (!verify(null, w.subarray(0, w.length - 64), key, signature)) throw new Error('wrong signature');
  const out: Wire = { id: base58.encode(signature), signer: keys[0]!, keys, blockhash: base58.encode(w.subarray(8, 40)), priority, compute, program, data };
  if (program === SYSTEM) { out.to = keys[1]!; out.lamports = new DataView(data.buffer, data.byteOffset).getBigUint64(4, true); }
  return out;
}

export class MockChain {
  slot = 1000;
  readonly least = 890_880n;
  /** Blocks a blockhash lives. */
  life: number;
  price = 0;
  balances = new Map<string, bigint>();
  txs: MockTx[] = [];
  hashes = new Map<string, number>();
  /** Every wire a node passed on, landed or not. */
  arrived: Wire[] = [];
  /** Decides what happens to a transaction that arrives. `times` counts how often this same one came. */
  rule: (w: Wire, times: number) => 'land' | 'lose' | 'fail' = () => 'land';
  private timer: ReturnType<typeof setInterval>;
  constructor(slotMs = 20, life = 150) { this.life = life; this.hash(); this.timer = setInterval(() => { this.slot++; this.hash(); }, slotMs); }
  private hash() { this.hashes.set(base58.encode(randomBytes(32)), this.slot + this.life); }
  /** Two slots are not final yet. */
  get final() { return this.slot - 2; }
  latest() { const [value, lastValid] = [...this.hashes].findLast(([, l]) => l <= this.final + this.life) ?? [...this.hashes][0]!; return { value, lastValid }; }
  balance(a: string) { return this.balances.get(a) ?? 0n; }
  take(wire: Uint8Array) {
    const w = readWire(wire);
    this.arrived.push(w);
    if (this.txs.some((t) => t.id === w.id) || !((this.hashes.get(w.blockhash) ?? 0) >= this.slot)) return;
    const what = this.rule(w, this.arrived.filter((x) => x.id === w.id).length), fee = 5000n + w.priority, has = this.balance(w.signer);
    if (what === 'lose' || has < fee || (has > fee && has - fee < this.least)) return;
    let left = has - fee, err: unknown = what === 'fail' ? { InstructionError: [0, 'Custom'] } : null;
    if (!err && w.to) {
      const rest = left - w.lamports!, there = this.balance(w.to) + w.lamports!;
      if (rest < 0n || (rest > 0n && rest < this.least) || there < this.least) err = { InstructionError: [0, { Custom: 1 }] };
      else { left = rest; this.balances.set(w.to, there); }
    }
    this.balances.set(w.signer, left);
    this.txs.push({ id: w.id, slot: this.slot, wire, signer: w.signer, keys: w.keys, fee, err });
  }
  stop() { clearInterval(this.timer); }
}

export class MockNode {
  asked: Record<string, number> = {};
  /** Slots this node is behind. */
  behind = 0;
  /** The oldest slot it still has. What is older is gone without a word, as on real nodes. */
  oldest = 0;
  /** So many questions of each kind in so many ms, then 429, as the public main network node does it. In a group each question counts. */
  limit?: { count: number; ms: number };
  /** Most transactions in one page of the fast history. */
  page = 1000;
  refused = 0;
  private used = new Map<string, number[]>();
  /** Gives an answer of its own, or nothing to answer normally. */
  hook: (method: string, params: any[]) => Response | { error: { code: number; message: string } } | { result: unknown } | undefined = () => undefined;
  genesis = 'MockGenesis';
  readonly url: string;
  readonly token = 'verysecrettoken1234567890';
  private server: ReturnType<typeof Bun.serve>;
  constructor(readonly chain: MockChain) {
    this.server = Bun.serve({ port: 0, fetch: async (request) => {
      const body = (await request.json()) as any, asked: any[] = Array.isArray(body) ? body : [body];
      if (this.limit) {
        const { count, ms } = this.limit, now = Date.now(), slow = { code: 429, message: 'Too many requests for a specific RPC call' };
        const open = asked.map(({ method }) => { const times = (this.used.get(method) ?? []).filter((t) => t > now - ms), ok = times.length < count; if (ok) times.push(now); this.used.set(method, times); return ok; });
        if (!open.includes(true)) { this.refused++; return Response.json({ jsonrpc: '2.0', error: slow, id: 1 }, { status: 429, headers: { 'retry-after': String(ms / 1000) } }); }
        if (open.includes(false)) return Response.json(asked.map((b, i) => (open[i] ? this.answer(b) : { jsonrpc: '2.0', id: b.id, error: slow })));
      }
      if (!Array.isArray(body)) { const a = this.answer(body); return a instanceof Response ? a : Response.json(a); }
      const all = body.map((b) => this.answer(b)), whole = all.find((a) => a instanceof Response);
      return (whole as Response) ?? Response.json(all);
    } });
    this.url = `http://127.0.0.1:${this.server.port}/${this.token}/`;
  }
  stop() { this.server.stop(true); }

  private answer({ id, method, params = [] }: any): any {
    this.asked[method] = (this.asked[method] ?? 0) + 1;
    const own = this.hook(method, params);
    if (own instanceof Response) return own;
    if (own) return { jsonrpc: '2.0', id, ...own };
    try { return { jsonrpc: '2.0', id, result: this.result(method, params) }; }
    catch (e: any) { return { jsonrpc: '2.0', id, error: { code: e.code ?? -32000, message: e.message } }; }
  }
  private result(method: string, p: any[]): unknown {
    const c = this.chain, slot = c.slot - this.behind, final = slot - 2, options = p.findLast((x: any) => x && typeof x === 'object' && !Array.isArray(x)) ?? {};
    if (options.minContextSlot > final) throw Object.assign(new Error('Minimum context slot has not been reached'), { code: -32016 });
    const top = options.commitment === 'finalized' ? final : slot, seen = c.txs.filter((t) => t.slot <= slot);
    const row = (t: MockTx) => ({ slot: t.slot, transaction: [Buffer.from(t.wire).toString('base64'), 'base64'], meta: { err: t.err, fee: Number(t.fee) }, version: 1 });
    const mine = (a: string) => seen.filter((t) => t.slot <= final && t.slot >= this.oldest && t.keys.includes(a));
    switch (method) {
      case 'getGenesisHash': return this.genesis;
      case 'getSlot': return top;
      case 'getEpochInfo': return { absoluteSlot: top, blockHeight: top };
      case 'getLatestBlockhash': { const { value, lastValid } = c.latest(); return { context: { slot }, value: { blockhash: value, lastValidBlockHeight: lastValid } }; }
      case 'getMinimumBalanceForRentExemption': return Number(c.least);
      case 'getRecentPrioritizationFees': return [{ slot, prioritizationFee: c.price }];
      case 'getBalance': {
        // The balance now, with everything newer than the asked slot taken back.
        let b = c.balance(p[0]);
        for (const t of c.txs) if (t.slot > top) { const w = readWire(t.wire); if (t.signer === p[0]) b += t.fee + (t.err ? 0n : w.lamports ?? 0n); if (!t.err && w.to === p[0]) b -= w.lamports!; }
        return { context: { slot: top }, value: Number(b) };
      }
      case 'simulateTransaction': return { context: { slot }, value: { err: c.balance(readWire(Buffer.from(p[0], 'base64')).signer) ? null : 'AccountNotFound' } };
      case 'sendTransaction': { const wire = new Uint8Array(Buffer.from(p[0], 'base64')), { id } = readWire(wire); c.take(wire); return id; }
      case 'getSignatureStatuses': return { context: { slot }, value: p[0].map((id: string) => { const t = seen.find((x) => x.id === id); return t ? { slot: t.slot, err: t.err, confirmationStatus: t.slot <= final ? 'finalized' : 'confirmed' } : null; }) };
      case 'getTransaction': { const t = seen.find((x) => x.id === p[0] && x.slot <= final && x.slot >= this.oldest); return t ? row(t) : null; }
      case 'getFirstAvailableBlock': return this.oldest;
      case 'getBlock': if (p[0] < this.oldest) throw Object.assign(new Error(`Block ${p[0]} cleaned up, does not exist on node. First available block: ${this.oldest}`), { code: -32001 }); return { transactions: seen.filter((t) => t.slot === p[0]).map(row) };
      case 'getSignaturesForAddress': {
        const all = mine(p[0]).reverse(), from = options.before ? all.findIndex((t) => t.id === options.before) + 1 : 0;
        return all.slice(from, from + (options.limit ?? 1000)).map((t) => ({ signature: t.id, slot: t.slot, err: t.err }));
      }
      case 'getTransactionsForAddress': {
        const all = mine(p[0]).filter((t) => !t.err && t.slot >= options.filters.slot.gte && t.slot <= options.filters.slot.lte), from = Number(options.paginationToken ?? 0), to = from + Math.min(options.limit, this.page);
        return { data: all.slice(from, to).map((t) => ({ ...row(t), transactionIndex: c.txs.indexOf(t) })), paginationToken: to < all.length ? String(to) : null };
      }
      default: throw Object.assign(new Error('Method not found'), { code: -32601 });
    }
  }
}
