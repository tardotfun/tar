import { company } from '../evm/votes';

export type SolanaNetwork = 'solana' | 'solana-devnet' | 'solana-testnet' | 'solana-local';

const GENESIS: Record<string, SolanaNetwork> = {
  '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d': 'solana',
  'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG': 'solana-devnet',
  '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY': 'solana-testnet',
};

export const networkOf = (genesis: string): SolanaNetwork => GENESIS[genesis] ?? 'solana-local';

/** Never carries the address of the node, because it can hold an access token. */
export class RpcError extends Error {
  constructor(message: string, readonly code: number, readonly retry: boolean, readonly data?: unknown) { super(message); }
}

export class WrongNetwork extends Error { readonly retry = false; }

export interface Call { method: string; params: unknown[] }
const pause = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
/** Part of the requests of one address that sending may use, first sends and repeats together. */
export const SEND_SHARE = 0.8;
/** Timers always wake a little late. This much of it, in ms, is made up for, so the rate is reached without a burst. */
const CATCH_UP = 100;
/** One page of history is a thousand whole transactions, and a block of the main network is six million bytes. */
const SLOW: Record<string, number> = { getTransactionsForAddress: 20_000, getBlock: 45_000 };
/** A node that has given no answer for this long is out, until it gives one. After the second time it is tried again. */
const OUT_AFTER = 20_000, OUT_FOR = 120_000;
/** No key, not paid, not allowed, not there. Waiting changes nothing about that. */
const CLOSED = new Set([401, 402, 403, 404]);

/** Longest answers, in bytes. A node that sends without end must not use up the memory. Only whole blocks and whole pages of history are large. */
const LONG = 16_000_000, LONGEST: Record<string, number> = { getBlock: 40_000_000, getTransactionsForAddress: 64_000_000 };

/** Codes that say something about this node or this moment, not about the request. */
const PASSING = new Set([429, -32603, -32005, -32004, -32014, -32016, -32019]);
/** Some providers say this with status 200 and with a number that means something else on Solana itself. */
const LIMIT = /limit (reached|exceeded)|rate.?limit|too many requests/i;

export class Rpc {
  private checked?: Promise<void>;
  private quietUntil = 0;
  private strikes = 0;
  private nextAt = 0;
  private sendAt = 0;
  /** Since when it has given no answer, and when it was last asked in vain. */
  private sickFrom = 0;
  private sickAt = 0;
  private giving = false;
  private questions: (() => void)[] = [];
  private sends: (() => void)[] = [];
  private batches = true;
  private network?: SolanaNetwork;
  private genesis?: string;
  private readonly secret: string[];
  readonly counts = { requests: 0, limited: 0, failed: 0, received: 0 };

