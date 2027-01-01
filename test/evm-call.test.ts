// A payment to a contract, with data. It is paid once, whatever happens, and a failure is told with its cost.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { readFileSync, rmSync } from 'node:fs';
import { CallFailed, NeedsMoney } from '../src/connector';
import { createEvm, type EvmConnector } from '../src/chains/evm';
import { between, COIN, everything, folder, give, hex, nodesOf, noise, startChain, type Chain, type Rule } from './evm-chain';

const WORKER = new URL('./evm-worker.ts', import.meta.url).pathname, GAS = 200_000;
let chain: Chain;
beforeAll(async () => { chain = await startChain({ port: 18961, blockTime: 0.25 }); });
afterAll(async () => { await chain.stop(); });

const make = (path: string, o: Partial<Parameters<typeof createEvm>[0]> = {}): EvmConnector => createEvm({ network: 'evm-local', rpc: nodesOf(chain.url), journal: `${path}/journal`, ...o });
const wei = async (address: string) => BigInt(await chain.rpc('eth_getBalance', [address, 'latest']));
const order = (seed: number, bytes = 68) => `0x${Buffer.from(noise(bytes, seed)).toString('hex')}`;
const address = () => `0x${Buffer.from(crypto.getRandomValues(new Uint8Array(20))).toString('hex')}`;
/** Counts how often it was paid in place 0, and takes nothing while place 1 is not zero. */
async function contract(closed = false): Promise<{ to: string; times(): Promise<number>; close(yes: boolean): Promise<unknown> }> {
  const to = address(), slot = (n: number) => `0x${n.toString(16).padStart(64, '0')}`, close = (yes: boolean) => chain.rpc('anvil_setStorageAt', [to, '0x1', slot(yes ? 1 : 0)]);
  await chain.rpc('anvil_setCode', [to, '0x60015415600c5760006000fd5b60005460010160005500']);
  await close(closed);
  return { to, close, times: async () => Number(await chain.rpc('eth_getStorageAt', [to, '0x0', 'latest'])) };
}
const payer = async (c: EvmConnector, amount = COIN) => { const w = await c.newWallet(); await give(chain, w.address, amount); return w; };
const mine = async (a: string) => (await everything(chain)).filter((x) => x.from === a.toLowerCase());
const input = async (tx: string) => (await chain.rpc('eth_getTransactionByHash', [tx])).input;
const failure = async (p: Promise<unknown>): Promise<CallFailed> => { const e = await p.then(() => null, (x) => x); expect(e).toBeInstanceOf(CallFailed); return e; };

for (const bytes of [68, 3_876]) test(`a contract takes the payment with ${bytes} bytes, once, however often it is asked for`, async () => {
  using d = folder();
  const c = make(d.path), w = await payer(c), x = await contract(), call = { data: order(1, bytes), gas: GAS };
  const most = await c.callCost(GAS), paid = await c.transfer(w, x.to, COIN / 2n, call);
  expect(paid.sent).toBe(COIN / 2n);
  expect(await wei(x.to)).toBe(COIN / 2n);
  expect(await input(paid.tx)).toBe(call.data);
  expect(COIN / 2n - await wei(w.address)).toBe(paid.fee);
  expect(paid.fee).toBeLessThanOrEqual(most);
  // Again, at the same time, and with a new connector: nothing new.
  expect(await Promise.all([c.transfer(w, x.to, COIN / 2n, call), c.transfer(w, x.to, COIN / 2n, { ...call, data: call.data.toUpperCase().replace('0X', '0x') })])).toEqual([paid, paid]);
  await c.close();
  const again = make(d.path);
  expect(await again.transfer(w, x.to, COIN / 2n, call)).toEqual(paid);
  // Other data or another amount is another payment.
  await again.transfer(w, x.to, 7n, call);
  await again.transfer(w, x.to, 7n, { ...call, data: order(2, bytes) });
  expect(await x.times()).toBe(3);
  expect(await mine(w.address)).toHaveLength(3);
  await again.close();
}, 60_000);

test('the same payment asked for three times at once is one payment', async () => {
  using d = folder();
  const c = make(d.path), w = await payer(c), x = await contract(), call = { data: order(3), gas: GAS };
  const all = await Promise.all([1, 2, 3].map(() => c.transfer(w, x.to, 1000n, call)));
  expect(new Set(all.map((a) => a.tx)).size).toBe(1);
  expect(await x.times()).toBe(1);
  await c.close();
}, 30_000);

