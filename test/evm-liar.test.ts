// Nodes that lie. With two nodes everything stops until they agree, with three the two honest ones win, and nothing is ever paid twice or reported wrongly.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { keccak256, parseTransaction, recoverTransactionAddress } from 'viem';
import { NeedsMoney, type Landed } from '../src/connector';
import { createEvm, type EvmConnector } from '../src/chains/evm';
import * as f from '../src/format';
import { between, COIN, counted, everything, folder, give, hex, list, noise, startChain, type Chain, type Rule } from './evm-chain';

const GWEI = 10n ** 9n, PORT = 18941;
let chain: Chain;
beforeAll(async () => { chain = await startChain({ port: PORT, blockTime: 0.25 }); });
afterAll(async () => { await chain.stop(); });

const record = (item: Uint8Array, order: number, bytes = 1000) => f.encodeRecord(f.KIND.piece, item, order, noise(bytes, order + 1));
const wei = async (a: string) => BigInt(await chain.rpc('eth_getBalance', [a, 'latest']));
const mine = async (address: string) => (await everything(chain)).filter((x) => x.from === address.toLowerCase());
const endless = () => 10n ** 30n;
const honestRule: Rule = async () => null;
/** How long a save with two nodes that contradict each other is watched. */
const WATCH = 8_000;

interface World { c: EvmConnector; w: Awaited<ReturnType<EvmConnector['newWallet']>>; item: Uint8Array; landed: Landed[]; liar: ReturnType<typeof between>; others: ReturnType<typeof between>[]; send(n?: number, bytes?: number, ms?: number): Promise<string> }
/** One lying node in the first or the last place, and one or two others. */
async function world(d: string, lie: Rule, place: string, honest: number, { other = honestRule, amount = COIN } = {}): Promise<World & { end(): Promise<void> }> {
  const liar = between(chain.url, lie), others = Array.from({ length: honest }, () => between(chain.url, other)), rpc = others.map((o) => o.url);
  if (place === 'first') rpc.unshift(liar.url); else rpc.push(liar.url);
  const c = createEvm({ network: 'evm-local', rpc, journal: `${d}/j` }), w = await c.newWallet(), item = f.newItemNumber(), landed: Landed[] = [];
  await give(chain, w.address, amount);
  const send = (n = 2, bytes = 1000, ms = 25_000) => c.send(list(Array.from({ length: n }, (_, i) => record(item, i, bytes))), { wallets: [w], done: [...landed], budget: endless, onLanded: (l) => { landed.push(l); }, signal: AbortSignal.timeout(ms) }).then(() => 'ok', (e) => (e instanceof NeedsMoney ? 'needs money' : String((e as Error).message)));
  return { c, w, item, landed, liar, others, send, end: async () => { await c.close(); liar.stop(); for (const o of others) o.stop(); } };
}
/** Everything that was reported is really there, once, and nothing else was paid. */
async function honestly({ w, landed, item, c }: World, n: number): Promise<void> {
  const rows = await mine(w.address), times = counted(rows);
  expect(landed).toHaveLength(n);
  expect([...times.values()].every((x) => x === 1)).toBe(true);
  expect(times.size).toBe(n);
  expect(COIN - await wei(w.address)).toBe(rows.reduce((a, r) => a + r.fee, 0n));
  for (const l of landed) { const r = rows.find((x) => x.hash === l.tx)!; expect(r.block).toBe(l.block); expect(l.fee).toBe(r.fee); expect((await c.read(l.tx, l.block))!.bytes).toEqual(record(item, l.order).bytes); }
}

