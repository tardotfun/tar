// A local chain for tests, and one whole save through a connector.
import { mkdtempSync, rmSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Amount, Connector, Landed, RecordBytes, Wallet } from '../src/connector';
import * as f from '../src/format';

export const PORT = 18545;
export interface Chain { url: string; rpc<T = any>(method: string, params?: unknown[]): Promise<T>; stop(): Promise<void> }
export const ask = async (url: string, method: string, params: unknown[] = []): Promise<any> => {
  const answer = await (await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json() as any;
  if (answer.error) throw new Error(answer.error.message);
  return answer.result;
};
export async function startChain({ port = PORT, blockTime = 0.25, id = 31337, more = [] as string[] } = {}): Promise<Chain> {
  const url = `http://127.0.0.1:${port}`;
  const program = Bun.spawn([`${process.env.HOME}/.foundry/bin/anvil`, '--port', String(port), '--chain-id', String(id), '--slots-in-an-epoch', '1', '--gas-limit', '200000000', '--quiet',
    ...(blockTime ? ['--block-time', String(blockTime)] : ['--no-mining']), ...more], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });
  for (let n = 0; ; n++) {
    try { await ask(url, 'eth_chainId'); break; } catch (e) { if (n > 100 || program.exitCode !== null) { program.kill(); throw e; } await Bun.sleep(50); }
  }
  return { url, rpc: (method, params) => ask(url, method, params), stop: async () => { program.kill(); await program.exited; } };
}
export const hex = (n: bigint | number): string => `0x${n.toString(16)}`;
export const give = (chain: Chain, address: string, amount: bigint): Promise<unknown> => chain.rpc('anvil_setBalance', [address, hex(amount)]);
export const COIN = 10n ** 18n;

export function folder(): { path: string; [Symbol.dispose](): void } {
  const path = mkdtempSync(join(tmpdir(), 'evm-'));
  return { path, [Symbol.dispose]: () => rmSync(path, { recursive: true, force: true }) };
}
/** Data that cannot be packed, always the same for one seed. */
export function noise(bytes: number, seed = 1): Uint8Array {
  const out = new Uint8Array(bytes);
  let x = seed * 2654435761 >>> 0 || 1;
  for (let i = 0; i < bytes; i++) { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; out[i] = x >>> 24; }
  return out;
}
export async function* list(records: Iterable<RecordBytes>): AsyncGenerator<RecordBytes> { yield* records; }

export interface Save { c: Connector; wallets: Wallet[]; data: Uint8Array; dir: string; item: Uint8Array; piece?: number; budget?(spent: Amount): Amount; signal?: AbortSignal; onLanded?(l: Landed): void; log?(text: string): void }
/** Writes one whole copy, and can be called again after any stop with the same folder and item. */
export async function save({ c, wallets, data, dir, item, piece, budget, signal, onLanded, log = () => {} }: Save): Promise<{ id: string; spent: Amount; landed: Landed[]; opening: f.Opening }> {
  await mkdir(dir, { recursive: true });
  const path = join(dir, 'data');
  await writeFile(path, data);
  const p = await f.prepare(path, join(dir, 'packed')), size = piece ?? (await c.rates()).maxContent;
  const opening = f.checkOpening({ writers: wallets.map((w) => w.address), size: p.size, hash: p.hash, orig: p.orig, pack: p.pack, piece: size, type: 'application/octet-stream', name: 'example', payer: wallets[0]!.address });
  const copy = new f.CopyIndex(c.network, item, opening, p.blocks), landed: Landed[] = [];
  let spent = 0n;
  const take = (l: Landed) => { copy.add(l); landed.push(l); spent += l.fee; onLanded?.(l); };
  for (const l of await c.landed(opening.writers, item)) take(l);
  if (landed.length) log(`${landed.length} records were already final`);
  const send = (records: AsyncIterable<RecordBytes>) => c.send(records, { wallets, done: [...landed], onLanded: take, budget: () => (budget ? budget(spent) : 10n ** 30n), signal });
  const source = await f.pathSource(p.path);
  try { await send(f.dataRecords({ item, opening, data: source, blocks: p.blocks, skip: (k, n) => copy.has(k, n) })); } finally { await source.close(); }
  log(`all ${copy.pieces} pieces are final`);
  await send(list(copy.indexRecords()));
  log('the index is final');
  if (!copy.has(f.KIND.closing, 0)) await send(list([copy.closingRecord()]));
  return { id: copy.id(), spent, landed, opening };
}

/** Stands between the connector and the chain, and can lose, delay or change what passes. Null lets a request through. */
export type Rule = (method: string, params: any[], pass: () => Promise<any>) => Promise<{ result?: unknown; error?: { code: number; message: string }; status?: number } | 'silence' | null>;
export function between(url: string, rule: Rule = async () => null): { url: string; rule: Rule; asked: Record<string, number>; stop(): void } {
  const me = { url: '', rule, asked: {} as Record<string, number>, stop: () => { server.stop(true); } };
  const server = Bun.serve({
    port: 0, hostname: '127.0.0.1', idleTimeout: 60,
    fetch: async (request) => {
      const { id, method, params } = await request.json() as { id: number; method: string; params: any[] };
      me.asked[method] = (me.asked[method] ?? 0) + 1;
      const pass = async () => (await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id, method, params }) })).json() as any;
      const other = await me.rule(method, params, pass);
      if (other === 'silence') await new Promise(() => {});
      if (other === null) return Response.json(await pass());
      const { status = 200, ...answer } = other as Exclude<typeof other, 'silence' | null>;
      return Response.json({ jsonrpc: '2.0', id, ...answer }, { status });
    },
  });
  me.url = `http://127.0.0.1:${server.port}/`;
  return me;
}

/** The addresses for a connector. With MANY set there are three nodes of one chain, the way a main network is used. */
export const nodesOf = (url: string): string[] => (process.env.MANY ? [url, between(url).url, between(url).url] : [url]);

export interface OnChain { hash: string; from: string; nonce: number; block: number; kind: number; order: number; ok: boolean; fee: bigint; value: bigint; to: string | null }
/** Everything on the chain, read block by block, with nothing of ours in between. */
export async function everything(chain: Chain): Promise<OnChain[]> {
  const out: OnChain[] = [], top = Number(await chain.rpc('eth_blockNumber'));
  for (let n = 0; n <= top; n++) for (const t of (await chain.rpc('eth_getBlockByNumber', [hex(n), true])).transactions) {
    const r = await chain.rpc('eth_getTransactionReceipt', [t.hash]), record = f.decodeRecord(Buffer.from(t.input.slice(2), 'hex'));
    out.push({ hash: t.hash, from: t.from.toLowerCase(), nonce: Number(t.nonce), block: n, kind: record?.kind ?? 0, order: record?.order ?? 0, ok: Number(r.status) === 1, fee: BigInt(r.gasUsed) * BigInt(r.effectiveGasPrice), value: BigInt(t.value), to: t.to });
  }
  return out;
}
/** How often each record was paid for. All of them must be 1. */
export function counted(rows: OnChain[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const r of rows) if (r.kind) out.set(`${r.kind}:${r.order}`, (out.get(`${r.kind}:${r.order}`) ?? 0) + 1);
  return out;
}
