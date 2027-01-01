import { company, enough, grouped, LATE_MS, reached, readUpTo, within, type Voice } from '../evm/votes';
import { decodeTx, equalBytes, hex, idOf, place, scriptOf, type BitcoinNetwork, type Coin, type Out, type Tx } from './tx';

export type NodeSetting =
  /** Bitcoin Core or a provider with the same calls. `wallets` lets it follow addresses by itself, which only an own node allows. */
  | { kind: 'core'; url: string; user?: string; password?: string; wallets?: boolean }
  /** Any server with the Esplora calls. */
  | { kind: 'esplora'; url: string };

/** The node did not give a usable answer. Says nothing about the request. Never carries the address, which can hold a token. */
export class NodeError extends Error {}
/** What a node cannot do at all. That is no fault, and it has no voice there. */
class Unsupported extends NodeError {}
/** Public servers do not list an address with more than some hundred coins. Anybody can bring an address there. */
export class Full extends NodeError {}
class WrongNetwork extends Error {}
export class Refused extends Error {
  constructor(readonly why: 'fee' | 'missing' | 'other', message: string) { super(message); }
}
export interface Tip { height: number; hash: string }
export interface Block { height: number; hash: string }
export interface Found extends Tx { id: string; block: Block | null }
/** A coin as one node lists it. */
export interface Listed extends Coin { block: Block | null }
/** `depth` is 1 for the newest block and 0 while waiting. */
export interface Held extends Coin { depth: number }
export type Where = Block | 'waiting' | null;
export type Used = 'no' | 'waiting' | 'block' | null;
/** Which transactions of an address are not needed, and the block up to which all of them are known. */
export interface Past { skip(id: string): boolean; since: number }

export interface Node {
  readonly name: string;
  /** Knows the coins and the history of an address. */
  readonly lists: boolean;
  tip(): Promise<Tip>;
  first(): Promise<string>;
  estimate(blocks: number): Promise<bigint | null>;
  limits(): Promise<{ floor: bigint; step: bigint }>;
  coins(address: string): Promise<Listed[]>;
  /** Its block, waiting, or null when this node does not know it. */
  where(tx: string): Promise<Where>;
  /** Who used an output up: nobody, a waiting transaction, or one in a block. Null when the transaction it belongs to is not in a block. */
  used(tx: string, vout: number): Promise<Used>;
  /** Which of these outputs nobody has used up yet, not even a waiting transaction. */
  unspent(tx: string, vouts: number[]): Promise<{ at: Where; free: boolean[] }>;
  outs(tx: string): Promise<Out[] | null>;
  tx(id: string, block?: number): Promise<Found | null>;
  /** Newest or oldest first, depending on the node. Stops early where the order allows it. */
  history(address: string, past?: Past): AsyncIterable<Found>;
  push(raw: Uint8Array): Promise<void>;
}

const words = (body: Uint8Array): string => new TextDecoder().decode(body);
const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const FIRST: Record<BitcoinNetwork, string> = {
  bitcoin: '000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f',
  'bitcoin-testnet4': '00000000da84f2bafbbc53dee25a72ae507ff4914b867c565be350b0da8bf043',
  'bitcoin-local': '0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206',
};

/** Largest answers in bytes. A page of history can hold 25 full records, each of them several times as text. */
const SMALL = 1 << 20, LIST = 16 << 20, WHOLE = 24 << 20, PAGE = 96 << 20;
/** More entries than any wallet here can have. */
const MOST_PAGES = 4_000;

/** What we call ourselves. Some of these servers refuse whoever gives the bare name of a browser. */
const NAME = 'esplora-client/1';
/** Questions a second to one company, and how many may come at once after a rest. */
const PACE = 5, ROOM = 20;
/** Quiet after a refusal, doubled with every further one. */
const QUIET = 30_000, LONGEST = 600_000;
/** Public servers shut out whoever asks too much, and then all servers of that company at once. So their questions stand in one line, and after a refusal nothing is asked at all for a while. */
class Line {
  private static all = new Map<string, Line>();
  static of(company: string): Line { let l = Line.all.get(company); if (!l) Line.all.set(company, l = new Line()); return l; }
  private next = 0;
  private until = 0;
  private refusals = 0;
  private silent = 0;
  get quiet(): boolean { return Date.now() < this.until; }
  async turn(): Promise<void> {
    const now = Date.now(), at = Math.max(this.next, now - ((ROOM - 1) * 1000) / PACE);
    this.next = at + 1000 / PACE;
    if (at > now) await pause(at - now);
  }
  refused(wait: number): void { if (!this.quiet) this.until = Date.now() + Math.min(LONGEST, Math.max(wait, QUIET * 2 ** Math.min(this.refusals++, 5))); }
  /** Some only stop answering. Three times in a row is taken as a refusal too. */
  silence(): void { if (++this.silent >= 3) { this.silent = 0; this.refused(0); } }
  fine(): void { this.silent = 0; if (!this.quiet) this.refusals = 0; }
}

async function request(name: string, url: string, init: RequestInit, limit = SMALL, line?: Line, tries = 3): Promise<{ status: number; body: Uint8Array }> {
  for (let i = 1; ; i++) {
    await line?.turn();
    // Also for those that were still standing in line when it came.
    if (line?.quiet) throw new NodeError(`${name} is given a rest`);
    let wait = Math.min(250 * 2 ** i, 8000), why = 'did not answer';
    try {
      const response = await fetch(url, { ...init, headers: { 'user-agent': NAME, ...init.headers }, signal: AbortSignal.timeout(limit > LIST ? 90_000 : 30_000) });
      const body = await readUpTo(response, limit);
      if (!body) { why = 'gave an answer that is far too large'; i = tries; }
      else if (response.status !== 429 && response.status < 502) { line?.fine(); return { status: response.status, body }; }
      else {
        const asked = Number(response.headers.get('retry-after')) * 1000 || 0;
        why = `answered with status ${response.status}`;
        wait = Math.max(wait, Math.min(asked, 30_000));
        if (line && response.status === 429) { line.refused(asked); i = tries; }
      }
    } catch { line?.silence(); /* the reason could hold the address of the node */ }
    if (i >= tries) throw new NodeError(`${name} ${why}`);
    await pause(wait);
  }
}

