// Networks change what a transaction costs. These are the prices of Ethereum Sepolia on 1 January 2027: a payment can cost less than 21,000 gas, one to another
// wallet costs more than one to oneself, one that carries money costs more than an empty one, and a wallet that is new costs ten times as much.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { parseTransaction, recoverTransactionAddress, type Hex } from 'viem';
import { NeedsMoney, type Landed, type RecordBytes, type Wallet } from '../src/connector';
import { createEvm, type EvmConnector } from '../src/chains/evm';
import * as f from '../src/format';
import { between, COIN, everything, folder, give, hex, list, noise, startChain, type Chain, type Rule } from './evm-chain';

const PORT = 18561;
let chain: Chain;
beforeAll(async () => { chain = await startChain({ port: PORT }); }, 30_000);
afterAll(async () => { await chain?.stop(); });

interface Ask { from: string; to: string; value?: string; data?: string; gas?: string }
/** `more` lifts everything to what the local chain itself takes, so that real transactions go through as well. */
async function cost({ from, to, value = '0x0', data = '0x' }: Ask, more: bigint): Promise<bigint> {
  const other = from.toLowerCase() !== to.toLowerCase(), money = other && BigInt(value) > 0n;
  const fresh = money && BigInt(await chain.rpc('eth_getBalance', [to, 'latest'])) === 0n && BigInt(await chain.rpc('eth_getTransactionCount', [to, 'latest'])) === 0n;
  return more + 12_000n + (other ? 3_000n : 0n) + (money ? 6_000n : 0n) + (fresh ? 183_600n : 0n) + 64n * BigInt((data.length - 2) / 2);
}
/** A node that charges these prices, answers a little too much like real ones, and refuses whatever brings too little. */
function door(more = 0n, first: Rule = async () => null): { url: string; refused: string[]; sent: { gas: bigint; needs: bigint }[]; stop(): void } {
  const me = { url: '', refused: [] as string[], sent: [] as { gas: bigint; needs: bigint }[], stop: () => gate.stop() };
  const gate = between(chain.url, async (method, params, pass) => {
    const other = await first(method, params, pass);
    if (other) return other;
    if (method === 'eth_estimateGas') { const n = await cost(params[0], more); return { result: hex(params[0].data ? (n * 1_014n) / 1_000n : n) }; }
    if (method === 'eth_call' && params[0].gas) return BigInt(params[0].gas) >= await cost(params[0], more) ? { result: '0x' } : { error: { code: -32000, message: 'intrinsic gas too low' } };
    if (method === 'eth_sendRawTransaction') {
      const t = parseTransaction(params[0] as Hex), from = await recoverTransactionAddress({ serializedTransaction: params[0] }), needs = await cost({ from, to: t.to!, value: hex(t.value ?? 0n), data: t.data ?? '0x' }, more);
      me.sent.push({ gas: t.gas!, needs });
      if (t.gas! < needs) { me.refused.push(`${t.gas} instead of ${needs}`); return { error: { code: -32000, message: 'intrinsic gas too low' } }; }
    }
    return null;
  });
  me.url = gate.url;
  return me;
}
const make = (path: string, rpc: string[]): EvmConnector => createEvm({ network: 'evm-local', rpc, journal: path });
const rich = async (c: EvmConnector, n: number): Promise<Wallet[]> => { const all: Wallet[] = []; for (let i = 0; i < n; i++) { const w = await c.newWallet(); await give(chain, w.address, COIN); all.push(w); } return all; };

for (const nodes of [1, 3]) test(`the prices are read, with ${nodes} node${nodes > 1 ? 's, and one of them still counts the old way' : ''}`, async () => {
  using d = folder();
  const gates = Array.from({ length: nodes }, (_, i) => door(0n, async (m, p) => (i === 1 && m === 'eth_estimateGas' ? { result: hex(21_000n + 40n * BigInt(((p[0].data ?? '0x').length - 2) / 2)) } : null)));
  try {
    const c = make(d.path, gates.map((g) => g.url)), rates = await c.rates(), { fees, engine } = c as any, price = await fees.now(), each = price.base + price.tip;
    // Never less than it takes to another wallet, for no size, and hardly more.
    for (const bytes of [26, 27, 40, 64, 99, 100, 101, 1_000, 60_000, 125_000]) {
      const needs = 15_000n + 64n * BigInt(bytes), gas = engine.gasFor(bytes) as bigint;
      expect(gas).toBeGreaterThanOrEqual(needs);
      expect(gas).toBeLessThan(needs + (bytes < 100 ? 64n * BigInt(100 - bytes) : 0n) + needs / 100n + 20n);
      // The price is for what it really uses.
      const used = rates.recordCost(bytes - 25) / each;
      expect(used).toBeGreaterThanOrEqual(needs - 5n);
      expect(used).toBeLessThan(needs + needs / 100n + 20n);
    }
    expect(rates.fixedCost).toBe(204_600n * (await fees.offer()).maxFee);
    // A wallet with nothing in it says what a payment takes.
    const e = await c.transfer(await c.newWallet(), (await c.newWallet()).address, 'all').catch((x) => x);
    expect(e).toBeInstanceOf(NeedsMoney);
    expect(e.needed).toBe(15_000n * (await fees.offer()).maxFee);
    expect(await c.callCost(18_000)).toBeGreaterThan(0n);
    await expect(c.callCost(0)).rejects.toThrow('no usable amount of gas');
    await c.close();
  } finally { for (const g of gates) g.stop(); }
}, 30_000);

