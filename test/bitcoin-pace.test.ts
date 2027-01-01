// Public Bitcoin servers shut out whoever asks too much. So every wallet together asks little, at a steady pace, and nothing at all for a while after a refusal.
import { afterAll, expect, setSystemTime, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBitcoin } from '../src/chains/bitcoin/index';
import { Nodes } from '../src/chains/bitcoin/nodes';

const FIRST = '00000000da84f2bafbbc53dee25a72ae507ff4914b867c565be350b0da8bf043', hash = (n: number) => n.toString(16).padStart(64, '0');
const servers: { stop(force?: boolean): unknown }[] = [], folder = mkdtempSync(join(tmpdir(), 'bitcoin-pace-'));
afterAll(() => { for (const s of servers) s.stop(true); rmSync(folder, { recursive: true, force: true }); setSystemTime(); });
/** A public server that counts. Each has a port and so a company of its own. */
function open(change: (path: string) => Response | Promise<Response> | null = () => null) {
  const s = { height: 100, asked: [] as { path: string; at: number }[], node: { kind: 'esplora' as const, url: '' }, count: (part: string) => s.asked.filter((x) => x.path.includes(part)).length };
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: async (r) => {
    const path = new URL(r.url).pathname;
    s.asked.push({ path, at: performance.now() });
    // Seen at a real one: the bare name of a browser is refused.
    if (/^Mozilla\/5\.0$/.test(r.headers.get('user-agent') ?? '')) return new Response('403 Forbidden', { status: 403 });
    const own = await change(path);
    if (own) return own;
    if (path === '/block-height/0') return new Response(FIRST);
    if (path === '/blocks/tip/hash') return new Response(hash(s.height));
    if (path.startsWith('/block/')) return Response.json({ height: parseInt(path.slice(7), 16) });
    if (path === '/fee-estimates') return Response.json({ 1: 2, 2: 2 });
    if (path.startsWith('/address/')) return Response.json([]);
    return new Response('Transaction not found', { status: 404 });
  } });
  servers.push(server);
  s.node.url = `http://127.0.0.1:${server.port}`;
  return s;
}
const addresses = async (many: number) => { const c = createBitcoin({ network: 'bitcoin-testnet4', nodes: [open().node] }), out: string[] = []; for (let i = 0; i < many; i++) out.push((await c.newWallet()).address); await c.close(); return out; };

test('many wallets share one question about the newest block', async () => {
  const a = open(), b = open(), c = createBitcoin({ network: 'bitcoin-testnet4', nodes: [a.node, b.node] }), list = await addresses(8);
  await Promise.all(list.map((x) => c.balance(x)));
  for (const s of [a, b]) { expect(s.count('/blocks/tip/hash')).toBe(1); expect(s.count('/utxo')).toBe(8); expect(s.asked.length).toBe(11); }
  // A new block is seen after some seconds, and the height of one that is known is not asked again.
  setSystemTime(new Date(Date.now() + 11_000));
  expect(await c.height()).toBe(100);
  expect([a.count('/blocks/tip/hash'), a.count('/block/')]).toEqual([2, 1]);
  a.height = b.height = 101;
  setSystemTime(new Date(Date.now() + 11_000));
  expect(await c.height()).toBe(101);
  setSystemTime();
  await c.close();
});

test('an answer about the newest block that failed is asked again at once', async () => {
  let down = true;
  const a = open((p) => (down && p === '/blocks/tip/hash' ? new Response('', { status: 400 }) : null)), n = new Nodes('bitcoin-testnet4', [a.node], 300_000n);
  await expect(n.tip()).rejects.toThrow('status 400');
  down = false;
  expect((await n.tip()).height).toBe(100);
});

test('the questions to one company keep a steady pace', async () => {
  const a = open(), n = new Nodes('bitcoin-testnet4', [a.node], 300_000n), t = performance.now();
  await Promise.all(Array.from({ length: 30 }, (_, i) => n.where(hash(i + 1))));
  // 20 at once, and 5 in every second after that.
  expect(a.count('/status')).toBe(30);
  for (const second of [0, 0.5, 1, 1.5]) expect(a.asked.filter((x) => x.at - t < second * 1000 + 100).length).toBeLessThanOrEqual(21 + second * 5);
  expect(performance.now() - t).toBeGreaterThan(1_800);
  expect(performance.now() - t).toBeLessThan(4_000);
});

test('after a refusal nobody asks that company for a while, and the others go on', async () => {
  let refuse = false;
  const a = open((p) => (refuse && p !== '/block-height/0' ? new Response('', { status: 429 }) : null)), b = open(), c = open(), n = new Nodes('bitcoin-testnet4', [a.node, b.node, c.node], 300_000n);
  expect(await n.where(hash(5))).toBe(null);
  refuse = true;
  const before = a.asked.length;
  expect(await n.where(hash(6))).toBe(null);
  await Bun.sleep(300);
  // One question, and no second try.
  expect(a.asked.length).toBe(before + 1);
  for (let i = 0; i < 5; i++) expect(await n.where(hash(7 + i))).toBe(null);
  expect(a.asked.length).toBe(before + 1);
  // Half a minute later one more, and then it is left alone twice as long.
  const start = Date.now();
  setSystemTime(new Date(start + 31_000)); await n.where(hash(20)); await Bun.sleep(100);
  expect(a.asked.length).toBe(before + 2);
  setSystemTime(new Date(start + 31_000 + 55_000)); await n.where(hash(21)); await Bun.sleep(100);
  expect(a.asked.length).toBe(before + 2);
  refuse = false;
  setSystemTime(new Date(start + 31_000 + 62_000)); await n.where(hash(22)); await n.where(hash(23)); await Bun.sleep(100);
  expect(a.asked.length).toBe(before + 4);
  setSystemTime();
});

test('a server that only stops answering is left alone as well', async () => {
  // Nobody is there.
  const gone = new Nodes('bitcoin-testnet4', [{ kind: 'esplora', url: 'http://127.0.0.1:9' }], 300_000n);
  await expect(gone.where(hash(1))).rejects.toThrow('did not answer');
  const t = performance.now();
  await expect(gone.where(hash(2))).rejects.toThrow('is given a rest');
  expect(performance.now() - t).toBeLessThan(200);
});
