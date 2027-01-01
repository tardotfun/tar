// A small node for tests. It holds real signed transactions and answers the public questions a reader asks.
import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { keccak256, parseTransaction, toHex as hex, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import type { Connector, Landed, NetworkId, RecordBytes } from '../src/connector';
import * as f from '../src/format';

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
export const base58 = (b: Uint8Array): string => {
  let n = BigInt('0x' + Buffer.from(b).toString('hex')), out = '';
  for (; n; n /= 58n) out = ALPHABET[Number(n % 58n)] + out;
  for (const x of b) { if (x) break; out = '1' + out; }
  return out;
};
export interface Signer { address: string; land(record: Uint8Array): Promise<{ tx: string; raw: Uint8Array }> }
export interface Entry {
  tx: string; raw: Uint8Array; block: number; err: boolean; signer: string; mentions: string[]; record: Uint8Array;
  /** The connectors let this one through to nobody. The node still gives it out, and does not say that it failed. */
  unproven?: boolean;
}

export abstract class MockNode {
  entries: Entry[] = [];
  block = 5000;
  /** The newest final block. Without it every block is final. */
  final?: number;
  questions: Record<string, number> = {};
  private server?: ReturnType<typeof Bun.serve>;
  abstract readonly network: NetworkId;
  abstract signer(): Signer;
  abstract answer(method: string, params: any[]): unknown;
  /** What it says to a GET. */
  page(_path: string): string | Uint8Array | null { return null; }
  async land(signer: Signer, record: Uint8Array, { err = false, block = this.block++, mentions = [] as string[] } = {}): Promise<Landed> {
    const { tx, raw } = await signer.land(record);
    this.entries.push({ tx, raw, block, err, signer: signer.address, mentions: [signer.address, ...mentions], record: this.seen(record) });
    const r = f.decodeRecord(record);
    return { kind: r?.kind ?? 0, order: r?.order ?? 0, tx, block, fee: 1n };
  }
  /** What an honest connector finds in the transaction. */
  protected seen(record: Uint8Array): Uint8Array { return record; }
  start(): string {
    this.server = Bun.serve({
      port: 0,
      fetch: async (request) => {
        if (request.method !== 'POST') { const page = this.page(new URL(request.url).pathname); return page === null ? new Response('Not found', { status: 404 }) : new Response(page as BodyInit); }
        const { id, method, params } = (await request.json()) as { id: number; method: string; params: any[] };
        this.questions[method] = (this.questions[method] ?? 0) + 1;
        try { return Response.json({ jsonrpc: '2.0', id, result: this.answer(method, params) ?? null }); }
        catch (e) { return Response.json({ jsonrpc: '2.0', id, error: e }); }
      },
    });
    return `http://127.0.0.1:${this.server.port}/`;
  }
  stop(): void { this.server?.stop(true); }
  /** What the library is told: the newest final block, and on Bitcoin the newest one of all. */
  protected top(): number { return this.final ?? Number.MAX_SAFE_INTEGER; }
  /** The same data seen through the shape of a connector. */
  connector(): Connector {
    const rows = this.entries, row = (e: Entry) => ({ bytes: e.record, signer: e.signer, block: e.block, tx: e.tx });
    return {
      network: this.network, testnet: true,
      read: async (tx: string) => { const e = this.entries.find((x) => x.tx === tx && !x.err && !x.unproven); return e ? row(e) : null; },
      height: async () => this.top(),
      history: async function* (this: void, writer: string, from: number, to: number) { yield* rows.filter((e) => !e.err && !e.unproven && e.mentions.includes(writer) && e.block >= from && e.block <= to).map(row); },
    } as unknown as Connector;
  }
}

const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const BUDGET = Buffer.from('0306466fe5211732ffecadba72c39be7bc8ce5bbc5f7126b2c439b3a40000000', 'hex');
export class SolanaMock extends MockNode {
  readonly network = 'solana-local' as const;
  private lifetime = 1;
  protected readonly keys = new Map<string, KeyObject>();
  /** Data of one more instruction in front of the record. */
  front?: Uint8Array;
  protected override seen(record: Uint8Array): Uint8Array { const b = this.front; return b && b.length > 3 && b[0] === 0x54 && b[1] === 0x41 && b[2] === 0x52 && b[3] === 1 ? b : record; }
  signer(): Signer {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519'), pub = Buffer.from(publicKey.export({ format: 'jwk' }).x!, 'base64url');
    this.keys.set(base58(pub), privateKey);
    return { address: base58(pub), land: async (record) => this.transaction(privateKey, pub, record) };
  }
  private transaction(key: KeyObject, pub: Buffer, record: Uint8Array) {
    const length = Buffer.alloc(2);
    length.writeUInt16LE(record.length);
    const lifetime = Buffer.alloc(32);
    lifetime.writeUInt32LE(this.lifetime++);
    const { front } = this, heads = front ? [Buffer.from([1, 0, front.length, 0])] : [];
    const message = Buffer.concat([Buffer.from([129, 1, 0, 1]), u32(0b1100), lifetime, Buffer.from([1 + heads.length, 2]), pub, BUDGET, u32(1000), u32(32768), ...heads, Buffer.from([1, 0]), length, front ?? new Uint8Array(0), record]);
    const signature = this.sign(key, message), raw = Buffer.concat([message, signature]);
    if (raw.length > 4096) throw new Error('Too large for one transaction');
    return { tx: base58(signature), raw };
  }
  protected sign(key: KeyObject, message: Uint8Array): Buffer { return sign(null, message, key); }
  answer(method: string, p: any[]): unknown {
    const show = (e: Entry) => ({ slot: e.block, version: 1, meta: { err: e.err ? { InstructionError: [0, 'Custom'] } : null }, transaction: [Buffer.from(e.raw).toString('base64'), 'base64'] });
    if (method === 'getGenesisHash') return '11111111111111111111111111111111';
    // A node answers so when a transaction, or one in a whole block, is of a kind the question did not allow.
    const unknown = (e?: Entry) => { if (e && e.raw[0] === 130) throw { code: -32015, message: 'Transaction version (2) is not supported by the requesting client' }; };
    if (method === 'getTransaction') { const e = this.entries.find((x) => x.tx === p[0]); unknown(e); return e && show(e); }
    if (method === 'getBlock') this.entries.filter((e) => e.block === p[0]).forEach(unknown);
    if (method === 'getBlock') return { transactions: this.entries.filter((e) => e.block === p[0]).map(show) };
    if (method === 'getSignaturesForAddress') {
      const rows = this.entries.filter((e) => e.mentions.includes(p[0])).map((e, i) => ({ e, i })).sort((a, b) => b.e.block - a.e.block || b.i - a.i).map((x) => x.e);
      const start = p[1].before ? rows.findIndex((e) => e.tx === p[1].before) + 1 : 0;
      return rows.slice(start, start + p[1].limit).map((e) => ({ signature: e.tx, slot: e.block, err: e.err ? {} : null }));
    }
  }
}

export class EvmMock extends MockNode {
  readonly network: NetworkId = 'evm-local';
  forgetful = false;
  signer(): Signer {
    const account = privateKeyToAccount(generatePrivateKey());
    let nonce = 0;
    return {
      address: account.address,
      land: async (record) => {
        const raw = await account.signTransaction({ type: 'eip1559', chainId: 31337, nonce: nonce++, gas: 6_000_000n, maxFeePerGas: 1_000_000_007n, maxPriorityFeePerGas: 1n, to: account.address, value: 0n, data: hex(record) });
        return { tx: keccak256(raw), raw: Buffer.from(raw.slice(2), 'hex') };
      },
    };
  }
  private show = (e: Entry) => {
    const t = parseTransaction(hex(e.raw)) as any, q = (n: bigint | number | undefined) => '0x' + BigInt(n ?? 0).toString(16);
    if (t.type === 'legacy') return { hash: e.tx, type: '0x0', from: e.signer.toLowerCase(), nonce: q(t.nonce), gas: q(t.gas), gasPrice: q(t.gasPrice), to: t.to, value: q(t.value), input: t.data, v: q(t.v), r: q(BigInt(t.r)), s: q(BigInt(t.s)), blockNumber: q(e.block) };
    if (t.type === 'eip2930') return { hash: e.tx, type: '0x1', from: e.signer.toLowerCase(), chainId: q(t.chainId), nonce: q(t.nonce), gas: q(t.gas), gasPrice: q(t.gasPrice), to: t.to, value: q(t.value), input: t.data, accessList: [], yParity: q(t.yParity), v: q(t.yParity), r: q(BigInt(t.r)), s: q(BigInt(t.s)), blockNumber: q(e.block) };
    return { hash: e.tx, type: '0x2', from: e.signer.toLowerCase(), chainId: q(t.chainId), nonce: q(t.nonce), gas: q(t.gas), maxFeePerGas: q(t.maxFeePerGas), maxPriorityFeePerGas: q(t.maxPriorityFeePerGas), to: t.to, value: q(t.value), input: t.data, accessList: t.accessList ?? [], yParity: q(t.yParity), v: q(t.yParity), r: q(BigInt(t.r)), s: q(BigInt(t.s)), blockNumber: q(e.block) };
  };
  answer(method: string, p: any[]): unknown {
    if (method === 'eth_chainId') return '0x7a69';
    if (method === 'eth_getTransactionByHash') { const e = this.forgetful ? undefined : this.entries.find((x) => x.tx === p[0]); return e && this.show(e); }
    if (method === 'eth_getBlockByNumber' && p[0] === 'finalized') return { number: hex(this.top()), transactions: [] };
    if (method === 'eth_getBlockByNumber') return { transactions: this.entries.filter((e) => e.block === Number(p[0])).map(this.show) };
  }
}

export interface SaveOptions {
  piece: number; opening?: Partial<f.Opening>; locked?: boolean; item?: Uint8Array; level?: number;
  /** Several wallets writing pieces, on EVM chains. */
  writers?: Signer[];
  /** Runs after the pieces and before the index. */
  between?(at: { node: MockNode; item: Uint8Array; opening: f.Opening; writers: Signer[] }): Promise<void>;
  change?(record: RecordBytes): RecordBytes;
  perBlock?: number;
}
export interface Saved { id: string; item: Uint8Array; opening: f.Opening; closing: f.Closing; copy: f.CopyIndex; writers: Signer[]; prepared: f.Prepared }
export async function saveOn(node: MockNode, original: Uint8Array | string, o: SaveOptions): Promise<Saved> {
  const dir = await mkdtemp(join(tmpdir(), 'format-save-'));
  try {
    let path = join(dir, 'data');
    if (typeof original === 'string') path = original; else await writeFile(path, original);
    const p = await f.prepare(path, join(dir, 'packed'), { locked: o.locked, level: o.level }), writers = o.writers ?? [node.signer()];
    const opening = f.checkOpening({
      writers: writers.map((w) => w.address), size: p.size, hash: p.hash, ...(o.locked ? {} : { orig: p.orig }), pack: p.pack, piece: o.piece,
      type: 'application/octet-stream', name: 'example', payer: writers[0]!.address, ...o.opening,
    });
    const item = o.item ?? f.newItemNumber(), copy = new f.CopyIndex(node.network, item, opening, p.blocks), data = await f.pathSource(p.path);
    let n = 0;
    const send = async (records: AsyncIterable<RecordBytes> | Iterable<RecordBytes>) => {
      for await (const given of records) {
        const record = o.change?.(given) ?? given, who = given.kind === f.KIND.piece ? writers[given.order % writers.length]! : writers[0]!;
        const block = o.perBlock ? node.block + (n++ % o.perBlock === o.perBlock - 1 ? 1 : 0) : undefined;
        if (block !== undefined && block > node.block) node.block = block;
        copy.add({ ...(await node.land(who, record.bytes, block === undefined ? {} : { block })), kind: given.kind, order: given.order });
      }
    };
    try { await send(f.dataRecords({ item, opening, data, blocks: p.blocks })); } finally { await data.close(); }
    await o.between?.({ node, item, opening, writers });
    if (o.perBlock) node.block++;
    await send(copy.indexRecords());
    const closing = copy.closing();
    if (o.perBlock) node.block++;
    await send([copy.closingRecord()]);
    node.block++;
    return { id: copy.id(), item, opening, closing, copy, writers, prepared: p };
  } finally { await rm(dir, { recursive: true, force: true }); }
}

export const READER = new URL('../src/format/reader/tar-read.mjs', import.meta.url).pathname;
/** Runs the stand-alone reader as its own program, the way a stranger would. */
export async function runReader(id: string, node: string, out: string, { key, runtime = process.execPath, more = [] as string[] } : { key?: Uint8Array; runtime?: string; more?: string[] } = {}) {
  const run = Bun.spawn([runtime, READER, id, '--node', node, '--out', out, ...more], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: { PATH: process.env.PATH, ...(key ? { TAR_KEY: f.toHex(key) } : {}) } });
  const [stdout, stderr] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text()]);
  return { code: await run.exited, stdout, stderr };
}
export const sha = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');

