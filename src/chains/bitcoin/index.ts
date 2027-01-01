import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { NeedsMoney, OverLimit, type Amount, type Call, type Connector, type Landed, type Rates, type RecordBytes, type SendOptions, type Wallet } from '../../connector';
import { decodeRecord, HEADER } from '../../format/record';
import { holdLists } from '../lock';
import { Book } from './book';
import { MAX_RECORD, readEntry, revealWeight } from './entry';
import { Full, NodeError, Nodes, type Held, type NodeSetting } from './nodes';
import { Over, Purse, QUARTER, Short, smallest, type Job, type Payment, type Policy } from './purse';
import { LEAST } from './recover';
import { addressOf, COIN_WEIGHT, DUST, feeFor, hex, keysFrom, outputBytes, scriptOf, taprootScript, type BitcoinNetwork } from './tx';

export type { BitcoinNetwork, NodeSetting };
/** Content of one record, without its header. */
export const MAX_CONTENT = MAX_RECORD - HEADER;

export interface BitcoinSettings {
  network: BitcoinNetwork;
  /**
   * Transactions go to all. Nothing counts before two companies say the same, so with only two everything waits as soon as one is down or wrong. The main
   * network needs at least two, better three, that know the coins of an address: Esplora, or an own Core node with `wallets`. A plain Core link has a voice
   * about everything else. No address ever appears in an error.
   */
  nodes: NodeSetting[];
  /** Folder for the log of each wallet, without keys. Needed on the main network. Leave it out of backups: an old copy is brought up to date from the chain, a lost one is made again. */
  logs?: string;
  /** A key that nobody else has, for a folder that others can write in. Every line then carries a seal, and a log that somebody else changed is not used. */
  seal?: Uint8Array;
  /** The caller keeps every other program away from this folder. Without it this is done with a lock in the folder, which some network drives do not know. */
  alone?: boolean;
  /**
   * For a caller with one limit for everything: what may still be spent. Asked before a payment is signed, before its fee is raised, and before a preparing
   * transaction gets a higher fee on the way home. Records have the budget of `send`. Without this a fee can go up to `maxRate`.
   */
  left?(): Amount;
  /** Highest price, in satoshi for each 1,000 vbytes. Above it nothing is offered, whatever the nodes say. */
  maxRate?: bigint;
  /** The price aims for one of the next blocks, this many. */
  targetBlocks?: number;
  /** Blocks until something counts as final. Never less than six, except on a local chain. */
  finalBlocks?: number;
  pollMs?: number;
}

const BLOCK_SECONDS = 600;
/** Failed rounds in a row before a send gives up. Everything can be continued later. */
const PATIENCE = 60;
/** Bytes that a transaction always has, one coin going in and its change included. */
const FRAME = 111;

export function createBitcoin(settings: BitcoinSettings): BitcoinConnector { return new BitcoinConnector(settings); }

export class BitcoinConnector implements Connector {
  readonly network: BitcoinNetwork;
  readonly testnet: boolean;
  private nodes: Nodes;
  private policy: Policy;
  private pollMs: number;
  private purses = new Map<string, Purse>();
  private unlock?: () => void;
  private closed = new AbortController();

  constructor(private settings: BitcoinSettings) {
    this.network = settings.network;
    this.testnet = settings.network !== 'bitcoin';
    const local = settings.network === 'bitcoin-local';
    if (!settings.logs && !this.testnet) throw new Error('The main network needs a folder for its logs');
    const maxRate = settings.maxRate ?? 300_000n;
    this.nodes = new Nodes(this.network, settings.nodes, maxRate);
    this.policy = { network: this.network, finalBlocks: local ? settings.finalBlocks ?? 1 : Math.max(6, settings.finalBlocks ?? 6), targetBlocks: settings.targetBlocks ?? 2, maxRate, recheckMs: local ? 1_000 : 120_000, left: settings.left };
    this.pollMs = settings.pollMs ?? (local ? 100 : 90_000);
  }

  async rates(): Promise<Rates> {
    const rate = await this.nodes.rate(this.policy.targetBlocks), fee = (vbytes: number) => feeFor(vbytes * 4, rate);
    const coin = feeFor(COIN_WEIGHT, rate), least = coin < DUST ? coin : DUST;
    return {
      network: this.network, readAt: Date.now(), maxContent: MAX_CONTENT,
      // The entry itself, its place in the preparing transaction with a share of the rest of it, and taking back the small amount inside.
      recordCost: (bytes) => {
        if (!Number.isInteger(bytes) || bytes < 0 || bytes > MAX_CONTENT) throw new Error(`One Bitcoin record holds at most ${MAX_CONTENT} bytes`);
        return feeFor(revealWeight(bytes + HEADER), rate) + fee(outputBytes(taprootScript(new Uint8Array(32))) + FRAME / 2) + least;
      },
      // Three rounds of preparing (data, index, closing), and the refund. The small amounts of one round wait inside the entries meanwhile.
      fixedCost: 4n * fee(FRAME) + 4n * DUST,
      returned: 4n * DUST,
      piecesPerSecond: this.network === 'bitcoin-local' ? 5 : Math.floor(QUARTER / revealWeight(MAX_RECORD)) / BLOCK_SECONDS,
      // Preparing takes one block more than writing.
      finalSeconds: this.network === 'bitcoin-local' ? 2 : (this.policy.finalBlocks + 1) * BLOCK_SECONDS,
    };
  }

