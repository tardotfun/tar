import { afterAll, beforeAll, expect, test } from 'bun:test';
import { readFileSync, rmSync } from 'node:fs';
import { keccak256 } from 'viem';
import { createEvm } from '../src/chains/evm';
import * as f from '../src/format';
import { between, COIN, counted, everything, folder, give, nodesOf, noise, save, startChain, type Chain, type Rule } from './evm-chain';

const WORKER = new URL('./evm-worker.ts', import.meta.url).pathname, SIZE = 1_000_000, PIECE = 60_000;
const hexOf = (b: Uint8Array): string => Buffer.from(b).toString('hex');
let chain: Chain;
beforeAll(async () => { chain = await startChain({ port: 18546, blockTime: 0.5 }); });
afterAll(async () => { await chain.stop(); });

/** Starts a save in another process, kills it when `when` says so, continues it here, and counts what was paid. */
async function crash(when: (kill: () => void) => Rule, { loseJournal = false, writers = 2 } = {}): Promise<void> {
  using d = folder();
  const c0 = createEvm({ network: 'evm-local', rpc: nodesOf(chain.url), journal: `${d.path}/none` });
  const wallets = await Promise.all(Array.from({ length: writers }, () => c0.newWallet())), item = f.newItemNumber(), journal = `${d.path}/journal`;
  for (const w of wallets) await give(chain, w.address, COIN);
  const start = Number(await chain.rpc('eth_blockNumber'));
  let killed = false;
  const gate = between(chain.url);
  const worker = Bun.spawn([process.execPath, WORKER], {
    stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
    env: { PATH: process.env.PATH, HOME: process.env.HOME, WORK: JSON.stringify({ rpc: process.env.MANY ? [gate.url, ...nodesOf(chain.url).slice(1)] : [gate.url], journal, dir: `${d.path}/save`, secrets: wallets.map((w) => hexOf(w.secret)), item: hexOf(item), bytes: SIZE, piece: PIECE }) },
  });
  gate.rule = when(() => { killed = true; worker.kill('SIGKILL'); });
  await worker.exited;
  gate.stop();
  if (!killed) throw new Error(`It was never killed: ${await new Response(worker.stdout).text()} ${await new Response(worker.stderr).text()}`);
  if (loseJournal) rmSync(journal, { recursive: true, force: true });

  const c = createEvm({ network: 'evm-local', rpc: nodesOf(chain.url), journal });
  try {
    const s = await save({ c, wallets, data: noise(SIZE), dir: `${d.path}/save`, item, piece: PIECE });
    const ours = new Set(wallets.map((w) => w.address.toLowerCase())), rows = (await everything(chain)).filter((r) => r.block > start && ours.has(r.from));
    const times = counted(rows), pieces = Math.ceil(SIZE / PIECE);
    expect([...times.values()].every((n) => n === 1)).toBe(true);
    expect(times.size).toBe(pieces + 3);
    expect(rows.every((r) => r.ok)).toBe(true);
    // Every unit that left the wallets was reported.
    let left = 0n;
    for (const w of wallets) left += BigInt(await chain.rpc('eth_getBalance', [w.address, 'latest']));
    const empty = rows.filter((r) => !r.kind).reduce((a, r) => a + r.fee, 0n);
    expect(BigInt(writers) * COIN - left).toBe(s.spent + empty);
    await f.rebuild(c, s.id, `${d.path}/back`);
    expect(Buffer.compare(readFileSync(`${d.path}/back`), noise(SIZE))).toBe(0);
  } finally { await c.close(); }
}
const nth = (method: string, n: number, act: (pass: () => Promise<any>, kill: () => void, params: any[]) => Promise<Awaited<ReturnType<Rule>>>) => (kill: () => void): Rule => {
  let count = 0, dead = false;
  return async (m, p, pass) => {
    if (dead) return 'silence';
    if (m !== method || ++count !== n) return null;
    dead = true;
    return act(pass, kill, p);
  };
};
const beforeSending = nth('eth_sendRawTransaction', 7, async (_pass, kill) => { kill(); return 'silence'; });
const afterSending = nth('eth_sendRawTransaction', 7, async (pass, kill) => { await pass(); kill(); return 'silence'; });
const whenMined = (kill: () => void): Rule => {
  let mined = 0;
  return async (m, _p, pass) => {
    if (m !== 'eth_getTransactionReceipt') return null;
    const answer = await pass();
    if (answer.result && ++mined === 5) { kill(); return 'silence'; }
    return answer;
  };
};

test('killed when signed and written down, but not sent', () => crash(beforeSending), 60_000);
test('killed when sent, before the answer', () => crash(afterSending), 60_000);
test('killed when some records are in a block, but not final', () => crash(whenMined), 60_000);
test('killed with the index half done', () => crash(nth('eth_sendRawTransaction', 19, async (pass, kill) => { await pass(); kill(); return 'silence'; })), 60_000);
test('killed when sent, and the journal is gone too', () => crash(afterSending, { loseJournal: true }), 60_000);
test('killed when signed, not sent, and the journal is gone too', () => crash(beforeSending, { loseJournal: true, writers: 1 }), 60_000);

for (const amount of ['all', String(COIN / 4n)]) test(`a payment is made once, killed after sending it: ${amount === 'all' ? 'all' : 'a part'}`, async () => {
  for (const loseJournal of [false, true]) {
    using d = folder();
    const c = createEvm({ network: 'evm-local', rpc: nodesOf(chain.url), journal: `${d.path}/journal` }), from = await c.newWallet(), to = await c.newWallet();
    await give(chain, from.address, COIN);
    const gate = between(chain.url), worker = Bun.spawn([process.execPath, WORKER], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore', env: { PATH: process.env.PATH, HOME: process.env.HOME, WORK: JSON.stringify({ rpc: process.env.MANY ? [gate.url, ...nodesOf(chain.url).slice(1)] : [gate.url], journal: `${d.path}/journal`, secrets: [hexOf(from.secret)], pay: { to: to.address, amount } }) } });
    let tx = '';
    gate.rule = nth('eth_sendRawTransaction', 1, async (pass, kill, [raw]) => { tx = keccak256(raw); await pass(); kill(); return 'silence'; })(() => worker.kill('SIGKILL'));
    await worker.exited;
    gate.stop();
    if (loseJournal) rmSync(`${d.path}/journal`, { recursive: true, force: true });
    const paid = await c.transfer(from, to.address, amount === 'all' ? 'all' : BigInt(amount));
    expect(paid.tx).toBe(tx);
    expect(await c.balance(to.address)).toEqual({ final: paid.sent, pending: 0n });
    expect(await chain.rpc('eth_getTransactionCount', [from.address, 'latest'])).toBe('0x1');
    if (amount === 'all') expect((await c.balance(from.address)).final).toBe(0n);
    else expect((await c.balance(from.address)).final).toBe(COIN - paid.sent - paid.fee);
    await c.close();
  }
}, 60_000);