  constructor(private url: string, readonly name: string, private options: { timeoutMs?: number; perSecond?: number } = {}) {
    if (!/^https?:\/\//.test(url)) throw new Error(`The address of ${name} is not an http address`);
    const { host, pathname, search } = new URL(url);
    this.secret = [url, host, ...pathname.split('/'), ...search.split(/[?&=]/)].filter(x => x.length > 7);
  }

  /** From now on this node is only used after it has shown that it belongs to this network. A wrong address in the settings must never lead to a payment on another one. */
  only(network: SolanaNetwork, genesis?: string): this { this.network = network; this.genesis = genesis; return this; }
  /** Refuses with WrongNetwork, or with the usual error when it does not answer. */
  check(): Promise<void> {
    this.checked ??= this.call<string>('getGenesisHash', []).then(hash => {
      const found = networkOf(hash);
      if ((this.network && found !== this.network) || (this.genesis && hash !== this.genesis)) throw new WrongNetwork(`${this.name} answers for ${found}, not for ${this.network}`);
    }).catch(e => { if (!(e instanceof WrongNetwork)) this.checked = undefined; throw e; });
    return this.checked;
  }

  get resting(): number { return Math.max(0, this.quietUntil - Date.now()); }
  /** It gives no answers at the moment. It is asked last, and nobody waits for it when others can answer. */
  get out(): boolean { const now = Date.now(); return this.sickFrom > 0 && now - this.sickFrom >= OUT_AFTER && now - this.sickAt < OUT_FOR; }
  private sick(closed = false) { this.sickAt = Date.now(); this.sickFrom = closed ? this.sickAt - OUT_AFTER : this.sickFrom || this.sickAt; }

  private async slot(line = this.questions) {
    if (this.options.perSecond) return new Promise<void>(go => { line.push(go); if (!this.giving) void this.give(this.options.perSecond!); });
    while (this.resting) await pause(this.resting);
  }

  /** One request after the other, spread evenly. When both kinds wait, they take turns. */
  private async give(perSecond: number) {
    this.giving = true;
    for (let asked = false; this.questions.length || this.sends.length;) {
      const now = Date.now(), sending: boolean = this.sends.length > 0 && this.sendAt <= now && (asked || !this.questions.length);
      const wait = Math.max(this.quietUntil, this.nextAt, sending || this.questions.length ? 0 : this.sendAt) - now;
      if (wait > 0) { await pause(Math.min(wait, 25)); continue; }
      this.nextAt = Math.max(this.nextAt, now - CATCH_UP) + 1000 / perSecond;
      if (sending) this.sendAt = Math.max(this.sendAt, now - CATCH_UP) + 1000 / (perSecond * SEND_SHARE);
      asked = !sending;
      (sending ? this.sends : this.questions).shift()!();
    }
    this.giving = false;
  }

  private rest(header: string | null, asked: number) {
    this.counts.limited++;
    // Many requests can be refused at the same moment. Only one that began after the last rest makes the next rest longer.
    if (asked >= this.quietUntil) this.strikes = Math.min(this.strikes + 1, 5);
    const wish = Number(header) * 1000;
    this.quietUntil = Math.max(this.quietUntil, Date.now() + (wish > 0 ? Math.min(wish, 30_000) : 250 * 2 ** this.strikes));
  }

  /**
   * Hands over a signed transaction. False, at once, when all requests that may be used for sending are taken for the next quarter
   * of a second. The others stay free for asking what landed: without those answers everything would be sent again.
   */
  async submit(wire: string): Promise<boolean> {
    if (this.resting || this.out || (this.options.perSecond && this.sends.length > this.options.perSecond * SEND_SHARE / 4)) return false;
    // The repeats are ours, so the node sends it on once.
    await this.call('sendTransaction', [wire, { encoding: 'base64', skipPreflight: true, maxRetries: 0 }], 8000, this.sends);
    return true;
  }

  private async post(body: string, method: string, timeoutMs?: number, line?: (() => void)[]): Promise<any> {
    if (this.network && method !== 'getGenesisHash') await this.check();
    await this.slot(line);
    const began = Date.now();
    this.counts.requests++;
    let response: Response, text: string;
    try {
      response = await fetch(this.url, { method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': 'Mozilla/5.0' }, body, signal: AbortSignal.timeout(timeoutMs ?? this.options.timeoutMs ?? 15_000) });
      text = await textOf(response, LONGEST[method] ?? LONG);
    } catch (e) {
      this.counts.failed++;
      if (e instanceof TooLong) throw new RpcError(`${this.name} gave an answer that is too long`, 0, true);
      this.sick();
      throw new RpcError(`${this.name} did not answer`, 0, true);
    }
    this.counts.received += text.length;
    if (response.status === 429) { this.sick(); this.rest(response.headers.get('retry-after'), began); throw new RpcError(`${this.name} asks to slow down`, 429, true); }
    let json: any;
    try { json = JSON.parse(text); } catch { json = undefined; }
    if (json === undefined || (!response.ok && !json?.error && !Array.isArray(json))) {
      this.counts.failed++;
      this.sick(CLOSED.has(response.status));
      throw new RpcError(`${this.name} answered with status ${response.status}`, response.status, response.status >= 500 || response.status === 408 || json === undefined);
    }
    const all: any[] = Array.isArray(json) ? json : [json], limited = all.filter(x => x?.error && (Number(x.error.code) === 429 || LIMIT.test(String(x.error.message)))).length;
    if (limited) this.rest(null, began); else this.strikes = 0;
    if (CLOSED.has(response.status) || (limited && limited === all.length)) this.sick(CLOSED.has(response.status)); else this.sickFrom = 0;
    return json;
  }

  private error(e: any): RpcError {
    const code = Number(e?.code ?? 0);
    let message = String(e?.message ?? 'unknown error');
    const limited = LIMIT.test(message);
    for (const x of this.secret) message = message.replaceAll(x, '(hidden)');
    return new RpcError(`${this.name}: ${message.slice(0, 300)}`, limited ? 429 : code, limited || PASSING.has(code), e?.data);
  }

  async call<T = any>(method: string, params: unknown[], timeoutMs?: number, line?: (() => void)[]): Promise<T> {
    const json = await this.post(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), method, timeoutMs ?? SLOW[method], line);
    if (json.error) throw this.error(json.error);
    if (!('result' in json)) throw new RpcError(`${this.name} gave no result`, 0, true);
    return json.result;
  }

  /** One answer or error for each call, in the same order. Falls back to single requests when a node refuses groups. */
  async group<T = any>(calls: Call[]): Promise<(T | RpcError)[]> {
    const single = () => Promise.all(calls.map(c => this.call<T>(c.method, c.params).catch(e => e as RpcError)));
    if (calls.length === 1 || !this.batches) return single();
    let json: any;
    try { json = await this.post(JSON.stringify(calls.map((c, id) => ({ jsonrpc: '2.0', id, method: c.method, params: c.params }))), calls[0]!.method); }
    catch (e) { if (e instanceof RpcError && !e.retry) { this.batches = false; return single(); } throw e; }
    if (!Array.isArray(json)) {
      if (json?.error) { const e = this.error(json.error); if (e.retry) throw e; }
      this.batches = false;
      return single();
    }
    const by = new Map(json.map((x: any) => [Number(x.id), x]));
    return calls.map((_, i) => {
      const x = by.get(i);
      if (!x) return new RpcError(`${this.name} left out an answer`, 0, true);
      return x.error ? this.error(x.error) : x.result;
    });
  }

  async retry<T = any>(method: string, params: unknown[], tries = 6): Promise<T> { return first<T>([this], method, params, tries); }
}

class TooLong extends Error {}
async function textOf(response: Response, most: number): Promise<string> {
  if (!response.body) return '';
  const parts: Uint8Array[] = [];
  let size = 0;
  for (const reader = response.body.getReader(); ;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(parts, size).toString('utf8');
    size += value.length;
    if (size > most) { void reader.cancel().catch(() => {}); throw new TooLong(); }
    parts.push(value);
  }
}

/** The first address of each company. Two addresses of the same one would only repeat the same lie. */
export const oneEach = (urls: readonly string[]): string[] => urls.filter((u, i) => urls.findIndex(x => company(x) === company(u)) === i);

/** How many nodes must say the same before money depends on it. One node alone could lie; a single one in the settings is trusted. */
export const enough = (nodes: readonly unknown[]) => Math.min(2, nodes.length);

const rank = (n: Rpc): number => (n.out ? 2 : n.resting ? 1 : 0);
/** Those that answer come first, then those that asked for a rest, then those that give no answer. */
export const order = (nodes: readonly Rpc[]): Rpc[] => [...nodes].sort((a, b) => rank(a) - rank(b));

/** Asks the first node that works. Being told to slow down is no failure, so it only costs patience, not a try. */
export const first = async <T = any>(nodes: Rpc[], method: string, params: unknown[], rounds?: number, patienceMs?: number): Promise<T> => (await firstFrom<T>(nodes, method, params, rounds, patienceMs)).value;

/** The same, and says which node it was. */
export async function firstFrom<T = any>(nodes: Rpc[], method: string, params: unknown[], rounds = 5, patienceMs = 120_000): Promise<{ value: T; node: Rpc }> {
  const end = Date.now() + patienceMs;
  let last: unknown;
  for (let round = 0; round < rounds;) {
    let hope = false, limited = false, failed = false;
    for (const node of order(nodes)) {
      try { return { value: await node.call<T>(method, params), node }; }
      catch (e) {
        const again = e instanceof RpcError && e.retry, slow = again && (e as RpcError).code === 429;
        if (again || !hope) last = e;
        hope ||= again; limited ||= slow;
        // One that gives no answer anyway does not turn waiting for the others into a failed try.
        failed ||= again && !slow && !node.out;
      }
    }
    if (!hope) throw last;
    // When nobody has given any answer for a while, waiting on leads nowhere.
    const slow = limited && !failed && rounds > 1 && Date.now() < end && !nodes.every(n => n.out);
    if (!slow && ++round >= rounds) break;
    await pause(slow ? 100 + Math.random() * 400 : Math.min(250 * 2 ** round, 4000));
  }
  throw last;
}

export const coins = (x: unknown): bigint => {
  if (typeof x !== 'number' || !Number.isSafeInteger(x) || x < 0) throw new Error('The node gave an amount that cannot be read exactly');
  return BigInt(x);
};
