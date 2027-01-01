import { afterAll, beforeAll, expect, test } from 'bun:test';
import { appendFileSync, readFileSync } from 'node:fs';
import { privateKeyToAccount } from 'viem/accounts';
import { NeedsMoney, type Landed } from '../src/connector';
import { createEvm, type EvmConnector } from '../src/chains/evm';
import * as f from '../src/format';
import { ask, between, COIN, counted, everything, folder, give, hex, list, nodesOf, noise, save, startChain, type Chain } from './evm-chain';

const GWEI = 10n ** 9n;
let chain: Chain;
beforeAll(async () => { chain = await startChain({ blockTime: 0.25 }); });
afterAll(async () => { await chain.stop(); });

const make = (path: string, o: Partial<Parameters<typeof createEvm>[0]> = {}): EvmConnector => createEvm({ network: 'evm-local', rpc: nodesOf(chain.url), journal: `${path}/journal`, ...o });
const rich = async (c: EvmConnector, n = 1, amount = COIN) => { const all = await Promise.all(Array.from({ length: n }, () => c.newWallet())); for (const w of all) await give(chain, w.address, amount); return all; };
const wei = async (address: string) => BigInt(await chain.rpc('eth_getBalance', [address, 'latest']));
const record = (item: Uint8Array, order: number, bytes = 1000) => f.encodeRecord(f.KIND.piece, item, order, noise(bytes, order + 1));
const endless = () => 10n ** 30n;

test('1.5 MB with three wallets: saved, read back, and every unit accounted for', async () => {
  using d = folder();
  const c = make(d.path, { writersPerItem: 3 }), wallets = await rich(c, 3), data = noise(1_500_000), rates = await c.rates(), seen: Landed[] = [];
  const s = await save({ c, wallets, data, dir: `${d.path}/save`, item: f.newItemNumber(), onLanded: (l) => seen.push(l) });
  await f.rebuild(c, s.id, `${d.path}/back`);
  expect(Buffer.compare(readFileSync(`${d.path}/back`), data)).toBe(0);
  let left = 0n;
  for (const w of wallets) left += await wei(w.address);
  expect(3n * COIN - left).toBe(s.spent);
  // All three wallets wrote, and only the first one wrote what is not a piece.
  const signers = new Map<string, Set<number>>();
  for (const l of seen) { const r = (await c.read(l.tx, l.block))!; expect(r.block).toBe(l.block); signers.set(r.signer, (signers.get(r.signer) ?? new Set()).add(l.kind)); }
  expect(signers.size).toBe(3);
  for (const w of wallets.slice(1)) expect([...signers.get(w.address)!]).toEqual([2]);
  // Final only.
  expect(Math.max(...seen.map((l) => l.block))).toBeLessThanOrEqual(await c.height());
  // Emptied to the last unit.
  const to = (await c.newWallet()).address;
  const sent = await Promise.all(wallets.map((w) => c.transfer(w, to, 'all')));
  for (const w of wallets) expect(await wei(w.address)).toBe(0n);
  expect(await c.balance(to)).toEqual({ final: sent.reduce((a, x) => a + x.sent, 0n), pending: 0n });
  expect(rates.maxContent).toBe(124_975);
  await c.close();
}, 60_000);