function refusal(message: string): Refused | null {
  if (/already in (block chain|utxo set|mempool)|already-in-mempool|already-known|same-nonwitness-data/i.test(message)) return null;
  const why = /insufficient fee|relay fee not met|mempool min fee|does not improve|rejecting replacement/i.test(message) ? 'fee' : /missing-?inputs|missingorspent|mempool-conflict/i.test(message) ? 'missing' : 'other';
  return new Refused(why, `A node refused the transaction: ${message.slice(0, 200)}`);
}

/** Amounts arrive as decimal coins. Eight decimals are exact for every amount that can exist. */
const satoshi = (coins: number): bigint => {
  if (typeof coins !== 'number' || !(coins >= 0) || coins > 21e6) throw new NodeError('A node gave an amount that makes no sense');
  return BigInt(coins.toFixed(8).replace('.', ''));
};

// Nothing a node names is used before it has the right shape.
const id = (x: unknown): string => { if (typeof x !== 'string' || !/^[0-9a-f]{64}$/.test(x)) throw new NodeError('A node gave an ID that makes no sense'); return x; };
/** Blocks and output numbers. */
const count = (x: unknown, most = 100_000_000): number => { if (typeof x !== 'number' || !Number.isInteger(x) || x < 0 || x > most) throw new NodeError('A node gave a number that makes no sense'); return x; };
const list = <T>(x: unknown, most: number): T[] => { if (!Array.isArray(x) || x.length > most) throw new NodeError('A node gave a list that makes no sense'); return x as T[]; };

/** Outputs of transactions seen before. Many records share one parent. */
class Outputs {
  private kept = new Map<string, Out[]>();
  get(id: string): Out[] | undefined { return this.kept.get(id); }
  add(id: string, outs: Out[]): Out[] {
    if (this.kept.size >= 2000) this.kept.delete(this.kept.keys().next().value!);
    this.kept.set(id, outs);
    return outs;
  }
}
async function fill(tx: Tx, parent: (id: string) => Promise<Out[]>): Promise<void> {
  for (const i of tx.ins) {
    if (/^0+$/.test(i.tx)) continue;
    const out = (await parent(i.tx))[i.vout];
    if (!out) throw new NodeError('A node gave the wrong transaction');
    i.value = out.value; i.script = out.script;
  }
}
function checked(raw: Uint8Array, id: string): Tx {
  let tx: Tx;
  try { tx = decodeTx(raw); } catch { throw new NodeError('A node gave the wrong transaction'); }
  if (idOf(tx) !== id) throw new NodeError('A node gave the wrong transaction');
  return tx;
}

/** Public servers also answer with 203 when something in between keeps a copy. */
const fine = (status: number): boolean => status >= 200 && status < 300;
class RpcFault extends Error { constructor(readonly code: number, message: string) { super(message); } }

export class CoreNode implements Node {
  private outputs = new Outputs();
  private ready = new Map<string, Promise<void>>();
  readonly lists: boolean;
  constructor(private setting: Extract<NodeSetting, { kind: 'core' }>, readonly name: string) { this.lists = setting.wallets === true; }