for (const nodes of [1, 3]) test(`records of two wallets, and payments to old and new wallets, all bring enough gas, with ${nodes} node${nodes > 1 ? 's' : ''}`, async () => {
  using d = folder();
  const gates = Array.from({ length: nodes }, () => door(10_000n));
  try {
    const c = make(d.path, gates.map((g) => g.url)), wallets = await rich(c, 2), item = f.newItemNumber(), landed: Landed[] = [], old = (await rich(c, 1))[0]!, fresh = await c.newWallet();
    const records: RecordBytes[] = [3, 30_000, 30_000, 30_000, 30_000, 30_000].map((size, n) => f.encodeRecord(2, item, n, noise(size, n + 1)));
    await c.send(list(records), { wallets, budget: () => 10n ** 30n, onLanded: (l) => { landed.push(l); } });
    expect(landed).toHaveLength(6);
    const writers = new Set((await everything(chain)).filter((t) => t.kind === 2 && landed.some((l) => l.tx === t.hash)).map((t) => t.from));
    expect(writers.size).toBe(2);
    const before = BigInt(await chain.rpc('eth_getBalance', [wallets[0]!.address, 'latest']));
    const some = await c.transfer(wallets[0]!, old.address, 5n), all = await c.transfer(wallets[0]!, fresh.address, 'all');
    expect(some.sent).toBe(5n);
    expect(BigInt(await chain.rpc('eth_getBalance', [fresh.address, 'latest']))).toBe(all.sent);
    expect(before - all.sent).toBeLessThan(260_000n * 200n * 10n ** 9n);
    const home = await c.transfer(wallets[1]!, old.address, 'all');
    expect(BigInt(await chain.rpc('eth_getBalance', [old.address, 'latest']))).toBe(COIN + 5n + home.sent);
    // Nothing was sent that a node had to turn down.
    for (const g of gates) { expect(g.refused).toEqual([]); expect(g.sent.length).toBeGreaterThan(0); }
    await c.close();
  } finally { for (const g of gates) g.stop(); }
}, 60_000);

test('nodes that cannot be asked about a made-up wallet: the price of a usual payment is used', async () => {
  using d = folder();
  const gate = door(0n, async (m, p) => (m === 'eth_estimateGas' && p[2] ? { error: { code: -32602, message: 'too many arguments' } } : null));
  try {
    const c = make(d.path, [gate.url]);
    expect((await c.rates()).fixedCost).toBe(15_000n * (await (c as any).fees.offer()).maxFee);
    await c.close();
  } finally { gate.stop(); }
}, 30_000);

test('only one of two nodes can be asked about it: that one is heard, within a limit', async () => {
  for (const [says, gas] of [[null, 204_600n], [hex(10n ** 7n), 15_000n], [hex(1_500n), 15_000n]] as const) {
    using d = folder();
    const gates = [door(0n, async (m, p) => (m === 'eth_estimateGas' && p[2] ? { error: { code: 12, message: 'not possible here' } } : null)), door(0n, async (m, p) => (m === 'eth_estimateGas' && p[2] && says ? { result: says } : null))];
    try {
      const c = make(d.path, gates.map((g) => g.url));
      expect((await c.rates()).fixedCost).toBe(gas * (await (c as any).fees.offer()).maxFee);
      await c.close();
    } finally { for (const g of gates) g.stop(); }
  }
}, 30_000);

test('a node that stays silent about blocks for a moment does not stop the prices', async () => {
  using d = folder();
  let times = 0;
  const gate = door(0n, async (m, p) => (m === 'eth_getBlockByNumber' && p[0] === 'finalized' && times++ < 2 ? { error: { code: -32005, message: 'rate limit exceeded' } } : null));
  try { const c = make(d.path, [gate.url]); expect((await c.rates()).finalSeconds).toBeGreaterThan(0); await c.close(); } finally { gate.stop(); }
}, 30_000);

test('an answer that makes no sense is no price', async () => {
  using d = folder();
  for (const gas of [0n, 999n, 10n ** 9n]) {
    const gate = door(0n, async (m) => (m === 'eth_estimateGas' ? { result: hex(gas) } : null));
    try { const c = make(d.path, [gate.url]); await expect(c.rates()).rejects.toThrow('makes no sense'); await c.close(); } finally { gate.stop(); }
  }
}, 30_000);