  async newWallet(): Promise<Wallet> { return this.fromSecret(new Uint8Array(randomBytes(32))); }
  async fromSecret(secret: Uint8Array): Promise<Wallet> { return { address: keysFrom(this.network, secret).address, secret }; }
  validAddress(address: string): boolean { return scriptOf(this.network, address) !== null; }

  async balance(address: string): Promise<{ final: Amount; pending: Amount }> {
    if (!this.validAddress(address)) throw new Error('This is not a Bitcoin address of this network');
    let final = 0n, pending = 0n, all: Held[];
    // Small coins count only when they are its own, and after a restart the log knows that.
    const p = this.purses.get(address) ?? (Book.exists(address, this.settings.logs, this.network) ? this.purse(address) : undefined);
    try { all = await this.nodes.coins(address, (c) => c.value < LEAST && !p?.book.knows(c.tx)); }
    catch (e) {
      if (!(e instanceof Full)) throw e;
      // Too many coins for a list. Its log and its history say what to ask for.
      const own = this.purse(address);
      all = await own.turn(async () => { await own.begin(); return own.holdings(); });
    }
    for (const c of all) if (c.depth >= this.policy.finalBlocks) final += c.value; else pending += c.value;
    return { final, pending };
  }

  async inWork(address: string): Promise<{ ready: Amount; change: Amount }> {
    if (!this.validAddress(address)) throw new Error('This is not a Bitcoin address of this network');
    const own = this.purse(address);
    return { ready: await own.turn(() => own.ready()), change: 0n };
  }

  private purse(address: string, secret?: Uint8Array): Purse {
    this.closed.signal.throwIfAborted();
    let p = this.purses.get(address);
    if (!p) {
      if (this.settings.logs && !this.settings.alone) this.unlock ??= holdLists(join(this.settings.logs, `${this.network}.running`));
      p = new Purse(new Book(address, this.settings.logs, this.network, this.settings.seal), this.nodes, this.policy);
      this.purses.set(address, p);
    }
    if (secret) p.key ??= keysFrom(this.network, secret);
    return p;
  }
  private rest(signal?: AbortSignal): Promise<void> {
    const signals = AbortSignal.any([this.closed.signal, ...(signal ? [signal] : [])]);
    return new Promise((done, fail) => {
      const end = () => { clearTimeout(timer); fail(signals.reason); };
      const timer = setTimeout(() => { signals.removeEventListener('abort', end); done(); }, this.pollMs);
      if (signals.aborted) end(); else signals.addEventListener('abort', end, { once: true });
    });
  }

  /**
   * Waits until the payment is final. Called again with the same receiver and amount after a crash, it continues the payment that was on its way.
   * With a call its bytes are written beside the payment, and the amount never changes, also when the fee goes up. That one is paid only once.
   */
  async transfer(from: Wallet, to: string, amount: Amount | 'all', call?: Call): Promise<{ tx: string; sent: Amount; fee: Amount }> {
    const script = scriptOf(this.network, to), { address } = keysFrom(this.network, from.secret);
    if (!script) throw new Error('This is not a Bitcoin address of this network');
    if (to === address) throw new Error('A wallet cannot pay itself');
    if (amount !== 'all' && amount < smallest(script)) throw new Error(`Bitcoin does not pass on less than ${smallest(script)} satoshi to this address`);
    if (call && amount === 'all') throw new Error('A payment with data needs an exact amount');
    if (call && !/^0x([0-9a-f]{2}){1,80}$/i.test(call.data)) throw new Error('What is written beside a Bitcoin payment has 1 to 80 bytes');
    const done = await this.pay(this.purse(address, from.secret), { to, amount: String(amount), ...(call && { data: call.data.slice(2).toLowerCase() }) });
    if (!done) throw new Error('There is nothing to send');
    return done;
  }
  /** What a payment with data can cost now. Only the coins at `from` matter here, and a few bytes of data. */
  async callCost(_gas: number, from?: string): Promise<Amount> {
    if (from === undefined) return feeFor(COIN_WEIGHT + 4 * 210, 2n * await this.nodes.rate(this.policy.targetBlocks)) + DUST;
    if (!this.validAddress(from)) throw new Error('This is not a Bitcoin address of this network');
    const own = this.purse(from);
    return own.turn(() => own.callCost(80));
  }
  async gather(from: Wallet): Promise<{ fee: Amount } | null> {
    const { address } = keysFrom(this.network, from.secret), done = await this.pay(this.purse(address, from.secret), { to: address, amount: 'all' });
    return done && { fee: done.fee };
  }
  private async pay(purse: Purse, payment: Payment): Promise<{ tx: string; sent: Amount; fee: Amount } | null> {
    try {
      for (let failed = 0; ;) {
        try {
          const done = await purse.turn(() => purse.pay(payment));
          if (done) return done === 'nothing' ? null : done;
          failed = 0;
        } catch (e) {
          if (e instanceof Short) throw e instanceof Over ? new OverLimit(e.needed) : new NeedsMoney(e.needed);
          if (!(e instanceof NodeError) || ++failed >= PATIENCE) throw e;
        }
        await this.rest();
      }
    } finally { purse.release(payment); }
  }