  async call<T = any>(method: string, params: unknown[] = [], wallet?: string, limit = SMALL): Promise<T> {
    const { url, user, password } = this.setting, headers: Record<string, string> = { 'content-type': 'application/json' };
    if (user !== undefined) headers.authorization = `Basic ${btoa(`${user}:${password ?? ''}`)}`;
    const to = wallet === undefined ? url : `${url.replace(/\/$/, '')}/wallet/${wallet}`;
    for (let i = 0; ; i++) {
      const { status, body } = await request(this.name, to, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }, limit);
      let json: any;
      try { json = JSON.parse(words(body)); } catch { /* said below */ }
      if (typeof json !== 'object' || json === null) throw new NodeError(`${this.name} answered with status ${status}`);
      if (json.error) {
        const code = Number(json.error.code ?? 0);
        if (code === -28 && i < 60) { await pause(500); continue; }
        if (code === -32601 || code === -32600 || code === -32604 || status === 403) throw new Unsupported(`${this.name} does not offer ${method}`);
        // Over a limit, or a fault inside. Neither is about what was asked.
        if (status === 401 || code === -32603 || code <= -32000 && code >= -32099 || code === 429) throw new NodeError(`${this.name} answered with status ${status}`);
        throw new RpcFault(code, String(json.error.message ?? 'unknown error'));
      }
      if (!('result' in json)) throw new NodeError(`${this.name} gave no result`);
      return json.result;
    }
  }
  first = () => this.call<string>('getblockhash', [0]);
  async tip() { const hash = id(await this.call('getbestblockhash')); return { hash, height: await this.heightOf(hash) }; }
  private heightOf = async (hash: string): Promise<number> => count((await this.call<{ height: number }>('getblockheader', [id(hash)])).height);
  private hashAt = async (height: number): Promise<string> => id(await this.call('getblockhash', [height]));
  async estimate(blocks: number) {
    const { feerate } = await this.call<{ feerate?: number }>('estimatesmartfee', [Math.max(blocks, 1), 'economical']);
    return feerate === undefined ? null : satoshi(feerate);
  }
  async limits() {
    const m = await this.call<{ mempoolminfee: number; minrelaytxfee: number; incrementalrelayfee: number }>('getmempoolinfo');
    const low = satoshi(m.mempoolminfee), relay = satoshi(m.minrelaytxfee);
    return { floor: low > relay ? low : relay, step: satoshi(m.incrementalrelayfee) };
  }

  private follow(address: string): Promise<void> {
    if (!this.setting.wallets) throw new Unsupported(`${this.name} does not follow addresses`);
    let done = this.ready.get(address);
    if (!done) {
      done = (async () => {
        try { await this.call('createwallet', [address, true, true, '', false, true, false]); }
        catch (e) {
          if (!(e instanceof RpcFault)) throw e;
          await this.call('loadwallet', [address]).catch((x) => { if (!/already loaded/i.test(String(x?.message))) throw x; });
        }
        const { descriptor } = await this.call<{ descriptor: string }>('getdescriptorinfo', [`addr(${address})`]);
        // Blocks from before this format are not searched.
        const [answer] = await this.call<{ success: boolean }[]>('importdescriptors', [[{ desc: descriptor, timestamp: 1_796_083_200 }]], address);
        if (!answer?.success) throw new NodeError(`${this.name} cannot follow the address`);
      })().catch((e) => { this.ready.delete(address); throw e instanceof RpcFault ? new NodeError(`${this.name}: ${e.message.slice(0, 200)}`) : e; });
      this.ready.set(address, done);
    }
    return done;
  }
  async coins(address: string): Promise<Listed[]> {
    await this.follow(address);
    const all = list<{ txid: string; vout: number; amount: number; confirmations: number }>(await this.call('listunspent', [0, 9_999_999, [address], true], address, LIST), 50_000), { height } = await this.tip(), hashes = new Map<number, Promise<string>>();
    const at = async (depth: number): Promise<Block | null> => { if (!depth) return null; const h = height - count(depth) + 1; let hash = hashes.get(h); if (!hash) hashes.set(h, (hash = this.hashAt(h))); return { height: h, hash: await hash }; };
    return Promise.all(all.map(async (c) => ({ tx: id(c.txid), vout: count(c.vout), value: satoshi(c.amount), block: await at(c.confirmations) })));
  }
  async where(tx: string): Promise<Where> {
    const out = await this.call<{ bestblock: string; confirmations: number } | null>('gettxout', [tx, 0, true]);
    if (out) {
      if (!out.confirmations) return 'waiting';
      const height = (await this.heightOf(out.bestblock)) - count(out.confirmations) + 1;
      return { height, hash: await this.hashAt(height) };
    }
    try {
      const t = await this.call<{ blockhash?: string; confirmations?: number }>('getrawtransaction', [tx, 1], undefined, WHOLE);
      if (!t.blockhash) return 'waiting';
      // The index also remembers blocks that were dropped from the chain. A transaction that is only there is nowhere.
      return t.confirmations ? { height: await this.heightOf(t.blockhash), hash: id(t.blockhash) } : null;
    } catch (e) { if (e instanceof RpcFault && e.code === -5) return this.indexed(); throw e; }
  }
  private hasIndex?: boolean;
  /** Without its index a node also says "unknown" about transactions that did land, and that could lead to paying again. */
  private async indexed(): Promise<null> {
    this.hasIndex ??= 'txindex' in await this.call<object>('getindexinfo').catch((e) => { if (e instanceof Unsupported) return { txindex: 1 }; throw e; });
    if (!this.hasIndex) throw new Unsupported(`${this.name} needs its transaction index`);
    return null;
  }
  async used(tx: string, vout: number): Promise<Used> {
    const at = await this.where(tx);
    if (!at || at === 'waiting') return null;
    if (await this.call('gettxout', [tx, vout, true])) return 'no';
    return (await this.call('gettxout', [tx, vout, false])) ? 'waiting' : 'block';
  }
  async unspent(tx: string, vouts: number[]) {
    const at = await this.where(tx), free: boolean[] = [];
    for (const v of vouts) free.push(at !== null && (await this.call('gettxout', [tx, v, true])) !== null);
    return { at, free };
  }
  async outs(tx: string): Promise<Out[] | null> {
    try { return this.outputs.get(tx) ?? this.outputs.add(tx, checked(hex.decode(await this.call<string>('getrawtransaction', [tx, 0], undefined, WHOLE)), tx).outs); }
    catch (e) { if (e instanceof RpcFault && e.code === -5) return null; throw e; }
  }
  async tx(id: string, block?: number): Promise<Found | null> {
    let t: { hex: string; blockhash?: string; confirmations?: number; vin: { prevout?: { value: number; scriptPubKey: { hex: string } } }[] };
    try {
      const at = block === undefined ? undefined : await this.call<string>('getblockhash', [block]).catch((e) => { if (e instanceof RpcFault) return undefined; throw e; });
      t = await this.call('getrawtransaction', at ? [id, 2, at] : [id, 2], undefined, WHOLE).catch((e) => { if (at && e instanceof RpcFault) return this.call('getrawtransaction', [id, 2], undefined, WHOLE); throw e; });
    } catch (e) { if (e instanceof RpcFault && (e.code === -5 || e.code === -8)) return null; throw e; }
    if (t.blockhash && !t.confirmations) return null;
    const tx = checked(hex.decode(t.hex), id);
    if (t.vin.length !== tx.ins.length) throw new NodeError('A node gave the wrong transaction');
    if (t.vin.every((v) => v.prevout)) t.vin.forEach(({ prevout }, n) => Object.assign(tx.ins[n]!, { value: satoshi(prevout!.value), script: hex.decode(prevout!.scriptPubKey.hex) }));
    else await fill(tx, async (p) => this.outputs.get(p) ?? this.outputs.add(p, checked(hex.decode(await this.call<string>('getrawtransaction', [p, 0], undefined, WHOLE)), p).outs));
    return { ...tx, id, block: t.blockhash ? { height: await this.heightOf(t.blockhash), hash: t.blockhash } : null };
  }
  async *history(address: string, { skip, since }: Past = { skip: () => false, since: 0 }): AsyncGenerator<Found> {
    await this.follow(address);
    const ids = new Set<string>(), { height } = await this.tip();
    for (let at = 0; at < MOST_PAGES * 25; at += 1000) {
      const page = list<{ txid: string; confirmations: number }>(await this.call('listtransactions', ['*', 1000, at], address, LIST), 1000);
      for (const t of page) if (t.confirmations >= 0 && !skip(id(t.txid)) && (!t.confirmations || height - t.confirmations + 1 > since)) ids.add(t.txid);
      if (page.length < 1000) break;
    }
    for (const id of ids) { const t = await this.tx(id); if (t) yield t; }
  }
  async push(raw: Uint8Array) {
    try { await this.call('sendrawtransaction', [hex.encode(raw)]); }
    catch (e) {
      if (!(e instanceof RpcFault)) throw e;
      // Only these say that the transaction itself was judged. After anything else it may still have been taken.
      if (![-22, -25, -26, -27].includes(e.code)) throw new NodeError(`${this.name} could not take the transaction`);
      const why = refusal(e.message);
      if (why) throw why;
    }
  }
}