test('everything but the cost of a call can be sent', async () => {
  using d = folder();
  const c = make(d.path), w = await payer(c), x = await contract(), part = COIN - await c.callCost(GAS);
  expect((await c.transfer(w, x.to, part, { data: order(4), gas: GAS })).sent).toBe(part);
  await c.close();
}, 30_000);

test('a contract that would refuse: nothing is signed, and the same one can be paid later', async () => {
  using d = folder();
  const c = make(d.path), w = await payer(c), x = await contract(true), call = { data: order(5), gas: GAS };
  expect((await failure(c.transfer(w, x.to, 1000n, call))).fee).toBe(0n);
  // Too little gas is a refusal too.
  await x.close(false);
  expect((await failure(c.transfer(w, x.to, 1000n, { ...call, gas: 30_000 }))).fee).toBe(0n);
  expect(await wei(w.address)).toBe(COIN);
  await c.transfer(w, x.to, 1000n, call);
  expect(await x.times()).toBe(1);
  await c.close();
}, 30_000);

test('mined but failed: the cost is told once, the money stays, and a new one may be made', async () => {
  using d = folder();
  const x = await contract(), gate = between(chain.url), c = make(d.path, { rpc: [gate.url] }), w = await payer(c), call = { data: order(6), gas: GAS };
  gate.rule = async (m) => { if (m === 'eth_sendRawTransaction') await x.close(true); return null; };
  const e = await failure(c.transfer(w, x.to, COIN / 2n, call));
  expect(e.fee).toBeGreaterThan(0n);
  expect(COIN - await wei(w.address)).toBe(e.fee);
  expect(await wei(x.to)).toBe(0n);
  gate.rule = async () => null;
  expect((await failure(c.transfer(w, x.to, COIN / 2n, call))).fee).toBe(0n);
  await x.close(false);
  await c.transfer(w, x.to, COIN / 2n, call);
  expect([await x.times(), (await mine(w.address)).length]).toEqual([1, 2]);
  await c.close(); gate.stop();
}, 60_000);

/** Pays in another process and ends it when `when` says so. */
async function killed(d: string, secret: Uint8Array, to: string, amount: bigint, call: { data: string; gas: number }, when: (kill: () => void) => Rule): Promise<void> {
  const gate = between(chain.url);
  let over = false;
  const worker = Bun.spawn([process.execPath, WORKER], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: { PATH: process.env.PATH, HOME: process.env.HOME, WORK: JSON.stringify({ rpc: [gate.url], journal: `${d}/journal`, secrets: [Buffer.from(secret).toString('hex')], pay: { to, amount: String(amount), call } }) } });
  gate.rule = when(() => { over = true; worker.kill('SIGKILL'); });
  await worker.exited;
  gate.stop();
  if (!over) throw new Error(`It was never killed: ${await new Response(worker.stdout).text()} ${await new Response(worker.stderr).text()}`);
}
const unsent = (kill: () => void): Rule => async (m) => { if (m !== 'eth_sendRawTransaction') return null; kill(); return 'silence'; };
const sent = (kill: () => void): Rule => async (m, _p, pass) => { if (m !== 'eth_sendRawTransaction') return null; await pass(); kill(); return 'silence'; };
for (const [name, when, lost] of [['signed, not sent', unsent, false], ['sent, before the answer', sent, false], ['sent, and the journal is gone too', sent, true]] as const) test(`killed when ${name}: the same call finds the same payment`, async () => {
  using d = folder();
  const c0 = make(`${d.path}/none`), w = await payer(c0), x = await contract(), call = { data: order(7, 2_244), gas: GAS };
  await killed(d.path, w.secret, x.to, COIN / 2n, call, when);
  if (lost) rmSync(`${d.path}/journal`, { recursive: true, force: true });
  const c = make(d.path), { tx, sent: out, fee } = await c.transfer(w, x.to, COIN / 2n, call), rows = await mine(w.address);
  expect(out).toBe(COIN / 2n);
  expect(rows.map((r) => [r.hash, r.fee])).toEqual([[tx, fee]]);
  expect([await x.times(), await wei(x.to)]).toEqual([1, COIN / 2n]);
  await c.close(); await c0.close();
}, 60_000);

