import { company, enough, grouped, LATE_MS, reached, readUpTo, within, type Voice } from './votes';

export type Hex = `0x${string}`;
export const hex = (n: bigint | number): Hex => `0x${n.toString(16)}`;
export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** The node answered and said no. */
export class Refused extends Error { constructor(message: string, readonly code?: number) { super(message); } }
/** No usable answer. Says nothing about what the chain knows. */
export class Unreachable extends Error {}
/** Not enough companies answered. `refused` when one of them said no, as nodes without old states do. */
export class TooFew extends Unreachable { constructor(message: string, readonly refused: boolean) { super(message); } }
/** The nodes contradict each other. Nothing is done then, and nothing is reported. */
export class Disagree extends Unreachable {}
export class WrongChain extends Error {}
/** It asked to slow down. The same question is asked again after that. */
class Busy extends Unreachable {}

/** A number that a node names. Nothing real comes close to these limits. */
export function num(x: unknown): number {
  if (typeof x !== 'string' || !/^0x[0-9a-f]{1,13}$/i.test(x)) throw new Unreachable('A node gave a number that makes no sense');
  return Number(x);
}
export function big(x: unknown): bigint {
  if (typeof x !== 'string' || !/^0x[0-9a-f]{1,64}$/i.test(x)) throw new Unreachable('A node gave a number that makes no sense');
  return BigInt(x);
}
export function hash(x: unknown): Hex {
  if (typeof x !== 'string' || !/^0x[0-9a-f]{64}$/i.test(x)) throw new Unreachable('A node gave a hash that makes no sense');
  return x.toLowerCase() as Hex;
}
export interface Head { number: number; hash: Hex; time: number }
export const head = (b: any): Head => ({ number: num(b?.number), hash: hash(b?.hash), time: num(b?.timestamp) });

const BUSY = /rate limit|too many request|request limit|limit exceeded|try again|timeout|timed out|temporar|overloaded|internal error|header not found|capacity|quota/i;
const AT_ONCE = 24;
/** Largest answers, in bytes of text. A full block of the largest network here stays below the first one. */
const FULL_BLOCK = 48 << 20, BLOCK = 4 << 20, TRANSACTION = 2 << 20, OTHER = 1 << 20;
const limitOf = (method: string, params: unknown[]): number => (method.startsWith('eth_getBlockBy') ? (params[1] ? FULL_BLOCK : BLOCK) : method === 'eth_getTransactionByHash' ? TRANSACTION : OTHER);

export class Node {
  readonly company: string;
  private checked: Promise<void> | null = null;
  /** When it last gave no usable answer, until it answers again. */
  private failedAt = 0;
  private free = AT_ONCE;
  private restUntil = 0;
  private strikes = 0;
  /** Too slow a moment ago. */
  lateUntil = 0;
  /** Outvoted a moment ago. The others need not wait for it to come round. */
  oddUntil = 0;
  private readonly line: (() => void)[] = [];
  private readonly secrets: string[];
  constructor(private readonly url: string, private readonly chainId: number) {
    this.company = company(url);
    // Parts of the address that may be an access token never appear in an error.
    this.secrets = [url, ...url.split(/[/?&=@]/).filter((part) => part.length >= 12 && !part.includes('.'))];
  }
  private clean(text: string): string { return this.secrets.reduce((t, secret) => t.replaceAll(secret, '***'), text).slice(0, 300); }
  private rest(asked: number, header: string | null): void {
    // Many questions can be refused at the same moment. Only one that began after the last rest makes the next one longer.
    if (asked >= this.restUntil) this.strikes = Math.min(this.strikes + 1, 6);
    const wish = Number(header) * 1000;
    this.restUntil = Math.max(this.restUntil, Date.now() + (wish > 0 ? Math.min(wish, 30_000) : 250 * 2 ** this.strikes));
  }