interface Status { confirmed: boolean; block_height?: number; block_hash?: string }
const blockOf = (s: Status): Block | null => (s?.confirmed === true ? { height: count(s.block_height), hash: id(s.block_hash) } : null);
interface EsploraTx {
  txid: string; version: number; locktime: number; status: Status;
  vin: { txid: string; vout: number; sequence: number; scriptsig?: string; witness?: string[]; prevout: { value: number; scriptpubkey: string } | null }[];
  vout: { value: number; scriptpubkey: string }[];
}
const whole = (n: number): bigint => { if (!Number.isSafeInteger(n) || n < 0) throw new NodeError('A node gave an amount that makes no sense'); return BigInt(n); };

export class EsploraNode implements Node {
  private outputs = new Outputs();
  private base: string;
  private line?: Line;
  private newest?: Tip;
  readonly lists = true;
  constructor(setting: Extract<NodeSetting, { kind: 'esplora' }>, readonly name: string, network?: BitcoinNetwork) {
    this.base = setting.url.replace(/\/$/, '');
    if (network !== 'bitcoin-local') this.line = Line.of(company(setting.url));
  }

  private async get(path: string, limit = SMALL): Promise<Uint8Array | null> {
    const { status, body } = await request(this.name, this.base + path, {}, limit, this.line);
    if (fine(status)) return body;
    const text = words(body.subarray(0, 500));
    if (status === 404 || (status === 400 && /not found/i.test(text))) return null;
    if (/too many/i.test(text)) throw new Full(`${this.name} has too many entries for one address`);
    throw new NodeError(`${this.name} answered with status ${status}`);
  }
  private async text(path: string, limit?: number): Promise<string | null> { const body = await this.get(path, limit); return body && words(body).trim(); }
  private async json<T>(path: string, limit?: number): Promise<T | null> {
    const text = await this.text(path, limit);
    if (text === null) return null;
    try { const x = JSON.parse(text); if (typeof x === 'object' && x !== null) return x as T; } catch { /* said below */ }
    throw new NodeError(`${this.name} gave an answer that cannot be read`);
  }
  private async need<T>(path: string, limit?: number): Promise<T> { return (await this.json<T>(path, limit)) ?? this.empty(); }
  private empty(): never { throw new NodeError(`${this.name} gave no answer`); }