test('the quote is the real fee, and never too low', async () => {
  using d = folder();
  const c = make(d.path), wallets = await rich(c), item = f.newItemNumber();
  for (const [order, bytes] of [0, 1, 3000, 50_000, 124_975].entries()) {
    await chain.rpc('anvil_setNextBlockBaseFeePerGas', [hex(GWEI)]);
    const rates = await c.rates(), full = new Uint8Array(bytes).map((_, i) => (i % 255) + 1);
    // No part of the header is a zero byte either, except in the order number.
    const landed: Landed[] = [], r = f.encodeRecord(f.KIND.piece, item, order, full);
    await c.send(list([r]), { wallets, budget: endless, onLanded: (l) => { landed.push(l); } });
    const receipt = await chain.rpc('eth_getTransactionReceipt', [landed[0]!.tx]), now = await (c as any).fees.gasFor(bytes + 25), real = BigInt(receipt.gasUsed);
    expect(landed[0]!.fee).toBe(real * BigInt(receipt.effectiveGasPrice));
    expect(now).toBeGreaterThanOrEqual(real);
    expect(Number(now - real) / Number(real)).toBeLessThan(0.006);
    expect(rates.recordCost(bytes)).toBeGreaterThan(0n);
  }
  const { recordCost } = await c.rates();
  expect(() => recordCost(124_976)).toThrow();
  await c.close();
}, 60_000);

test('a transaction that every node forgot is sent again, the same one', async () => {
  using d = folder();
  let dropped = '';
  const gate = between(chain.url, async (m, _p, pass) => {
    if (m !== 'eth_sendRawTransaction' || dropped) return null;
    // The node says yes and then loses it.
    const answer = await pass();
    dropped = answer.result;
    await chain.rpc('anvil_dropTransaction', [dropped]);
    return answer;
  });
  const c = make(d.path, { rpc: [gate.url], change: { stuckMs: 2_000 } }), wallets = await rich(c), landed: Landed[] = [];
  await c.send(list([record(f.newItemNumber(), 0)]), { wallets, budget: endless, onLanded: (l) => { landed.push(l); } });
  expect(landed).toHaveLength(1);
  expect(landed[0]!.tx).toBe(dropped);
  await c.close();
  gate.stop();
}, 30_000);

/** Holds the price of the next blocks at 50, as if the whole network was busy. */
const busy = (own: Chain) => { let on = true; const run = (async () => { while (on) { await own.rpc('anvil_setNextBlockBaseFeePerGas', [hex(50n * GWEI)]); await Bun.sleep(40); } })(); return async () => { on = false; await run; }; };
/** The connector still believes in a low price for a moment, so what it signs has to wait. */
const cheap = (c: EvmConnector) => { (c as any).fees.price = { value: { base: GWEI, tip: 1n, quick: 1n, blockGas: 200_000_000n }, at: Date.now() + 700 }; };

test('a fee that is too low is raised with the same number, and only one is paid', async () => {
  using d = folder();
  const own = await startChain({ port: 18548, blockTime: 0.25 });
  try {
    const c = make(d.path, { rpc: nodesOf(own.url), change: { stuckMs: 800 } }), [w] = await rich(c), landed: Landed[] = [], item = f.newItemNumber();
    await give(own, w!.address, COIN);
    await (c as any).fees.measure();
    const calm = busy(own);
    await Bun.sleep(600);
    cheap(c);
    await c.send(list([0, 1, 2].map((n) => record(item, n, 30_000))), { wallets: [w!], budget: endless, onLanded: (l) => { landed.push(l); } });
    await calm();
    expect(landed.map((l) => l.order).sort()).toEqual([0, 1, 2]);
    const log = readFileSync(`${d.path}/journal/31337/${w!.address.toLowerCase()}.log`, 'utf8').trim().split('\n').map((x) => JSON.parse(x)), first = log.filter((l) => l.e === 'try' && l.n === 0);
    expect(first.length).toBeGreaterThan(1);
    for (let n = 1; n < first.length; n++) for (const part of ['maxFee', 'tip']) expect(BigInt(first[n].a[part]) * 10n).toBeGreaterThanOrEqual(BigInt(first[n - 1].a[part]) * 11n);
    expect(COIN - BigInt(await own.rpc('eth_getBalance', [w!.address, 'latest']))).toBe(landed.reduce((a, l) => a + l.fee, 0n));
    expect((await everything(own)).filter((r) => r.kind)).toHaveLength(3);
    await c.close();
  } finally { await own.stop(); }
}, 60_000);