  private async raw(method: string, params: unknown[]): Promise<any> {
    if (Date.now() < this.restUntil) throw new Busy('A node asks to slow down');
    // One that does not answer would otherwise collect more and more open questions.
    if (this.silent && AT_ONCE - this.free >= 3) throw new Unreachable('no answer in time');
    if (this.free > 0) this.free--; else await new Promise<void>((r) => this.line.push(r));
    const asked = Date.now();
    try {
      const res = await fetch(this.url, {
        method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': 'Mozilla/5.0' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(30_000),
      });
      const body = await readUpTo(res, limitOf(method, params));
      if (!body) throw new Unreachable('A node gave an answer that is far too large');
      let answer: any;
      try { answer = JSON.parse(new TextDecoder().decode(body)); } catch { /* said below */ }
      if (res.status === 429 || answer?.error?.code === 429 || answer?.error?.code === -32005) {
        this.rest(asked, res.headers.get('retry-after'));
        throw new Busy(this.clean(String(answer?.error?.message ?? 'A node asks to slow down')));
      }
      if (answer === undefined || answer === null || typeof answer !== 'object') throw new Unreachable(`status ${res.status}`);
      if (answer.error) {
        const message = this.clean(String(answer.error.message ?? 'unknown')), code = Number(answer.error.code);
        // A contract can say anything when it refuses a payment.
        if (code !== 3 && BUSY.test(message)) throw new Unreachable(message);
        // A node that does not take transactions from us has not judged this one.
        if (method === 'eth_sendRawTransaction' && (code === -32601 || (res.status > 400 && res.status < 404))) throw new Unreachable(message);
        throw new Refused(message, code);
      }
      if (answer.result === undefined) throw new Unreachable(`status ${res.status}`);
      this.failedAt = 0;
      this.strikes = 0;
      return answer.result;
    } catch (e) {
      if (e instanceof Refused) { this.failedAt = 0; this.strikes = 0; throw e; }
      if (e instanceof Busy) throw e;
      this.failedAt = Date.now();
      if (e instanceof Unreachable) throw e;
      throw new Unreachable(e instanceof Error && e.name === 'TimeoutError' ? 'no answer in time' : 'no connection');
    } finally {
      const next = this.line.shift();
      if (next) next(); else this.free++;
    }
  }
  private get silent(): boolean { return Date.now() - this.failedAt < 30_000; }
  get sick(): boolean { return this.silent || Date.now() < this.restUntil; }
  get late(): boolean { return Date.now() < this.lateUntil; }
  /** Goes on without this node when it takes too long. For what another node can answer as well. */
  soon<T>(answer: Promise<T>): Promise<T> { return within(answer, 5_000, () => { this.lateUntil = Date.now() + LATE_MS; return new Unreachable('no answer in time'); }); }
  /** Every answer, also a read, must come from the right chain. */
  async call(method: string, params: unknown[], patient = true): Promise<any> {
    this.checked ??= this.raw('eth_chainId', []).then((id) => {
      if (num(id) !== this.chainId) throw new WrongChain(`This node serves chain ${Number(id)}, not ${this.chainId}`);
    });
    try { await this.checked; } catch (e) { this.checked = null; throw e; }
    for (let again = 0; ; again++) {
      // A short rest is waited for, so that a busy node keeps its voice. Nobody waits for this node when the others are enough.
      const left = this.restUntil - Date.now();
      if (patient && left > 0 && left <= 4_000) await sleep(left + Math.random() * 100);
      try { return await this.raw(method, params); } catch (e) { if (!patient || !(e instanceof Busy) || again >= 2) throw e; }
    }
  }
}
export interface Answer<T> { node: Node; value?: T; error?: Error }
type Ask<T> = (node: Node) => Promise<T>;
const said = <T>(a: Answer<T>): a is Answer<T> & { value: T } => !a.error && a.value !== undefined;
export const voices = <T>(answers: Answer<T>[]): Voice<T>[] => answers.filter(said).map((a) => ({ from: a.node.company, value: a.value }));
const ODD_MS = 600_000;