  /** Everything is written by the first wallet. Bitcoin gains nothing from more of them: what limits it is the space in a block. */
  async send(records: AsyncIterable<RecordBytes> | Iterable<RecordBytes>, options: SendOptions): Promise<void> {
    const main = options.wallets[0];
    if (!main) throw new Error('Sending needs a wallet');
    options.signal?.throwIfAborted();
    const purse = this.purse(keysFrom(this.network, main.secret).address, main.secret), seen = new Set((options.done ?? []).map((d) => `${d.kind}:${d.order}`));
    const source = Symbol.asyncIterator in records ? records[Symbol.asyncIterator]() : records[Symbol.iterator](), jobs = new Set<Job>();
    let coming: Promise<IteratorResult<RecordBytes> | { failed: unknown }> | undefined, ended = false, short = false, failed = 0;

    /** Takes records while there is room, so that a very large item never sits in memory. */
    const take = async () => {
      while (!ended && !short) {
        let weight = 0;
        for (const j of jobs) if (!purse.mined(j)) weight += revealWeight(j.data);
        if (weight >= 2 * QUARTER || jobs.size >= 200) return;
        coming ??= Promise.resolve(source.next()).catch((e: unknown) => ({ failed: e }));
        const got = await Promise.race([coming, this.rest(options.signal)]);
        if (!got) { if (jobs.size) return; continue; }
        coming = undefined;
        if ('failed' in got) throw got.failed;
        if (got.done) { ended = true; return; }
        const { kind, order, bytes } = got.value, head = decodeRecord(bytes), key = `${kind}:${order}`;
        if (!head || head.kind !== kind || head.order !== order) throw new Error('This record does not match its own header');
        if (bytes.length > MAX_RECORD) throw new Error(`One Bitcoin record holds at most ${MAX_CONTENT} bytes`);
        if (seen.has(key)) continue;
        seen.add(key);
        jobs.add(purse.job(head.item, kind, order, bytes));
      }
    };

    purse.writing++;
    try {
      for (;;) {
        await take();
        if (ended && !jobs.size) return;
        try {
          const pass = await purse.turn(() => purse.write([...jobs], options.budget));
          for (const { job, landed } of pass.landed) { await options.onLanded(landed); jobs.delete(job); }
          failed = 0;
          short = pass.needs !== undefined;
          if (short && !pass.moving && !pass.landed.length) throw new NeedsMoney(pass.needs!);
          if (pass.landed.length) continue;
        } catch (e) { if (!(e instanceof NodeError) || ++failed >= PATIENCE) throw e; }
        await this.rest(options.signal);
      }
    } finally {
      purse.writing--;
      if (!ended) void Promise.resolve(source.return?.()).catch(() => {});
    }
  }

  /** Only what is final. Records that are still on their way are picked up by `send`, which finds them by wallet and contents. */
  async landed(writers: string[], item: Uint8Array): Promise<Landed[]> {
    const out = new Map<string, Landed>(), wanted = hex.encode(item);
    for (const writer of new Set(writers)) {
      if (!this.validAddress(writer)) throw new Error('This is not a Bitcoin address of this network');
      const purse = this.purse(writer);
      await purse.turn(() => purse.look());
      for (const g of purse.book.groups.values()) for (const { note, landed } of g.slots) {
        if (!landed || note.item !== wanted) continue;
        const key = `${note.kind}:${note.order}`, had = out.get(key);
        if (!had || landed.block < had.block || (landed.block === had.block && landed.tx < had.tx)) out.set(key, { kind: note.kind!, order: note.order!, ...landed });
      }
    }
    return [...out.values()].sort((a, b) => a.block - b.block || a.kind - b.kind || a.order - b.order);
  }

  async read(tx: string, _block?: number): Promise<{ bytes: Uint8Array; signer: string; block: number; tx: string } | null> {
    if (!/^[0-9a-f]{64}$/.test(tx)) return null;
    // The signature in it proves the bytes and the signer. The block is what the companies agree on.
    const found = await this.nodes.read(tx, readEntry);
    return found && { bytes: found.value.data, signer: addressOf(this.network, found.value.key), block: found.height, tx };
  }

  async height(): Promise<number> { return (await this.nodes.tip()).height; }
  costs(wallets: string[], item: Uint8Array): { all: Amount; other: Amount } {
    const sums = wallets.map((address) => this.purse(address).costs(hex.encode(item)));
    return { all: sums.reduce((n, s) => n + s.all, 0n), other: sums.reduce((n, s) => n + s.other, 0n) };
  }

  async close(): Promise<void> {
    this.closed.abort(new Error('The Bitcoin connector is closed'));
    await Promise.all([...this.purses.values()].map((p) => p.turn(async () => p.book.close())));
    this.unlock?.();
  }
}