test('it stops at the budget, spends no more than that, and goes on later without paying twice', async () => {
  using d = folder();
  const c = make(d.path, { writersPerItem: 2 }), wallets = await rich(c, 2), item = f.newItemNumber(), data = noise(900_000), dir = `${d.path}/save`, landed: Landed[] = [];
  const one = (await c.rates()).recordCost(60_000), limit = one * 6n;
  const first = await save({ c, wallets, data, dir, item, piece: 60_000, budget: (spent) => limit - spent, onLanded: (l) => landed.push(l) }).then(() => null, (e) => e);
  expect(first).toBeInstanceOf(NeedsMoney);
  expect(first.needed).toBeGreaterThan(0n);
  await Bun.sleep(1_500);
  expect(2n * COIN - await wei(wallets[0]!.address) - await wei(wallets[1]!.address)).toBeLessThanOrEqual(limit);
  const s = await save({ c, wallets, data, dir, item, piece: 60_000, onLanded: (l) => landed.push(l) });
  const rows = (await everything(chain)).filter((r) => wallets.some((w) => w.address.toLowerCase() === r.from));
  expect([...counted(rows).values()].every((n) => n === 1)).toBe(true);
  expect(2n * COIN - await wei(wallets[0]!.address) - await wei(wallets[1]!.address)).toBe(s.spent);
  await c.close();
}, 60_000);

test('an empty wallet says how much it needs, and nothing is lost', async () => {
  using d = folder();
  const c = make(d.path), wallets = [await c.newWallet()], records = () => list([record(f.newItemNumber(), 0, 50_000)]);
  expect(await c.send(records(), { wallets, budget: endless, onLanded: () => {} }).catch((e) => e)).toBeInstanceOf(NeedsMoney);
  expect(await c.transfer(wallets[0]!, (await c.newWallet()).address, 5n).catch((e) => e)).toBeInstanceOf(NeedsMoney);
  expect(await c.transfer(wallets[0]!, (await c.newWallet()).address, 'all').catch((e) => e)).toBeInstanceOf(NeedsMoney);
  await give(chain, wallets[0]!.address, COIN);
  await c.send(records(), { wallets, budget: endless, onLanded: () => {} });
  await c.close();
}, 30_000);

test('prices jump over the budget: it stops, and the rest can still be taken back at once', async () => {
  using d = folder();
  const own = await startChain({ port: 18547, blockTime: 0.25 });
  try {
    const c = make(d.path, { rpc: nodesOf(own.url), change: { stuckMs: 800 } }), [w] = await rich(c), to = (await c.newWallet()).address, item = f.newItemNumber(), landed: Landed[] = [];
    await give(own, w!.address, COIN);
    const limit = (await c.rates()).recordCost(60_000) * 4n, calm = busy(own);
    await Bun.sleep(600);
    cheap(c);
    const e = await c.send(list([0, 1].map((n) => record(item, n, 60_000))), { wallets: [w!], budget: () => limit, onLanded: (l) => { landed.push(l); } }).catch((x) => x);
    expect(e).toBeInstanceOf(NeedsMoney);
    expect(landed).toHaveLength(0);
    // A part cannot pass the records that wait in front of it. It says so and does not hang.
    expect(await c.transfer(w!, to, 5n).catch((x) => x)).toBeInstanceOf(NeedsMoney);
    const all = await c.transfer(w!, to, 'all');
    await calm();
    expect(BigInt(await own.rpc('eth_getBalance', [to, 'latest']))).toBe(all.sent + 5n);
    expect(BigInt(await own.rpc('eth_getBalance', [w!.address, 'latest']))).toBe(0n);
    // The two waiting records were replaced with empty transactions, so nearly everything came back.
    expect(all.sent).toBeGreaterThan(COIN - 50n * GWEI * 2n * 21_000n * 6n);
    expect(await c.landed([w!.address], item)).toEqual([]);
    await c.close();
  } finally { await own.stop(); }
}, 60_000);

