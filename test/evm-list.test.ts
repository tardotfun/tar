// What lies on the disk beside a wallet decides nothing by itself. A payment goes on with a higher fee only as this wallet signed it, and up to the limit of the caller.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { appendFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { keccak256, parseTransaction, serializeTransaction, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { createEvm, type EvmConnector } from '../src/chains/evm';
import { Changed } from '../src/chains/list';
import { NeedsMoney, OverLimit } from '../src/connector';
import { between, COIN, everything, folder, give, hex, noise, startChain, type Chain } from './evm-chain';

let chain: Chain;
beforeAll(async () => { chain = await startChain({ port: 18967, blockTime: 0.25 }); });
afterAll(async () => { await chain.stop(); });

const make = (path: string, o: Partial<Parameters<typeof createEvm>[0]> = {}): EvmConnector => createEvm({ network: 'evm-local', rpc: [chain.url], journal: path, change: { stuckMs: 1_000, pollMs: 50 }, ...o });
const wei = async (address: string) => BigInt(await chain.rpc('eth_getBalance', [address, 'latest']));
const mine = async (a: string) => (await everything(chain)).filter((x) => x.from === a.toLowerCase());
let seed = 40;
async function wallet(): Promise<{ address: string; secret: Uint8Array; account: ReturnType<typeof privateKeyToAccount> }> {
  const secret = noise(32, seed++), account = privateKeyToAccount(`0x${Buffer.from(secret).toString('hex')}`);
  await give(chain, account.address, COIN);
  return { address: account.address, secret, account };
}
const fields = { type: 'eip1559', gas: 21_000n, maxFeePerGas: 1_000_000_000n, maxPriorityFeePerGas: 1n } as const;
/** Writes a line as the connector would, with these bytes beside it. */
function line(path: string, address: string, n: number, raw: Hex, w: object, more: object = {}): void {
  const own = `${path}/31337/${address.toLowerCase()}`, tx = keccak256(raw), t = parseTransaction(raw);
  mkdirSync(own, { recursive: true });
  writeFileSync(`${own}/${n}-${tx.slice(2, 18)}`, Buffer.from(raw.slice(2), 'hex'));
  appendFileSync(`${own}.log`, `${JSON.stringify({ n, e: 'try', w, a: { tx, gas: String(t.gas), maxFee: String(t.maxFeePerGas), tip: '1', value: String(t.value), extra: '0', blank: 'false', ...more } })}\n`);
}

test('a payment in the list that this wallet did not sign is never signed', async () => {
  const thief = (await wallet()).account, value = COIN / 2n, other = (await wallet()).account;
  for (const kind of ['no signature', 'the signature of another wallet', 'signed for another number', 'signed for another chain'] as const) {
    using d = folder();
    const w = await wallet(), friend = (await wallet()).address, to = thief.address, had = await wei(to), plain = { ...fields, chainId: kind.endsWith('chain') ? 5 : 31337, nonce: kind.endsWith('number') ? 7 : 0, to, value };
    const raw = kind === 'no signature' ? serializeTransaction(plain) : await (kind.endsWith('wallet') ? other : w.account).signTransaction(plain);
    line(d.path, w.address, 0, raw, { t: 'move', to: to.toLowerCase(), amount: String(value) });
    const c = make(d.path);
    const paid = await c.transfer(w, friend, 1000n);
    await c.close();
    expect([kind, paid.sent, await wei(to) - had]).toEqual([kind, 1000n, 0n]);
    expect([kind, (await mine(w.address)).filter((t) => t.to?.toLowerCase() === to.toLowerCase()).length]).toEqual([kind, 0]);
  }
}, 120_000);

test('what the line says about a payment changes nothing in it', async () => {
  const thief = (await wallet()).address;
  // Really signed by this wallet: a small amount to a friend, with a fee that no block takes. The line names another place, more money and a higher fee.
  for (const [what, work, more] of [['another place', { to: thief.toLowerCase(), amount: String(COIN / 2n) }, { value: String(COIN / 2n) }], ['everything', { amount: 'all' }, { extra: String(COIN / 2n) }]] as const) {
    using d = folder();
    const w = await wallet(), friend = (await wallet()).address, had = await wei(friend), raw = await w.account.signTransaction({ ...fields, maxFeePerGas: 2n, chainId: 31337, nonce: 0, to: friend as Hex, value: 1000n });
    line(d.path, w.address, 0, raw, { t: 'move', to: friend.toLowerCase(), ...work }, more);
    const c = make(d.path);
    // It is the payment that was asked for before, so it is finished and not made again. When it cannot pay its fee any more, nothing at all is sent.
    const paid = await Promise.race([c.transfer(w, friend, what === 'everything' ? 'all' : 1000n), Bun.sleep(8_000).then(() => null)]);
    await c.close();
    expect([what, await wei(thief), paid === null || paid.sent <= 1000n, await wei(friend) - had <= 1000n]).toEqual([what, COIN, true, true]);
  }
}, 120_000);