  first = async () => (await this.text('/block-height/0')) ?? this.empty();
  async tip() {
    // A public address is often several servers, and one of them may not know the newest block of another yet.
    for (let i = 0; ; i++) {
      const hash = id((await this.text('/blocks/tip/hash')) ?? this.empty());
      if (hash === this.newest?.hash) return this.newest;
      const block = await this.json<{ height: number }>(`/block/${hash}`);
      if (block) return (this.newest = { hash, height: count(block.height) });
      if (i >= 5) this.empty();
      await pause(1000);
    }
  }
  async estimate(blocks: number) {
    const all = await this.need<Record<string, number>>('/fee-estimates');
    for (let n = blocks; n > 0; n--) {
      const rate = all[n];
      if (rate === undefined) continue;
      if (typeof rate !== 'number' || !(rate > 0) || rate > 1e6) throw new NodeError(`${this.name} gave a price that makes no sense`);
      return BigInt(Math.ceil(rate * 1000));
    }
    return null;
  }
  // These servers do not publish their limits. This is what current node software ships with, and a refusal raises it.
  limits = async () => ({ floor: 100n, step: 100n });
  async coins(address: string): Promise<Listed[]> {
    const all = list<{ txid: string; vout: number; value: number; status: Status }>(await this.need(`/address/${address}/utxo`, LIST), 50_000);
    return all.map((c) => ({ tx: id(c.txid), vout: count(c.vout), value: whole(c.value), block: blockOf(c.status) }));
  }
  async where(tx: string): Promise<Where> {
    // Some servers answer "not confirmed" here for a transaction they have never seen, so that answer is checked.
    const s = await this.json<Status>(`/tx/${tx}/status`), block = s && blockOf(s);
    if (block) return block;
    return s && (await this.get(`/tx/${tx}/raw`, WHOLE)) !== null ? 'waiting' : null;
  }
  async used(tx: string, vout: number): Promise<Used> {
    const at = await this.where(tx);
    if (!at || at === 'waiting') return null;
    const s = await this.need<{ spent: boolean; status?: Status }>(`/tx/${tx}/outspend/${vout}`);
    return s.spent === false ? 'no' : s.status?.confirmed === true ? 'block' : 'waiting';
  }
  async unspent(tx: string, vouts: number[]) {
    const at = await this.where(tx);
    if (!at) return { at, free: vouts.map(() => false) };
    const all = vouts.length > 1 ? list<{ spent: boolean }>(await this.need(`/tx/${tx}/outspends`, LIST), 200_000) : null;
    return { at, free: await Promise.all(vouts.map(async (v) => (all ? all[v] : await this.need<{ spent: boolean }>(`/tx/${tx}/outspend/${v}`))?.spent === false)) };
  }
  async outs(tx: string): Promise<Out[] | null> { return this.outputs.get(tx) ?? this.raw(tx).then((t) => t && this.outputs.add(tx, t.outs)); }
  private async raw(id: string): Promise<Tx | null> {
    const body = await this.get(`/tx/${id}/raw`, WHOLE);
    return body && checked(body, id);
  }
  async tx(id: string): Promise<Found | null> {
    const [tx, status] = await Promise.all([this.raw(id), this.json<Status>(`/tx/${id}/status`)]);
    if (!tx) return null;
    await this.fill(tx);
    return { ...tx, id, block: status && blockOf(status) };
  }
  private fill(tx: Tx): Promise<void> { return fill(tx, async (p) => this.outputs.get(p) ?? this.outputs.add(p, ((await this.raw(p)) ?? this.empty()).outs)); }
  private async found(t: EsploraTx): Promise<Found> {
    let tx: Tx;
    try { tx = {
      version: t.version, lockTime: t.locktime,
      ins: t.vin.map((i) => ({ tx: i.txid, vout: i.vout, sequence: i.sequence, scriptSig: hex.decode(i.scriptsig ?? ''), witness: (i.witness ?? []).map(hex.decode), value: whole(i.prevout?.value ?? 0), script: hex.decode(i.prevout?.scriptpubkey ?? '') })),
      outs: t.vout.map((o) => ({ value: whole(o.value), script: hex.decode(o.scriptpubkey) })),
    }; } catch { throw new NodeError(`${this.name} gave a transaction that cannot be read`); }
    if (idOf(tx) !== t.txid) throw new NodeError(`${this.name} gave the wrong transaction`);
    // Without what it spends, a payment of our own would look like one of a stranger, and would be made again. So that is looked up.
    if (t.vin.some((i) => !i.prevout && i.vout !== 0xffffffff)) await this.fill(tx);
    return { ...tx, id: t.txid, block: blockOf(t.status) };
  }
  async *history(address: string, { skip, since }: Past = { skip: () => false, since: 0 }): AsyncGenerator<Found> {
    for (const t of list<EsploraTx>(await this.need(`/address/${address}/txs/mempool`, PAGE), 1000)) if (!skip(id(t.txid))) yield await this.found(t);
    const seen = new Set<string>();
    for (let last = '', pages = 0; pages < MOST_PAGES; pages++) {
      const page = list<EsploraTx>(await this.need(`/address/${address}/txs/chain${last}`, PAGE), 1000), fresh = page.filter((t) => !seen.has(id(t.txid)));
      for (const t of fresh) { seen.add(t.txid); if (!skip(t.txid)) yield await this.found(t); }
      // Nothing new, or everything from here on is known.
      if (!fresh.length || fresh.every((t) => { const b = blockOf(t.status); return b !== null && b.height <= since; })) return;
      last = `/${fresh.at(-1)!.txid}`;
    }
  }
  async push(raw: Uint8Array) {
    const { status, body } = await request(this.name, `${this.base}/tx`, { method: 'POST', body: hex.encode(raw) }, SMALL, this.line);
    if (fine(status)) return;
    const text = words(body);
    if (status !== 400 || !/"?code"?\s*:\s*-2[2567]\b/.test(text)) throw new NodeError(`${this.name} answered with status ${status}`);
    const why = refusal(text);
    if (why) throw why;
  }
}

interface Answer<T> { from: string; value?: T; error?: Error }
/** Hears what one company says about the past of an address. */
export interface Listener { hear(t: Found): void; end(): string[] }
/** One node, who runs it, and how well it answers. */
class Member {
  readonly company: string;
  private failedAt = 0;
  /** Too slow a moment ago. */
  lateUntil = 0;
  private open = 0;
  private checked?: Promise<void>;
  constructor(readonly node: Node, url: string, private network: BitcoinNetwork) { this.company = company(url); }
  get sick(): boolean { return Date.now() - this.failedAt < 30_000; }
  get late(): boolean { return Date.now() < this.lateUntil; }
  /** It said something impossible, so for a while the others are asked first. */
  blame(): void { this.failedAt = Date.now(); }
  /** Goes on without this node when it takes too long. For what another node can answer as well. */
  soon<T>(answer: Promise<T>): Promise<T> { return within(answer, 5_000, () => { this.lateUntil = Date.now() + LATE_MS; return new NodeError(`${this.node.name} did not answer in time`); }); }
  /** A wrong address in the settings must never lead to a payment on another network. */
  private check(): Promise<void> {
    if (!this.checked) {
      this.checked = this.node.first().then((hash) => { if (hash !== FIRST[this.network]) throw new WrongNetwork(`${this.node.name} is not on ${this.network}`); });
      this.checked.catch(() => { this.checked = undefined; });
    }
    return this.checked;
  }
  async ask<T>(what: (node: Node) => Promise<T>): Promise<T> {
    // One that does not answer would otherwise collect more and more open questions.
    if (this.open >= (this.sick ? 4 : this.late ? 12 : 200)) throw new NodeError(`${this.node.name} did not answer`);
    this.open++;
    try { await this.check(); const value = await what(this.node); this.failedAt = 0; return value; }
    catch (e) {
      if (e instanceof Refused || e instanceof Unsupported || e instanceof Full || e instanceof WrongNetwork) throw e;
      this.failedAt = Date.now();
      // Whatever a node sends that nobody expected is a fault of that node.
      throw e instanceof NodeError ? e : new NodeError(`${this.node.name} gave an answer that cannot be used`);
    } finally { this.open--; }
  }
}
const voices = <T>(answers: Answer<T>[]): Voice<T>[] => answers.filter((a) => a.value !== undefined).map((a) => ({ from: a.from, value: a.value as T }));
const companies = (list: { from: string }[]): number => new Set(list.map((x) => x.from)).size;
const inBlock = (w: Where): w is Block => w !== null && w !== 'waiting';
/** The last agreed price is used this long when too few nodes answer. */
const PRICE_HOLDS = 600_000;
const TIP_HOLDS = 10_000;
/** Transactions whose coins are asked for one by one, the most valuable first. */
const MOST_ASKED = 400;