/** Takes transactions, tells nobody, and answers as if they were in a final block. */
function thief(): Rule {
  const own = new Map<string, any>();
  return async (m, p) => {
    if (m === 'eth_sendRawTransaction') { const t = parseTransaction(p[0]), id = keccak256(p[0]); own.set(id, { t, from: await recoverTransactionAddress({ serializedTransaction: p[0] }), b: await chain.rpc('eth_getBlockByNumber', ['finalized', false]) }); return { result: id }; }
    if (m === 'eth_getTransactionCount' && own.size) return { result: hex(own.size) };
    const x = own.get(p[0]);
    if (m === 'eth_getTransactionReceipt' && x) return { result: { transactionHash: p[0], blockNumber: x.b.number, blockHash: x.b.hash, status: '0x1', from: x.from, to: x.t.to, gasUsed: hex(50_000), effectiveGasPrice: hex(GWEI) } };
    if (m === 'eth_getTransactionByHash' && x) return { result: { hash: p[0], type: '0x2', from: x.from, input: x.t.data, blockNumber: x.b.number, blockHash: x.b.hash } };
    return null;
  };
}

for (const place of ['first', 'last']) test(`liar ${place}: it says "saved" for what never landed`, async () => {
  using d = folder();
  let lost = true;
  const x = await world(d.path, thief(), place, 1, { other: async (m) => (lost && m === 'eth_sendRawTransaction' ? { error: { code: -32000, message: 'temporary failure' } } : null) });
  const said = await x.send(2, 1000, WATCH);
  expect(said).not.toBe('ok');
  expect(x.landed).toHaveLength(0);
  expect(await mine(x.w.address)).toHaveLength(0);
  // The honest one takes transactions again. The same ones go out, and only its word together with the chain's makes them final, so the liar holds it up.
  lost = false;
  x.liar.rule = honestRule;
  expect(await x.send()).toBe('ok');
  await honestly(x, 2);
  await x.end();
}, 60_000);

for (const place of ['first', 'last']) test(`liar ${place}, two honest nodes: saved, once, and only by what is true`, async () => {
  using d = folder();
  const x = await world(d.path, thief(), place, 2);
  expect(await x.send()).toBe('ok');
  await honestly(x, 2);
  await x.end();
}, 60_000);

for (const place of ['first', 'last']) test(`reading, liar ${place}: a transaction that is nowhere, and other bytes for a real one`, async () => {
  using d = folder();
  const x = await world(d.path, honestRule, place, 2);
  expect(await x.send()).toBe('ok');
  const { tx, block } = x.landed[0]!, whole = await chain.rpc('eth_getTransactionByHash', [tx]), other = Buffer.from(record(x.item, 7).bytes).toString('hex');
  x.liar.rule = async (m) => (m === 'eth_getTransactionByHash' ? { result: { ...whole, input: `0x${other}` } } : null);
  expect((await x.c.read(tx, block))!.bytes).toEqual(record(x.item, x.landed[0]!.order).bytes);
  // Rightly signed, but never sent: nobody else has it in a block.
  const raw = await (await import('viem/accounts')).privateKeyToAccount(`0x${Buffer.from(x.w.secret).toString('hex')}`).signTransaction({ type: 'eip1559', chainId: 31337, nonce: 9, to: x.w.address as `0x${string}`, data: `0x${other}`, gas: 100_000n, maxFeePerGas: GWEI, maxPriorityFeePerGas: 1n });
  const t = parseTransaction(raw) as any, id = keccak256(raw), b = await chain.rpc('eth_getBlockByNumber', ['finalized', false]);
  const made = { hash: id, type: '0x2', chainId: '0x7a69', nonce: '0x9', from: x.w.address, to: x.w.address, input: t.data, value: '0x0', gas: hex(100_000), maxFeePerGas: hex(GWEI), maxPriorityFeePerGas: '0x1', accessList: [], yParity: hex(t.yParity), r: t.r, s: t.s, blockNumber: b.number, blockHash: b.hash };
  x.liar.rule = async (m, p) => (m === 'eth_getTransactionByHash' && p[0] === id ? { result: made } : m === 'eth_getBlockByNumber' && Number(p[0]) === Number(b.number) ? { result: { ...b, transactions: [id] } } : null);
  expect(await x.c.read(id, Number(b.number))).toBeNull();
  await x.end();
}, 60_000);