test('blocks that are replaced before they are final are written again', async () => {
  using d = folder();
  const own = await startChain({ port: 18549, blockTime: 0.25 });
  try {
    let final = 0;
    // This node calls nothing final until the test says so.
    const gate = between(own.url, async (m, p) => (m === 'eth_getBlockByNumber' && p[0] === 'finalized' ? { result: await own.rpc('eth_getBlockByNumber', [hex(final), false]) } : null));
    const c = make(d.path, { rpc: [gate.url] }), [w] = await rich(c), item = f.newItemNumber(), landed: Landed[] = [];
    await give(own, w!.address, COIN);
    // Room to go back without losing the wallet's money.
    await Bun.sleep(2_000);
    const sending = c.send(list([0, 1, 2].map((n) => record(item, n, 20_000))), { wallets: [w!], budget: endless, onLanded: (l) => { landed.push(l); } });
    while (Number(await own.rpc('eth_getTransactionCount', [w!.address, 'latest'])) < 3) await Bun.sleep(50);
    await Bun.sleep(500);
    expect(landed).toHaveLength(0);
    await own.rpc('anvil_reorg', [6, []]);
    expect(Number(await own.rpc('eth_getTransactionCount', [w!.address, 'latest']))).toBeLessThan(3);
    while (Number(await own.rpc('eth_getTransactionCount', [w!.address, 'latest'])) < 3) await Bun.sleep(50);
    await Bun.sleep(500);
    final = Number(await own.rpc('eth_blockNumber'));
    await sending;
    expect(landed.map((l) => l.order).sort()).toEqual([0, 1, 2]);
    const rows = (await everything(own)).filter((r) => r.kind);
    expect(rows).toHaveLength(3);
    for (const l of landed) expect(rows.find((r) => r.hash === l.tx)?.block).toBe(l.block);
    await c.close();
    gate.stop();
  } finally { await own.stop(); }
}, 60_000);

test('one node is down and the other one is faulty: still saved once', async () => {
  using d = folder();
  let n = 0;
  const faulty = between(chain.url, async (m, _p, pass) => {
    const turn = ++n % 7;
    if (turn === 0) return { status: 429, error: { code: -32005, message: 'rate limit' } };
    // It was taken, but the answer is an error.
    if (turn === 3 && m === 'eth_sendRawTransaction') { await pass(); return { status: 502, error: { code: -32603, message: 'internal error' } }; }
    return null;
  });
  const c = make(d.path, { rpc: ['http://127.0.0.1:9/', faulty.url, chain.url] }), wallets = await rich(c, 2), data = noise(400_000);
  const s = await save({ c, wallets, data, dir: `${d.path}/save`, item: f.newItemNumber(), piece: 40_000 });
  const rows = (await everything(chain)).filter((r) => wallets.some((w) => w.address.toLowerCase() === r.from));
  expect([...counted(rows).values()].every((x) => x === 1)).toBe(true);
  expect(rows).toHaveLength(13);
  await f.rebuild(c, s.id, `${d.path}/back`);
  await c.close();
  faulty.stop();
}, 90_000);

test('a node of another chain is never used, and no error shows its address', async () => {
  using d = folder();
  const wrong = between(chain.url, async (m) => (m === 'eth_chainId' ? { result: '0x1' } : null)), token = 'abcdef0123456789secret';
  const c = make(d.path, { rpc: [wrong.url] }), w = await c.newWallet();
  expect(String(await c.balance(w.address).catch((e) => e))).toContain('chain 1');
  expect(String(await c.send(list([record(f.newItemNumber(), 0)]), { wallets: [w], budget: endless, onLanded: () => {} }).catch((e) => e))).toContain('chain 1');
  await c.close();
  wrong.stop();
  const loud = between(chain.url, async (m) => (m === 'eth_chainId' ? null : { error: { code: 1, message: `no access for ${token}` } }));
  const c2 = make(d.path, { rpc: [`${loud.url}${token}/`] }), said = String(await c2.balance(w.address).catch((e) => e));
  expect(said).toContain('***');
  expect(said).not.toContain(token);
  await c2.close();
  loud.stop();
}, 30_000);