test('beside the list only what this program put there is taken away', async () => {
  using d = folder();
  const w = await wallet(), own = `${d.path}/31337/${w.address.toLowerCase()}`, names = ['letter.txt', 'thesis.doc', '7', '12-notes.txt', '0-0123456789ABCDEF', 'x0-0123456789abcdef'];
  mkdirSync(own, { recursive: true });
  for (const name of [...names, '3-0123456789abcdef']) writeFileSync(`${own}/${name}`, 'mine');
  const c = make(d.path);
  await c.landed([w.address], new Uint8Array(16));
  await c.close();
  expect(readdirSync(own).sort()).toEqual([...names].sort());
}, 30_000);

test('with a seal it goes on with its own list, and another line stops it before anything is signed', async () => {
  using d = folder();
  const seal = noise(32, 3), w = await wallet(), friend = (await wallet()).address, a = make(d.path, { seal }), first = await a.transfer(w, friend, 500n);
  await a.close();
  const b = make(d.path, { seal });
  expect((await b.transfer(w, friend, 600n)).sent).toBe(600n);
  await b.close();
  const log = `${d.path}/31337/${w.address.toLowerCase()}.log`, right = readFileSync(log), count = (await mine(w.address)).length;
  appendFileSync(log, `${JSON.stringify({ n: 2, e: 'found', w: { t: 'other' }, a: { tx: first.tx, gas: '0', maxFee: '0', tip: '0', value: '0', extra: '0', blank: 'false' } })}\n`);
  const c = make(d.path, { seal });
  expect(await c.transfer(w, friend, 700n).catch((e) => e)).toBeInstanceOf(Changed);
  await c.close();
  expect((await mine(w.address)).length).toBe(count);
  writeFileSync(log, right);
  const e = make(d.path, { seal });
  expect((await e.transfer(w, friend, 700n)).sent).toBe(700n);
  // Without the key nobody can go on with it, and it says nothing else either.
  await e.close();
}, 60_000);

test('a payment stays below the limit of the caller, at first and when its fee is raised', async () => {
  using d = folder();
  const w = await wallet(), friend = (await wallet()).address, item = new Uint8Array(16);
  let left = 0n;
  // Holds back what was signed, so that the price can rise before it lands.
  let hold = false;
  const door = between(chain.url, async (method) => (hold && method === 'eth_sendRawTransaction' ? { error: { code: -32000, message: 'max fee per gas less than block base fee' } } : null));
  const c: EvmConnector = make(d.path, { rpc: [door.url], left: () => left - c.costs([w.address], item).all });
  let first = 0n;
  for (const amount of ['all', 1000n] as const) {
    const e = await c.transfer(w, friend, amount).catch((x) => x);
    expect([e instanceof OverLimit, e instanceof NeedsMoney]).toEqual([true, true]);
    first = e.needed;
  }
  expect([(await mine(w.address)).length, c.costs([w.address], item).all]).toEqual([0, 0n]);
  // Enough for the first fee and for some higher ones.
  left = first * 3n / 2n;
  hold = true;
  expect(await c.transfer(w, friend, 1000n).catch((x) => x)).toBeInstanceOf(OverLimit);
  expect(c.costs([w.address], item).all).toBeLessThanOrEqual(left);
  expect(c.costs([w.address], item).all).toBeGreaterThan(first);
  // With a higher limit the same payment goes on.
  left = COIN / 10n; hold = false;
  const paid = await c.transfer(w, friend, 1000n);
  expect([paid.sent, await wei(w.address)]).toEqual([1000n, COIN - 1000n - paid.fee]);
  expect(c.costs([w.address], item)).toEqual({ all: paid.fee, other: paid.fee });
  await c.close();
  // The same after a restart, from the disk and without a node.
  const later = make(d.path, { rpc: ['http://127.0.0.1:9'] });
  expect(later.costs([w.address], item)).toEqual({ all: paid.fee, other: paid.fee });
  await later.close();
  door.stop();
}, 120_000);