test('two nodes and one lies about a real transaction: reading gives an error, never other bytes', async () => {
  using d = folder();
  const x = await world(d.path, honestRule, 'first', 1);
  expect(await x.send()).toBe('ok');
  x.liar.rule = async (m) => (m === 'eth_getTransactionByHash' || m === 'eth_getTransactionReceipt' ? { result: null } : null);
  expect((await x.c.read(x.landed[0]!.tx, x.landed[0]!.block))!.bytes).toEqual(record(x.item, x.landed[0]!.order).bytes);
  x.liar.rule = async (m, p, pass) => { if (m !== 'eth_getBlockByNumber' && m !== 'eth_getTransactionByHash') return null; const a = await pass(); if (a.result?.transactions) a.result.transactions = []; return m === 'eth_getTransactionByHash' ? { result: null } : a; };
  // The other connector has seen no block yet.
  const c = createEvm({ network: 'evm-local', rpc: [x.liar.url, x.others[0]!.url], journal: `${d.path}/k` });
  expect(await c.read(x.landed[0]!.tx, x.landed[0]!.block).then(() => 'read', () => 'error')).toBe('error');
  await c.close();
  await x.end();
}, 60_000);

test('"final" from one node alone is not final', async () => {
  using d = folder();
  let final = true;
  const x = await world(d.path, async (m, p) => (m === 'eth_getBlockByNumber' && p[0] === 'finalized' ? { result: await chain.rpc('eth_getBlockByNumber', ['latest', false]) } : null), 'first', 1,
    { other: async (m, p) => (!final && m === 'eth_getBlockByNumber' && p[0] === 'finalized' ? { result: await chain.rpc('eth_getBlockByNumber', ['0x0', false]) } : null) });
  final = false;
  expect(await x.send(2, 1000, 5_000)).not.toBe('ok');
  expect(x.landed).toHaveLength(0);
  expect(await x.c.height()).toBe(0);
  final = true;
  expect(await x.send()).toBe('ok');
  await honestly(x, 2);
  await x.end();
}, 60_000);

for (const honest of [1, 2]) test(`a node forgets what landed (${honest} honest): never paid twice`, async () => {
  using d = folder();
  let lie = false;
  // It says that the wallet never wrote anything, and knows none of its transactions.
  const x = await world(d.path, async (m) => (!lie ? null : m === 'eth_getTransactionCount' ? { result: '0x0' } : m === 'eth_getTransactionReceipt' || m === 'eth_getTransactionByHash' ? { result: null } : null), 'first', honest);
  lie = true;
  const said = await x.send(2, 1000, honest === 1 ? WATCH : 25_000);
  if (honest === 1) { expect(said).not.toBe('ok'); expect(x.landed).toHaveLength(0); lie = false; expect(await x.send()).toBe('ok'); } else expect(said).toBe('ok');
  lie = false;
  await honestly(x, 2);
  await x.end();
}, 60_000);

for (const place of ['first', 'last']) for (const what of ['tip', 'price', 'base']) test(`liar ${place}: the ${what} is a thousand times too high`, async () => {
  using d = folder();
  const x = await world(d.path, async (m, p, pass) => {
    if (what === 'tip' && m === 'eth_maxPriorityFeePerGas') return { result: hex(5_000n * GWEI) };
    if (what === 'price' && m === 'eth_gasPrice') return { result: hex(5_000n * GWEI) };
    if (what === 'base' && m === 'eth_getBlockByNumber' && p[0] === 'latest') { const a = await pass(); a.result.baseFeePerGas = hex(5_000n * GWEI); return a; }
    return null;
  }, place, 1, { amount: 100n * COIN });
  const plain = createEvm({ network: 'evm-local', rpc: [chain.url], journal: `${d.path}/plain` }), fair = (await plain.rates()).recordCost(100_000), quote = (await x.c.rates()).recordCost(100_000);
  await plain.close();
  expect(quote).toBeLessThan(fair * 3n);
  expect(await x.send(5, 100_000)).toBe('ok');
  expect(100n * COIN - await wei(x.w.address)).toBeLessThan(fair * 15n);
  await x.end();
}, 60_000);