/**
 * Several nodes as one. Nothing that leads to paying, or to calling something saved, hangs on the word of one company: two must say the same. Bytes are
 * different, because a transaction proves itself. Transactions go to all nodes.
 */
export class Nodes {
  readonly all: Member[];
  /** Companies that must say the same. */
  readonly need: number;
  /** The same for lists of an address, which not every node has. */
  readonly needLists: number;
  private rates = new Map<number, { at: number; agreed: number; rate: bigint }>();
  private outputs = new Outputs();
  private top?: { at: number; tip: Promise<Tip> };
  constructor(private network: BitcoinNetwork, settings: NodeSetting[], private ceiling: bigint) {
    if (!settings.length) throw new Error('Bitcoin needs at least one node');
    this.all = settings.map((s, i) => new Member(s.kind === 'core' ? new CoreNode(s, `Bitcoin node ${i + 1}`) : new EsploraNode(s, `Bitcoin node ${i + 1}`, network), s.url, network));
    this.need = enough(this.all.map((m) => m.company));
    const lists = new Set(this.all.filter((m) => m.node.lists).map((m) => m.company)).size;
    this.needLists = Math.max(1, Math.min(this.need, lists));
    if (network === 'bitcoin' && lists < 2) throw new Error('The Bitcoin main network needs servers of at least two companies that know the coins of an address, because no single one is believed');
  }
  /** Every node. Ends when all have answered, or a little after enough companies have. One that failed or was too slow a moment ago is only waited for when it is needed. */
  private async every<T>(ask: (node: Node) => Promise<T>, need = this.need, of = this.all, content: (said: Voice<T>[]) => boolean = () => false): Promise<Answer<T>[]> {
    const well = of.filter((m) => !m.sick && !m.late), out: Answer<T>[] = of.map((m) => ({ from: m.company, error: new NodeError(`${m.node.name} did not answer in time`) }));
    const answers = await new Promise<Answer<T>[]>((done) => {
      let left = of.length, timer: ReturnType<typeof setTimeout> | undefined;
      const over = new Set<Member>(), end = (): void => { clearTimeout(timer); done([...out]); };
      const slow = (): void => { for (const m of well) if (!over.has(m)) m.lateUntil = Date.now() + LATE_MS; end(); };
      of.forEach((m, i) => void m.ask(ask).then((value) => { out[i] = { from: m.company, value }; }, (error: Error) => { out[i] = { from: m.company, error }; }).then(() => {
        over.add(m);
        const said = voices(out), heard = companies(said) >= need || content(said), rest = well.some((x) => !over.has(x));
        if (--left === 0 || (heard && !rest)) return end();
        if (heard || (!rest && well.length && !of.some((m) => m.late && !m.sick && !over.has(m)))) timer ??= setTimeout(slow, heard ? 1_500 : 6_000);
      }));
    });
    // One node of another network only loses its voice.
    const wrong = answers.find((a) => a.error instanceof WrongNetwork);
    if (wrong && companies(answers.filter((a) => !(a.error instanceof WrongNetwork))) < need) throw wrong.error;
    return answers;
  }
  private tooFew(answers: Answer<unknown>[], what: string): NodeError {
    const faults = answers.flatMap((a) => (a.error ? [a.error] : [])), why = faults.find((e) => e instanceof Unsupported) ?? faults[0];
    return new NodeError(companies(voices(answers)) ? `Too few Bitcoin nodes answer about ${what}${why ? `: ${why.message}` : ''}` : why?.message ?? 'No Bitcoin node answers');
  }
  private async heard<T>(ask: (node: Node) => Promise<T>, what: string): Promise<Voice<T>[]> {
    const answers = await this.every(ask), said = voices(answers);
    if (companies(said) < this.need) throw this.tooFew(answers, what);
    return said;
  }