let outs = 0;
/** The library and the stand-alone reader read the same item from the same node, and must give the same answer. */
export async function bothReaders(dir: string, node: MockNode, id: string, key?: Uint8Array) {
  const address = node.start(), out = join(dir, `both-${outs++}`), stored = join(dir, `both-${outs++}`);
  try {
    const reader = await runReader(id, address, out, { key, more: ['--solana', address] });
    let library: string | null = null, mine = 'valid';
    try {
      const { opening } = await f.rebuild(node.connector(), id, stored);
      if (opening.pack === 'zstd') await f.unpackTo(stored, stored + '.open', opening.orig!, opening.hash);
    } catch (e) { library = (e as Error).message; mine = e instanceof f.NotFound ? 'not found' : e instanceof f.FormatError ? 'not valid' : `error: ${library}`; }
    const data = reader.code === 0 ? new Uint8Array(await readFile(out)) : null, why = reader.stderr.trim().split('\n').at(-1) ?? '';
    // Code 1 from the reader is about the key or the disk. The item itself is valid then.
    const answer = ['valid', /The item is VALID/.test(why) ? 'valid' : `error: ${why}`, 'not valid', 'not found'][reader.code] ?? `code ${reader.code}`;
    const leftovers = (await readdir(dir)).filter((x) => x.endsWith('.part') || x.endsWith('.stored'));
    if (leftovers.length) throw new Error(`Left behind: ${leftovers}`);
    if (answer !== mine) throw new Error(`The readers disagree. Library: ${mine}, ${library}. Reader: ${answer}, ${why}`);
    return { data, why, stdout: reader.stdout, library, answer };
  } finally { node.stop(); }
}