export class Nodes {
  readonly nodes: Node[];
  private readonly senders: Node[];
  /** Companies that must say the same. */
  readonly need: number;
  /** The same for what they say about a transaction they are given. */
  readonly needSent: number;
  /** When enough of them last answered at the same time. */
  heardAt = Date.now();
  constructor(urls: string[], chainId: number, sendUrls: string[] = urls) {
    if (!urls.length || !sendUrls.length) throw new Error('No node address given');
    const known = new Map<string, Node>(), node = (u: string): Node => known.get(u) ?? known.set(u, new Node(u, chainId)).get(u)!;
    this.nodes = [...new Set(urls)].map(node);
    this.senders = [...new Set(sendUrls)].map(node);
    this.need = enough(this.nodes.map((n) => n.company));
    this.needSent = enough(this.senders.map((n) => n.company));
  }
  get companies(): number { return new Set(this.nodes.map((n) => n.company)).size; }
  get takers(): number { return this.senders.length; }
  private count(answers: Answer<unknown>[]): number { return new Set(answers.filter(said).map((a) => a.node.company)).size; }

  /** Healthy ones first, slow ones later. */
  get order(): Node[] { const place = (n: Node): number => (n.sick ? 2 : n.late ? 1 : 0); return [...this.nodes].sort((a, b) => place(a) - place(b)); }
  /** The first node that gives a usable answer. Only for what is checked in another way, or where a false answer costs nothing. */
  async ask<T = any>(method: string, params: unknown[] = [], read: (x: any) => T = (x) => x, rounds = 4): Promise<T> {
    let last: Error = new Unreachable('no answer');
    for (let round = 0; round < rounds; round++) {
      if (round) await sleep(250 * 2 ** round);
      // One node may keep less history than the other, so a refusal counts when all refuse, or when the others still do not answer the second time.
      const refused: Error[] = [], from = new Set<string>();
      for (const node of this.order) {
        // Nobody waits for a slow or a silent one to say no as well.
        if (from.size >= this.need && (node.late || node.sick)) throw refused[0]!;
        try { const answer = node.call(method, params, false); return read(await (round || this.nodes.length < 2 ? answer : node.soon(answer))); } catch (e) { if (e instanceof Refused) { refused.push(e); from.add(node.company); } else last = e as Error; }
      }
      if (refused.length === this.nodes.length || (refused.length && round)) throw refused[0]!;
    }
    throw last;
  }
  /**
   * Every node. Ends when all have answered, or when `early` is content, or a little after enough companies have answered. One that failed or was too slow
   * a moment ago is only waited for when its voice is needed.
   */
  async all<T>(ask: Ask<T>, early?: (answers: Answer<T>[]) => boolean): Promise<Answer<T>[]> {
    const { nodes, need } = this, well = nodes.filter((n) => !n.sick && !n.late), out: Answer<T>[] = nodes.map((node) => ({ node, error: new Unreachable('no answer in time') }));
    const answers = await new Promise<Answer<T>[]>((done) => {
      let left = nodes.length, timer: ReturnType<typeof setTimeout> | undefined;
      const over = new Set<Node>(), end = (): void => { clearTimeout(timer); done([...out]); };
      const slow = (): void => { for (const n of well) if (!over.has(n)) n.lateUntil = Date.now() + LATE_MS; end(); };
      nodes.forEach((node, i) => void ask(node).then((value) => { out[i] = { node, value }; }, (error: Error) => { out[i] = { node, error }; }).then(() => {
        over.add(node);
        const heard = this.count(out) >= need, rest = well.some((n) => !over.has(n));
        if (--left === 0 || early?.(out) || (heard && !rest)) return end();
        if (heard || (!rest && well.length && !nodes.some((n) => n.late && !n.sick && !over.has(n)))) timer ??= setTimeout(slow, heard ? 1_500 : 4_000);
      }));
    });
    const wrong = answers.filter((a) => a.error instanceof WrongChain);
    // One node of another chain only loses its voice.
    if (wrong.length && new Set(answers.filter((a) => !(a.error instanceof WrongChain)).map((a) => a.node.company)).size < need) throw wrong[0]!.error!;
    if (this.count(answers) >= need) this.heardAt = Date.now();
    return answers;
  }
  every<T>(method: string, params: unknown[], read: (x: any) => T, early?: (answers: Answer<T>[]) => boolean): Promise<Answer<T>[]> { return this.all(async (n) => read(await n.call(method, params)), early); }