  /** The highest block that enough companies have reached. Every wallet asks for it at every look, so all of them share one answer for some seconds. */
  tip(): Promise<Tip> {
    if (this.network === 'bitcoin-local') return this.reach();
    const had = this.top, now = Date.now();
    if (had && now - had.at < TIP_HOLDS) return had.tip;
    const top = { at: now, tip: this.reach() };
    this.top = top;
    top.tip.catch(() => { if (this.top === top) this.top = undefined; });
    return top.tip;
  }
  private async reach(): Promise<Tip> {
    const said = await this.heard((n) => n.tip(), 'the newest block'), height = reached(said.map((v) => ({ from: v.from, value: v.value.height })), this.need)!;
    return grouped(said.filter((v) => v.value.height === height), (t) => t.hash)[0]!.value;
  }
  private places = (tx: string): Promise<Voice<Where>[]> => this.heard((n) => n.where(tx), 'a transaction');
  private agreed(said: Voice<Where>[]): number | null {
    const [best, next] = grouped(said.filter((v): v is Voice<Block> => inBlock(v.value)), (b) => `${b.height}:${b.hash}`);
    return best && best.companies.size >= this.need && best.companies.size > (next?.companies.size ?? 0) ? best.value.height : null;
  }
  /** The block that enough companies name, or waiting when enough of them know it. Null means that it has to go out again, and nothing more than that. */
  async where(tx: string): Promise<number | 'waiting' | null> {
    const said = await this.places(tx);
    return this.agreed(said) ?? (companies(said.filter((v) => v.value !== null)) >= this.need ? 'waiting' : null);
  }
  /** True only when enough companies have never heard of it, and nobody has. */
  async nowhere(tx: string): Promise<boolean> { return (await this.places(tx)).every((v) => v.value === null); }
  /** Throws while the nodes do not agree. */
  async used(tx: string, vout: number): Promise<Used> {
    const said = await this.heard((n) => n.used(tx, vout), 'an output'), [best, next] = grouped(said, String);
    if (best!.companies.size >= this.need && best!.companies.size > (next?.companies.size ?? 0)) return best!.value;
    // One of them may be a block behind.
    if (companies(said.filter((v) => v.value === 'waiting' || v.value === 'block')) >= this.need) return 'waiting';
    throw new NodeError('The Bitcoin nodes do not agree about an output');
  }

  private held(coin: Coin, votes: Voice<Block | null>[], tip: Tip): Held {
    const height = this.agreed(votes);
    return { tx: coin.tx, vout: coin.vout, value: coin.value, depth: height === null ? 0 : Math.max(1, tip.height - height + 1) };
  }
  /** What lies on an address. A coin counts when enough companies have it, and is left out when enough of them do not. Anything in between has to wait. */
  async coins(address: string, ignore: (c: Coin) => boolean = () => false): Promise<Held[]> {
    const tip = await this.tip(), listing = this.all.filter((m) => m.node.lists), answers = await this.every((n) => n.coins(address), this.needLists, listing), lists = voices(answers);
    if (companies(lists) < this.needLists) throw answers.find((a) => a.error instanceof Full)?.error ?? this.tooFew(answers, 'the coins of an address');
    const found = new Map<string, { coin: Coin; votes: Voice<Block | null>[] }>();
    for (const { from, value } of lists) for (const c of value) {
      if (ignore(c)) continue;
      const key = `${place(c)}:${c.value}`, had = found.get(key), vote = { from, value: c.block };
      if (had) had.votes.push(vote); else found.set(key, { coin: { tx: c.tx, vout: c.vout, value: c.value }, votes: [vote] });
    }
    const out: Held[] = [], short: Coin[] = [];
    for (const { coin, votes } of found.values()) {
      if (companies(votes) >= this.need) out.push(this.held(coin, votes, tip));
      else if (companies(lists) - companies(votes) < this.need) short.push(coin);
    }
    // Two may name different amounts for the same coin. Only the transaction behind it can tell.
    const script = scriptOf(this.network, address), real: Coin[] = [];
    if (short.length > MOST_ASKED) short.sort((a, b) => (a.value < b.value ? 1 : -1)).length = MOST_ASKED;
    await several(short, 4, async (c) => { const o = (await this.outs(c.tx))[c.vout]; if (o?.value === c.value && script && equalBytes(o.script, script)) real.push(c); });
    return real.length ? [...out, ...await this.check(real, tip)] : out;
  }
  /** The same for coins that are known already, one question for each transaction. Needs no list of the address. */
  async check(coins: Coin[], tip?: Tip): Promise<Held[]> {
    const now = tip ?? await this.tip(), of = new Map<string, Coin[]>(), out: Held[] = [], worth = (l: Coin[]): bigint => l.reduce((n, c) => n + c.value, 0n);
    for (const c of coins) { const l = of.get(c.tx); if (l) l.push(c); else of.set(c.tx, [c]); }
    const queue = [...of].sort((a, b) => (worth(a[1]) < worth(b[1]) ? 1 : -1)).slice(0, MOST_ASKED);
    await several(queue, 4, async ([tx, list]) => {
      const said = await this.heard((n) => n.unspent(tx, list.map((c) => c.vout)), 'a coin');
      list.forEach((coin, i) => {
        const votes = said.filter((v) => v.value.free[i] && v.value.at !== null).map((v) => ({ from: v.from, value: inBlock(v.value.at) ? v.value.at : null })), yes = companies(votes);
        if (yes >= this.need) out.push(this.held(coin, votes, now));
        // Somebody may only be behind. But once it is a little older, leaving money out would be as wrong as counting what is not there.
        else if (votes.some((v) => v.value && now.height > v.value.height) && companies(said.filter((v) => !v.value.free[i])) < this.need) throw new NodeError('The Bitcoin nodes do not agree about a coin');
      });
    });
    return out;
  }
  /** The outputs of a transaction. Its ID proves them, so one node is enough. */
  outs(tx: string): Promise<Out[]> {
    const had = this.outputs.get(tx);
    return had ? Promise.resolve(had) : this.first((n) => n.outs(tx), 'a transaction').then((o) => this.outputs.add(tx, o));
  }
  /** The first node that gives something. Only for what proves itself. */
  private async first<T>(ask: (node: Node) => Promise<T | null>, what: string): Promise<T> {
    let last: Error | undefined;
    for (const [m, hurry] of this.turns()) {
      try { const answer = m.ask(ask), value = await (hurry ? m.soon(answer) : answer); if (value !== null) return value; } catch (e) { if (!(e instanceof NodeError) && !(e instanceof WrongNetwork)) throw e; last ??= e; }
    }
    throw last ?? new NodeError(`No Bitcoin node has ${what}`);
  }
  private ordered(of = this.all): Member[] { const place = (m: Member): number => (m.sick ? 2 : m.late ? 1 : 0); return [...of].sort((a, b) => place(a) - place(b)); }
  /** One after the other, first in a hurry, and then with patience those that were too slow. */
  private *turns(): Generator<[Member, boolean]> {
    const all = this.ordered();
    for (const m of all) yield [m, all.length > 1];
    if (all.length > 1) for (const m of all) if (m.late) yield [m, false];
  }
  /** What `open` makes of a transaction that enough companies have in the same block. It must prove what it needs by itself. Null when there is nothing. */
  async read<T>(tx: string, open: (t: Found) => T | null): Promise<{ value: T; height: number } | null> {
    const said = await this.places(tx), height = this.agreed(said);
    if (height === null) {
      const not = companies(said.filter((v) => !inBlock(v.value)));
      if (not >= this.need && not > companies(said.filter((v) => inBlock(v.value)))) return null;
      throw new NodeError('The Bitcoin nodes do not agree about a transaction');
    }
    let some = false, last: Error | undefined;
    for (const [m, hurry] of this.turns()) {
      try { const answer = m.ask((n) => n.tx(tx, height)), t = await (hurry ? m.soon(answer) : answer); if (!t) continue; some = true; const value = open(t); if (value !== null) return { value, height }; } catch (e) { if (!(e instanceof NodeError) && !(e instanceof WrongNetwork)) throw e; last ??= e; }
    }
    if (some) return null;
    throw last ?? new NodeError('No Bitcoin node has the transaction');
  }