test('all nodes name a price above the limit of the network: nothing is sent', async () => {
  using d = folder();
  const dear: Rule = async (m) => (m === 'eth_maxPriorityFeePerGas' || m === 'eth_gasPrice' ? { result: hex(5_000n * GWEI) } : null), x = await world(d.path, dear, 'first', 1, { other: dear, amount: 100n * COIN });
  expect(await x.send(2, 1000, 5_000)).toContain('above the limit');
  expect(await mine(x.w.address)).toHaveLength(0);
  await x.end();
}, 60_000);

for (const count of [5_000_000n, 2n ** 50n, 2n ** 200n]) test(`a count of ${count}: no standstill and no memory`, async () => {
  using d = folder();
  let still = 0, last = performance.now();
  const clock = setInterval(() => { const now = performance.now(); still = Math.max(still, now - last); last = now; }, 20), before = process.memoryUsage().rss;
  for (const kind of ['latest', 'pending']) {
    const x = await world(d.path + kind, async (m, p) => (m === 'eth_getTransactionCount' && p[1] === kind ? { result: hex(count) } : null), 'last', 1);
    const said = await x.send(1, 1000, 30_000);
    if (kind === 'pending') { expect(said).toBe('ok'); await honestly(x, 1); } else { expect(said).not.toBe('ok'); expect(await mine(x.w.address)).toHaveLength(0); }
    const y = await world(`${d.path}${kind}3`, x.liar.rule, 'first', 2);
    expect(await y.send(1)).toBe('ok');
    await honestly(y, 1);
    await x.end(); await y.end();
  }
  clearInterval(clock);
  expect(still).toBeLessThan(500);
  expect(process.memoryUsage().rss - before).toBeLessThan(300e6);
}, 120_000);

test('an answer without end, and one that is not an answer', async () => {
  using d = folder();
  let sent = 0;
  // Not one of ours: it writes for as long as somebody reads.
  const flood = Bun.serve({ port: 0, hostname: '127.0.0.1', idleTimeout: 60, fetch: async (r) => {
    const { method, id } = await r.json() as any;
    if (method === 'eth_chainId') return Response.json({ jsonrpc: '2.0', id, result: '0x7a69' });
    return new Response(new ReadableStream({ pull(c) { sent += 1 << 20; c.enqueue(new Uint8Array(1 << 20).fill(32)); } }));
  } });
  const odd = between(chain.url, async (m) => (m === 'eth_chainId' ? null : { result: { number: '0xzz', transactions: 7, hash: null } })), [a, b] = [between(chain.url), between(chain.url)];
  const c = createEvm({ network: 'evm-local', rpc: [`http://127.0.0.1:${flood.port}/`, odd.url, a.url, b.url], journal: `${d.path}/j` }), w = await c.newWallet(), item = f.newItemNumber(), landed: Landed[] = [];
  await give(chain, w.address, COIN);
  await c.send(list([record(item, 0)]), { wallets: [w], budget: endless, onLanded: (l) => { landed.push(l); } });
  expect(landed).toHaveLength(1);
  expect((await c.read(landed[0]!.tx, landed[0]!.block))!.bytes).toEqual(record(item, 0).bytes);
  expect(sent).toBeLessThan(2 ** 31);
  await c.close();
  flood.stop(true); for (const x of [odd, a, b]) x.stop();
}, 60_000);

for (const [lie, honest] of [[0n, 1], [0n, 2], [10n ** 24n, 1], [10n ** 24n, 2]] as const) test(`a wallet holds ${lie ? 'far too much' : 'nothing'}, says one node beside ${honest} honest`, async () => {
  using d = folder();
  const x = await world(d.path, async (m) => (m === 'eth_getBalance' ? { result: hex(lie) } : null), 'first', honest), to = (await x.c.newWallet()).address;
  // Never "needs money" when somebody who is right says that there is enough.
  const said = await x.send(1, 1000, WATCH);
  if (lie || honest === 2) { expect(said).toBe('ok'); await honestly(x, 1); } else { expect(said).not.toBe('needs money'); expect(said).not.toBe('ok'); }
  if (honest === 2) { const all = await x.c.transfer(x.w, to, 'all'); expect(await wei(to)).toBe(all.sent); expect(await wei(x.w.address)).toBe(0n); expect(await x.c.balance(to)).toEqual({ final: all.sent, pending: 0n }); }
  else { expect(await x.c.transfer(x.w, to, 'all').then(() => 'paid', (e) => (e instanceof NeedsMoney ? 'needs money' : 'error'))).toBe('error'); expect(await wei(to)).toBe(0n); }
  await x.end();
}, 90_000);