test('another program used the same number: the record is written again', async () => {
  using d = folder();
  let stolen = false;
  const gate = between(chain.url, async (m, p) => {
    if (m !== 'eth_sendRawTransaction' || stolen) return null;
    stolen = true;
    const raw = await privateKeyToAccount(`0x${Buffer.from(w!.secret).toString('hex')}`).signTransaction({ type: 'eip1559', chainId: 31337, nonce: 0, to: w!.address as `0x${string}`, value: 1n, gas: 21_000n, maxFeePerGas: 100n * GWEI, maxPriorityFeePerGas: GWEI });
    await chain.rpc('eth_sendRawTransaction', [raw]);
    return { result: p[0] };
  });
  const c = make(d.path, { rpc: [gate.url] }), [w] = await rich(c), landed: Landed[] = [];
  await c.send(list([record(f.newItemNumber(), 0)]), { wallets: [w!], budget: endless, onLanded: (l) => { landed.push(l); } });
  expect(landed).toHaveLength(1);
  expect(Number(await chain.rpc('eth_getTransactionCount', [w!.address, 'latest']))).toBe(2);
  await c.close();
  gate.stop();
}, 30_000);

test('stopping is quick, and the next send reports what was on its way', async () => {
  using d = folder();
  const c = make(d.path), wallets = await rich(c), item = f.newItemNumber(), stop = new AbortController(), landed: Landed[] = [];
  const records = () => list(Array.from({ length: 12 }, (_, n) => record(item, n, 20_000)));
  setTimeout(() => stop.abort(new Error('enough')), 600);
  expect(String(await c.send(records(), { wallets, budget: endless, onLanded: (l) => { landed.push(l); }, signal: stop.signal }).catch((e) => e))).toContain('enough');
  await c.send(records(), { wallets, budget: endless, done: [...landed], onLanded: (l) => { landed.push(l); } });
  expect(landed.map((l) => l.order).sort((a, b) => a - b)).toEqual(Array.from({ length: 12 }, (_, n) => n));
  expect(COIN - await wei(wallets[0]!.address)).toBe(landed.reduce((a, l) => a + l.fee, 0n));
  expect((await c.landed([wallets[0]!.address], item)).length).toBe(12);
  await c.close();
}, 30_000);

test('wrong records are refused before anything is paid', async () => {
  using d = folder();
  const c = make(d.path), wallets = await rich(c), item = f.newItemNumber(), go = (r: any[]) => c.send(list(r), { wallets, budget: endless, onLanded: () => {} }).then(() => '', String);
  expect(await go([{ ...record(item, 0), order: 1 }])).toContain('header');
  expect(await go([record(item, 0, 125_001)])).toContain('at most');
  expect(await wei(wallets[0]!.address)).toBe(COIN);
  expect(await go([record(item, 0)])).toBe('');
  expect(await go([f.encodeRecord(2, item, 0, noise(1000, 99))])).toContain('other content');
  expect(await go([record(item, 1), record(f.newItemNumber(), 2)])).toContain('one item');
  await c.close();
}, 30_000);