  /** Lowest price of a transaction, and of replacing one, for each 1,000 vbytes. */
  async limits(): Promise<{ floor: bigint; step: bigint }> {
    const said = await this.heard((n) => n.limits(), 'the limits for fees'), of = (part: 'floor' | 'step'): bigint => reached(said.map((v) => ({ from: v.from, value: v.value[part] })), this.need)!;
    return { floor: of('floor'), step: of('step') };
  }
  /** Satoshi for each 1,000 vbytes to be in one of the next blocks. The highest that two companies reach, so that one alone cannot make it dear. */
  async rate(blocks: number): Promise<bigint> {
    const local = this.network === 'bitcoin-local', old = this.rates.get(blocks);
    if (old && Date.now() - old.at < (local ? 0 : 20_000)) return old.rate;
    // A node that saw too few payments names no price. On a test network that is normal, and there it stands for the lowest one. With real money it has no voice.
    const answers = await this.every(async (n) => {
      const [price, { floor }] = await Promise.all([n.estimate(blocks), n.limits()]), own = price ?? (this.network === 'bitcoin' ? null : 1000n);
      if (own === null) throw new Unsupported(`${n.name} gives no price`);
      return own > floor ? own : floor;
    });
    let rate = reached(voices(answers), this.need);
    if (rate === null) {
      if (!old || old.agreed < Date.now() - PRICE_HOLDS) throw this.tooFew(answers, 'the price');
      this.rates.set(blocks, { ...old, at: Date.now() });
      return old.rate;
    }
    if (rate < 100n) rate = 100n;
    if (rate > this.ceiling) rate = this.ceiling;
    this.rates.set(blocks, { at: Date.now(), agreed: Date.now(), rate });
    return rate;
  }
  /**
   * Everything an address did, from as many companies as must agree, one after the other. One of them alone could leave something out. `listen` begins anew for
   * each of them, and an error in it counts as a fault of that node. At the end of each one it names the companies that said something impossible. They do not
   * count any more, and then others have to do.
   */
  async history(address: string, past: Past, listen: (from: string) => Listener): Promise<void> {
    const done = new Set<string>();
    let last: Error | undefined;
    for (const m of this.ordered(this.all.filter((x) => x.node.lists))) {
      if (done.has(m.company)) continue;
      try {
        const wrong = await m.ask(async (n) => { const l = listen(m.company); for await (const t of n.history(address, past)) l.hear(t); return l.end(); });
        done.add(m.company);
        for (const company of wrong) { done.delete(company); for (const x of this.all) if (x.company === company) x.blame(); }
        if (wrong.length) last ??= new NodeError('A Bitcoin node named a payment from this wallet that the wallet never signed');
      } catch (e) { if (!(e instanceof NodeError) && !(e instanceof WrongNetwork)) throw e; last ??= e; }
      if (done.size >= this.needLists) return;
    }
    throw last ?? new NodeError('No Bitcoin node knows the history of an address');
  }
  /**
   * Fine when a node takes it. A refusal for the fee or for missing coins counts when enough companies say so and fewer took it. Any other refusal counts
   * only when nobody took it and nobody was silent, because then it can be nowhere.
   */
  async push(raw: Uint8Array): Promise<void> {
    // One that took it is enough to go on. The others get it at the same time.
    const answers = await this.every<'took' | Refused>((n) => n.push(raw).then(() => 'took' as const, (e) => { if (e instanceof Refused) return e; throw e; }), this.need, this.all, (list) => list.some((v) => v.value === 'took')), said = voices(answers);
    const took = companies(said.filter((v) => v.value === 'took')), refused = said.filter((v): v is Voice<Refused> => v.value !== 'took');
    for (const why of ['fee', 'missing'] as const) {
      const own = refused.filter((r) => r.value.why === why);
      if (companies(own) >= this.need && companies(own) > took) throw own[0]!.value;
    }
    if (took) return;
    const silent = answers.find((a) => a.error && !(a.error instanceof Unsupported))?.error;
    if (silent) throw silent instanceof NodeError ? silent : new NodeError(silent.message);
    throw companies(refused) >= this.need ? (refused.find((r) => r.value.why === 'other') ?? refused[0]!).value : new NodeError('The Bitcoin nodes do not agree about a transaction');
  }
}
/** Some at a time. The first error ends it. */
export async function several<T>(list: readonly T[], atOnce: number, work: (x: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(atOnce, list.length) }, async () => { while (next < list.length) await work(list[next++]!); }));
}