  /**
   * What enough companies say alike. When somebody says something else, this asks again for a while, because one of them can be a moment behind. After
   * that a larger group wins, and without one nothing is decided.
   */
  async agree<T>(ask: Ask<T>, key: (value: T) => string, what: string, patience = 15_000): Promise<T> {
    const until = Date.now() + patience, { need } = this;
    for (let round = 0; ; round++) {
      const clear = (list: Answer<T>[]): boolean => { const g = grouped(voices(list), key); return g.length === 1 && g[0]!.companies.size >= need && list.every((a) => said(a) || a.node.sick || a.node.late || a.node.oddUntil > Date.now()); };
      const answers = await this.all(ask, clear), groups = grouped(voices(answers), key), [best, next] = groups;
      if (best && best.companies.size >= need) {
        const others = answers.filter((a) => said(a) && key(a.value) !== key(best.value));
        if (!others.length || others.every((a) => a.node.oddUntil > Date.now())) return best.value;
        if (Date.now() >= until && best.companies.size > (next?.companies.size ?? 0)) { for (const a of others) a.node.oddUntil = Date.now() + ODD_MS; return best.value; }
      }
      const refused = answers.filter((a) => a.error instanceof Refused);
      // Too few are left that could still answer.
      if (refused.length && round && new Set(answers.filter((a) => !(a.error instanceof Refused)).map((a) => a.node.company)).size < need) throw refused[0]!.error!;
      if (Date.now() >= until) {
        if (groups.length > 1) throw new Disagree(`The nodes do not agree about ${what}`);
        throw this.tooFew(answers, what);
      }
      await sleep(Math.min(250 * 2 ** round, 2_000));
    }
  }
  tooFew(answers: Answer<unknown>[], what: string): TooFew {
    const why = answers.find((a) => a.error)?.error?.message;
    return new TooFew(this.need > 1 && this.count(answers) ? `Too few nodes answer about ${what}${why ? `: ${why}` : ''}` : why ?? 'no answer', answers.some((a) => a.error instanceof Refused));
  }
  agreed<T>(method: string, params: unknown[], read: (x: any) => T, key: (value: T) => string, what: string, patience?: number): Promise<T> {
    return this.agree(async (n) => read(await n.call(method, params)), key, what, patience);
  }
  /** The highest number that enough companies reach. Asks a few times when too few answer. */
  async least<T extends number | bigint>(ask: Ask<T>, what: string, rounds = 4): Promise<T> {
    for (let round = 0; ; round++) {
      const answers = await this.all(ask), value = reached(voices(answers), this.need);
      if (value !== null) return value;
      const refused = answers.filter((a) => a.error instanceof Refused);
      if (refused.length && round && new Set(answers.filter((a) => !(a.error instanceof Refused)).map((a) => a.node.company)).size < this.need) throw refused[0]!.error!;
      if (round + 1 >= rounds) throw this.tooFew(answers, what);
      await sleep(250 * 2 ** round);
    }
  }

  /** Hands a signed transaction to every node that has not taken it yet. Returns at the first yes, or with every answer when none said yes. `taken` hears of each one. */
  broadcast(raw: Hex, had: ReadonlySet<Node>, taken: (node: Node) => void): Promise<{ accepted: boolean; errors: { from: string; error: Error }[] }> {
    const to = this.senders.filter((n) => !had.has(n));
    return new Promise((done) => {
      const errors: { from: string; error: Error }[] = [];
      if (!to.length) return done({ accepted: true, errors });
      to.forEach((n) => n.call('eth_sendRawTransaction', [raw]).then(
        () => { taken(n); done({ accepted: true, errors }); },
        (e: Error) => {
          if (/already known|already exists|already imported|known transaction|already in/i.test(e.message)) { taken(n); return done({ accepted: true, errors }); }
          if (errors.push({ from: n.company, error: e }) === to.length) done({ accepted: false, errors });
        },
      ));
    });
  }
}