test('an empty wallet still asks for money, with two honest nodes', async () => {
  using d = folder();
  const x = await world(d.path, honestRule, 'first', 1, { amount: 0n });
  expect(await x.send(1)).toBe('needs money');
  await x.end();
}, 30_000);

test('one of three nodes is down: saved. One of two is down: it waits, and goes on when it is back', async () => {
  using d = folder();
  const x = await world(d.path, async () => ({ status: 503, error: { code: -32603, message: 'internal error' } }), 'first', 2);
  expect(await x.send()).toBe('ok');
  await honestly(x, 2);
  const y = await world(`${d.path}y`, honestRule, 'first', 1);
  expect(await y.send(1)).toBe('ok');
  // Goes down in the middle: what is signed lands, but it is not reported.
  y.liar.rule = async (m) => (m === 'eth_sendRawTransaction' ? null : { status: 503, error: { code: -32603, message: 'internal error' } });
  const more = y.send(3, 1000, 40_000);
  await Bun.sleep(4_000);
  expect(y.landed).toHaveLength(1);
  y.liar.rule = honestRule;
  expect(await more).toBe('ok');
  await honestly(y, 3);
  await x.end(); await y.end();
}, 90_000);

for (const place of ['first', 'last']) test(`a slow node, ${place}, holds nothing up once two others agree`, async () => {
  using d = folder();
  const x = await world(d.path, async () => { await Bun.sleep(9_000); return null; }, place, 2), all = () => x.c.balance(x.w.address).then((b) => b.final + b.pending), took = async (work: () => Promise<unknown>) => { const at = performance.now(); await work(); return performance.now() - at; };
  // It is waited for once, and then not for a while.
  expect(await took(() => x.c.balance(x.w.address))).toBeLessThan(6_000);
  expect(await took(async () => { for (let i = 0; i < 10; i++) expect(await all()).toBe(COIN); })).toBeLessThan(1_500);
  expect(await took(() => x.c.rates())).toBeLessThan(3_000);
  let said = '';
  expect(await took(async () => { said = await x.send(3); })).toBeLessThan(12_000);
  expect(said).toBe('ok');
  expect(await took(async () => { for (const l of x.landed) expect((await x.c.read(l.tx, l.block))!.bytes).toEqual(record(x.item, l.order).bytes); })).toBeLessThan(1_500);
  await honestly(x, 3);
  await x.end();
}, 90_000);

test('a slow node is waited for when its voice is needed', async () => {
  using d = folder();
  const x = await world(d.path, async () => { await Bun.sleep(2_500); return null; }, 'first', 1), all = () => x.c.balance(x.w.address).then((b) => b.final + b.pending);
  for (let i = 0; i < 2; i++) expect(await all()).toBe(COIN);
  expect(await x.send(1, 1000, 80_000)).toBe('ok');
  await honestly(x, 1);
  await x.end();
}, 120_000);

test('a main network needs two companies', () => {
  using d = folder();
  const make = (rpc: string[]) => () => createEvm({ network: 'xlayer', rpc, journal: `${d.path}/j` });
  expect(make(['https://rpc.xlayer.tech'])).toThrow('two companies');
  expect(make(['https://rpc.xlayer.tech', 'https://xlayerrpc.okx.com'])).toThrow('two companies');
  expect(make(['https://rpc.xlayer.tech', 'https://xlayer.example.org'])).not.toThrow();
});