test('payments: several at once, the same twice, and bad ones', async () => {
  using d = folder();
  const c = make(d.path), [w] = await rich(c), a = (await c.newWallet()).address, b = (await c.newWallet()).address;
  const made = await Promise.all([c.transfer(w!, a, 1000n), c.transfer(w!, a, 1000n), c.transfer(w!, b, 5n)]);
  expect(new Set(made.map((m) => m.tx)).size).toBe(3);
  expect([await wei(a), await wei(b)]).toEqual([2000n, 5n]);
  // Asked again after it was reported, so it is a new one.
  await c.transfer(w!, b, 5n);
  expect(await wei(b)).toBe(10n);
  await expect(c.transfer(w!, w!.address, 1n)).rejects.toThrow('itself');
  await expect(c.transfer(w!, a, 0n)).rejects.toThrow('more than zero');
  await expect(c.transfer(w!, 'nobody', 1n)).rejects.toThrow('address');
  const all = await c.transfer(w!, a, 'all');
  expect(await wei(w!.address)).toBe(0n);
  // Asked again when nothing is left: the payment that took everything is the answer.
  expect(await c.transfer(w!, a, 'all')).toEqual(all);
  await c.close();
}, 30_000);

test('reading: nothing for missing, waiting and unknown kinds of transactions', async () => {
  using d = folder();
  let stop = false;
  const gate = between(chain.url, async (m) => (stop && m === 'eth_getTransactionByHash' ? { result: null } : null));
  const c = make(d.path, { rpc: [gate.url] }), [w] = await rich(c), account = privateKeyToAccount(`0x${Buffer.from(w!.secret).toString('hex')}`), to = w!.address as `0x${string}`;
  expect(await c.read(`0x${'1'.repeat(64)}`, 3)).toBeNull();
  expect(await c.read('nonsense')).toBeNull();
  const r = record(f.newItemNumber(), 0), data = `0x${Buffer.from(r.bytes).toString('hex')}` as const, all = { chainId: 31337, to, data, gas: 200_000n };
  const txs = await Promise.all([
    account.signTransaction({ ...all, type: 'legacy', nonce: 0, gasPrice: 100n * GWEI }),
    account.signTransaction({ ...all, type: 'eip1559', nonce: 1, maxFeePerGas: 100n * GWEI, maxPriorityFeePerGas: GWEI }),
    account.signTransaction({ ...all, type: 'eip2930', nonce: 2, gasPrice: 100n * GWEI, accessList: [] }),
    // Number 3 is missing, so this one waits for ever.
    account.signTransaction({ ...all, type: 'eip1559', nonce: 4, maxFeePerGas: 100n * GWEI, maxPriorityFeePerGas: GWEI }),
  ].map(async (raw) => ask(chain.url, 'eth_sendRawTransaction', [await raw]) as Promise<string>));
  while (Number(await chain.rpc('eth_getTransactionCount', [to, 'latest'])) < 3) await Bun.sleep(50);
  const seen = await Promise.all(txs.map((tx) => c.read(tx)));
  expect(seen.map((x) => x !== null)).toEqual([true, true, false, false]);
  expect(seen[1]).toMatchObject({ bytes: r.bytes, signer: to, tx: txs[1] });
  // A node that forgot the transaction ID still has the block.
  stop = true;
  expect(await c.read(txs[1]!, seen[1]!.block)).toEqual(seen[1]!);
  expect(await c.read(txs[1]!)).toBeNull();
  expect(await c.read(txs[1]!, seen[1]!.block + 1)).toEqual(null);
  await c.close();
  gate.stop();
}, 30_000);

test('a balance counts as final only when its block is, also on a node without old states', async () => {
  using d = folder();
  let final = 0, refused = 0;
  const gate = between(chain.url, async (m, p) => {
    // It keeps the states of the newest blocks only, as some public nodes do.
    if (m === 'eth_getBalance' && p[1] !== 'latest' && (p[1] === 'finalized' || Number(p[1]) < Number(await chain.rpc('eth_blockNumber')) - 2)) { refused++; return { error: { code: -32000, message: 'missing trie node' } }; }
    if (m === 'eth_getBlockByNumber' && p[0] === 'finalized') return { result: await chain.rpc('eth_getBlockByNumber', [hex(final), false]) };
    return null;
  });
  // The first blocks are all new enough for it.
  while (Number(await chain.rpc('eth_blockNumber')) < 5) await Bun.sleep(100);
  const c = make(d.path, { rpc: [gate.url] }), w = await c.newWallet();
  expect(await c.balance(w.address)).toEqual({ final: 0n, pending: 0n });
  await give(chain, w.address, 77n);
  await Bun.sleep(400);
  expect(await c.balance(w.address)).toEqual({ final: 0n, pending: 77n });
  final = Number(await chain.rpc('eth_blockNumber'));
  await Bun.sleep(1_000);
  refused = 0;
  expect(await c.balance(w.address)).toEqual({ final: 77n, pending: 0n });
  expect(refused).toBeGreaterThan(0);
  await c.close();
  gate.stop();
}, 30_000);