test('killed when sent, and it failed: the next one is told what it cost', async () => {
  using d = folder();
  const c0 = make(`${d.path}/none`), w = await payer(c0), x = await contract(), call = { data: order(8), gas: GAS };
  await killed(d.path, w.secret, x.to, COIN / 2n, call, (kill) => async (m, _p, pass) => { if (m !== 'eth_sendRawTransaction') return null; await x.close(true); await pass(); kill(); return 'silence'; });
  const c = make(d.path), e = await failure(c.transfer(w, x.to, COIN / 2n, call));
  expect(e.fee).toBeGreaterThan(0n);
  expect(COIN - await wei(w.address)).toBe(e.fee);
  await c.close(); await c0.close();
}, 60_000);

test('the price rises after it was signed: the fee is raised, and the data, the amount and the gas stay', async () => {
  using d = folder();
  const own = await startChain({ port: 18962, blockTime: 0 });
  try {
    const c = make(d.path, { rpc: nodesOf(own.url), change: { stuckMs: 600 } }), w = await c.newWallet(), to = address(), call = { data: order(9, 3_000), gas: GAS };
    await give(own, w.address, COIN);
    await own.rpc('anvil_setCode', [to, '0x60015415600c5760006000fd5b60005460010160005500']);
    await own.rpc('anvil_mine', ['0x3']);
    const going = c.transfer(w, to, COIN / 2n, call), lines = () => { try { return readFileSync(`${d.path}/journal/31337/${w.address.toLowerCase()}.log`, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((l) => l.e === 'try'); } catch { return []; } };
    while (lines().length < 3) await Bun.sleep(50);
    const mining = setInterval(() => void own.rpc('anvil_mine', ['0x1']).catch(() => {}), 200);
    try {
      const paid = await going, rows = (await everything(own)).filter((r) => r.from === w.address.toLowerCase()), t = await own.rpc('eth_getTransactionByHash', [paid.tx]);
      expect(rows).toHaveLength(1);
      expect([paid.sent, BigInt(t.value), t.input, Number(t.gas)]).toEqual([COIN / 2n, COIN / 2n, call.data, GAS]);
      expect(Number(await own.rpc('eth_getStorageAt', [to, '0x0', 'latest']))).toBe(1);
      const tries = lines();
      for (let n = 1; n < tries.length; n++) expect(BigInt(tries[n].a.maxFee) * 10n).toBeGreaterThanOrEqual(BigInt(tries[n - 1].a.maxFee) * 11n);
    } finally { clearInterval(mining); }
    await c.close();
  } finally { await own.stop(); }
}, 60_000);

test('too little money asks for it and signs nothing. Once it is signed, it waits and never asks', async () => {
  using d = folder();
  const own = await startChain({ port: 18963, blockTime: 0 });
  try {
    const c = make(d.path, { rpc: nodesOf(own.url), change: { stuckMs: 400 } }), w = await c.newWallet(), to = address(), call = { data: order(10), gas: GAS }, lack = await c.callCost(GAS) + 1000n;
    await own.rpc('anvil_setCode', [to, '0x60015415600c5760006000fd5b60005460010160005500']);
    await give(own, w.address, 1000n);
    await own.rpc('anvil_mine', ['0x3']);
    await expect(c.transfer(w, to, 1000n, call)).rejects.toBeInstanceOf(NeedsMoney);
    expect(Number(await own.rpc('eth_getTransactionCount', [w.address, 'pending']))).toBe(0);
    await give(own, w.address, lack);
    await own.rpc('anvil_mine', ['0x1']);
    // Nothing is mined, and there is no money for a higher fee.
    const going = c.transfer(w, to, 1000n, call);
    expect(await Promise.race([going, Bun.sleep(4_000).then(() => 'it waits')])).toBe('it waits' as never);
    const mining = setInterval(() => void own.rpc('anvil_mine', ['0x1']).catch(() => {}), 200);
    try { expect((await going).sent).toBe(1000n); } finally { clearInterval(mining); }
    expect(Number(await own.rpc('eth_getTransactionCount', [w.address, 'latest']))).toBe(1);
    await c.close();
  } finally { await own.stop(); }
}, 60_000);

const lies: [string, Rule][] = [
  ['it would fail', async (m) => (m === 'eth_estimateGas' ? { error: { code: 3, message: 'execution reverted' } } : null)],
  ['it landed and failed', async (m, _p, pass) => { if (m !== 'eth_getTransactionReceipt') return null; const a = await pass(); return a.result ? { result: { ...a.result, status: '0x0' } } : a; }],
  ['it is nowhere', async (m) => (m === 'eth_getTransactionReceipt' ? { result: null } : null)],
];
for (const [what, lie] of lies) for (const place of ['first', 'last']) test(`one of three nodes, the ${place} one, says that ${what}: paid once and reported as paid`, async () => {
  using d = folder();
  const liar = between(chain.url, lie), others = [between(chain.url), between(chain.url)], rpc = others.map((o) => o.url);
  if (place === 'first') rpc.unshift(liar.url); else rpc.push(liar.url);
  const c = make(d.path, { rpc }), w = await payer(c), x = await contract();
  const { tx, fee } = await c.transfer(w, x.to, COIN / 2n, { data: order(11), gas: GAS });
  expect((await mine(w.address)).map((r) => [r.hash, r.fee, r.ok])).toEqual([[tx, fee, true]]);
  expect(await x.times()).toBe(1);
  await c.close(); for (const n of [liar, ...others]) n.stop();
}, 60_000);

test('one of three nodes says that it went well, and it failed: told as failed', async () => {
  using d = folder();
  const x = await contract(), close: Rule = async (m) => { if (m === 'eth_sendRawTransaction') await x.close(true); return null; };
  const liar = between(chain.url, async (m, _p, pass) => { if (m !== 'eth_getTransactionReceipt') return close(m, _p, pass); const a = await pass(); return a.result ? { result: { ...a.result, status: '0x1' } } : a; }), others = [between(chain.url, close), between(chain.url, close)];
  const c = make(d.path, { rpc: [liar.url, ...others.map((o) => o.url)] }), w = await payer(c), e = await failure(c.transfer(w, x.to, COIN / 2n, { data: order(12), gas: GAS }));
  expect(COIN - await wei(w.address)).toBe(e.fee);
  await c.close(); for (const n of [liar, ...others]) n.stop();
}, 60_000);

test('two nodes, and only one says that it would fail: nothing is signed and nothing is called over', async () => {
  using d = folder();
  const liar = between(chain.url, lies[0]![1]), other = between(chain.url), c = make(d.path, { rpc: [liar.url, other.url] }), w = await payer(c), x = await contract(), call = { data: order(13), gas: GAS };
  const e = await c.transfer(w, x.to, 1000n, call).then(() => null, (r) => r);
  expect(e).toBeInstanceOf(Error);
  expect(e).not.toBeInstanceOf(CallFailed);
  expect(await wei(w.address)).toBe(COIN);
  liar.rule = async () => null;
  await c.transfer(w, x.to, 1000n, call);
  expect(await x.times()).toBe(1);
  await c.close(); liar.stop(); other.stop();
}, 60_000);

test('a plain payment and a call to the same place are never mixed up, and bad ones are refused', async () => {
  using d = folder();
  const c = make(d.path), w = await payer(c), x = await contract(), call = { data: order(14), gas: GAS };
  const [a, b] = await Promise.all([c.transfer(w, x.to, 1000n), c.transfer(w, x.to, 1000n, call)]);
  expect(a.tx).not.toBe(b.tx);
  expect([await input(a.tx), await input(b.tx)]).toEqual(['0x', call.data]);
  await expect(c.transfer(w, x.to, 'all', call)).rejects.toThrow('exact amount');
  for (const data of ['', '0x', '0x1', 'ab', '0xzz']) await expect(c.transfer(w, x.to, 1n, { data, gas: GAS })).rejects.toThrow('not readable');
  for (const gas of [0, 999, 1.5, NaN, 10_000_001]) await expect(c.transfer(w, x.to, 1n, { ...call, gas })).rejects.toThrow('amount of gas');
  expect(hex((await mine(w.address)).length)).toBe('0x2');
  await c.close();
}, 30_000);