test('only two of four nodes keep old states, and one of them goes down: the balance goes on', async () => {
  using d = folder();
  let final = 0, down = false;
  const node = (old: boolean | 'by name', goes = false) => between(chain.url, async (m, p) => {
    if (goes && down) return { status: 503, error: { code: -32603, message: 'internal error' } };
    if (m === 'eth_getBalance' && p[1] === 'finalized' && old) return { result: await chain.rpc('eth_getBalance', [p[0], hex(final)]) };
    if (old !== true && m === 'eth_getBalance' && p[1] !== 'latest' && (p[1] === 'finalized' || Number(p[1]) < Number(await chain.rpc('eth_blockNumber')) - 6)) return { status: 403, error: { code: -32602, message: 'missing trie node' } };
    if (m === 'eth_getBlockByNumber' && p[0] === 'finalized') return { result: await chain.rpc('eth_getBlockByNumber', [hex(final), false]) };
    return null;
  });
  const nodes = [node(true), node(true, true), node(false), node(false)], c = make(d.path, { rpc: nodes.map((n) => n.url) }), w = await c.newWallet();
  await give(chain, w.address, 77n);
  await Bun.sleep(300);
  final = Number(await chain.rpc('eth_blockNumber'));
  await Bun.sleep(2_500);
  expect(await c.balance(w.address)).toEqual({ final: 77n, pending: 0n });
  await give(chain, w.address, 100n);
  await Bun.sleep(300);
  down = true;
  expect(await c.balance(w.address)).toEqual({ final: 77n, pending: 23n });
  final = Number(await chain.rpc('eth_blockNumber'));
  await Bun.sleep(2_500);
  expect(await c.balance(w.address)).toEqual({ final: 100n, pending: 0n });
  await c.close();
  // One that knows the state only as the final one has a voice too. And those that refuse just this question keep their voice for all others.
  const more = [node(true), node(false), node('by name')], c2 = make(d.path, { rpc: more.map((n) => n.url) }), at = performance.now();
  for (let i = 0; i < 3; i++) expect(await c2.balance(w.address)).toEqual({ final: 100n, pending: 0n });
  expect(performance.now() - at).toBeLessThan(1_500);
  await c2.rates();
  await c2.close();
  for (const n of [...nodes, ...more]) n.stop();
}, 60_000);

test('the journal: one process at a time, and half a line is no harm', async () => {
  using d = folder();
  const c = make(d.path), [w] = await rich(c), item = f.newItemNumber(), send = (x: EvmConnector, n: number, done: Landed[] = []) => x.send(list([record(item, n)]), { wallets: [w!], budget: endless, done, onLanded: () => {} });
  await send(c, 0);
  const c2 = make(d.path);
  expect(await c2.transfer(w!, (await c.newWallet()).address, 1n).then(() => '', String)).toContain('Another program uses the lists in this folder');
  // Prices and reading work without the journal.
  expect((await c2.rates()).maxContent).toBeGreaterThan(0);
  await c.close();
  appendFileSync(`${d.path}/journal/31337/${w!.address.toLowerCase()}.log`, '{"n":1,"e":"tr');
  await send(c2, 1);
  expect((await c2.landed([w!.address], item)).map((l) => l.order)).toEqual([0, 1]);
  await c2.close();
}, 30_000);
