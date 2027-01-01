// Everything that goes wrong on purpose. In each case the money must add up to the satoshi at the end.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { cpSync, rmSync } from 'node:fs';
import { NeedsMoney, type Landed, type RecordBytes, type Wallet } from '../src/connector';
import type { BitcoinConnector } from '../src/chains/bitcoin/index';
import { decodeTx, idOf } from '../src/chains/bitcoin/tx';
import { encodeRecord } from '../src/format/record';
import { LocalChain, program, temporary, wait } from './bitcoin-local';

const COIN = 100_000_000n, PLENTY = () => 10n * COIN;
const bytes = (n: number) => new Uint8Array(randomBytes(n)), unhex = (s: string) => Uint8Array.from(Buffer.from(s, 'hex'));
const fees = (l: Landed[]) => l.reduce((n, x) => n + x.fee, 0n);
const isEntry = (raw: string) => decodeTx(unhex(raw)).ins[0]!.witness.length === 3;

describe.skipIf(!program)('trouble', () => {
  let chain: LocalChain;
  const open: BitcoinConnector[] = [], folders: string[] = [];
  const connect = (...a: Parameters<LocalChain['connector']>) => { const c = chain.connector(...a); open.push(c); return c; };
  const folder = () => { const f = temporary('logs'); folders.push(f); return f; };
  const until = async (what: () => boolean | Promise<boolean>, ms = 20_000) => { for (const end = Date.now() + ms; !(await what());) { if (Date.now() > end) throw new Error(`Waited too long for: ${what}`); await wait(20); } };
  beforeAll(async () => { chain = await LocalChain.start(18453); }, 60_000);
  afterAll(async () => {
    const start = Date.now();
    for (const c of open) await c.close();
    const closed = Date.now();
    // Closing must never hang, whatever was going on.
    expect(closed - start).toBeLessThan(5_000);
    await chain?.stop();
    if (process.env.TIMES) console.log(`closing ${closed - start} ms, stopping the node ${Date.now() - closed} ms`);
    for (const f of folders) rmSync(f, { recursive: true, force: true });
  }, 60_000);

  const records = (item: Uint8Array, n: number, size = 2000): RecordBytes[] => Array.from({ length: n }, (_, i) => encodeRecord(2, item, i, bytes(size)));
  /** Refunds everything and compares with what was paid in and reported. */
  async function settle(c: BitcoinConnector, w: Wallet, given: bigint, spent: bigint) {
    const home = await c.newWallet(), back = await chain.mining(c.transfer(w, home.address, 'all'));
    expect(given - back.sent - back.fee).toBe(spent);
    expect((await c.balance(home.address)).final).toBe(back.sent);
    return back;
  }
  /** A node whose price the test decides, and that remembers every transaction it was given. */
  function market(rate: number) {
    const m = { rate, sent: [] as string[], node: undefined as any, offline: false };
    m.node = chain.through(async (method, [raw], ask) => {
      if (method === 'estimatesmartfee') return { result: { feerate: m.rate / 1e5, blocks: 2 }, error: null };
      if (method !== 'sendrawtransaction') return ask();
      if (m.offline) return null;
      // Counted once the node has dealt with it, so that a test never looks at the waiting ones too early.
      const answer = await ask();
      m.sent.push(raw);
      return answer;
    });
    return m;
  }

  test('raises a stuck fee, and carries on when the old version lands after all', async () => {
    const m = market(1), c = connect(folder(), { nodes: [m.node] }), w = await c.newWallet(), item = bytes(16), landed: Landed[] = [];
    await chain.give(w.address, COIN);
    const work = c.send(records(item, 3), { wallets: [w], budget: () => PLENTY() - fees(landed), onLanded: (l) => { landed.push(l); } });
    await until(() => m.sent.length === 1);
    m.rate = 6; await chain.only();
    await until(() => m.sent.length === 2);
    const [first, second] = m.sent.map((r) => decodeTx(unhex(r)));
    expect(second!.ins.map((i) => i.tx)).toEqual(first!.ins.map((i) => i.tx));
    expect(second!.outs.slice(0, 3)).toEqual(first!.outs.slice(0, 3));
    expect(await chain.pool()).toEqual([idOf(second!)]);
    // A miner had the cheap one.
    await chain.only(m.sent[0]!);
    const entries = () => m.sent.filter(isEntry);
    // The prepared amounts were made for a price of 1. At 6 the change has to help, one entry after the other.
    await until(() => entries().length === 1);
    expect(entries().every((r) => decodeTx(unhex(r)).ins[0]!.tx === idOf(first!))).toBe(true);
    m.rate = 40; await chain.only();
    await until(() => entries().length === 2);
    const [old, raised] = entries() as [string, string];
    expect(decodeTx(unhex(raised)).ins[0]).toMatchObject({ tx: decodeTx(unhex(old)).ins[0]!.tx, vout: decodeTx(unhex(old)).ins[0]!.vout });
    expect(await chain.pool()).toEqual([idOf(decodeTx(unhex(raised)))]);
    await chain.only(old);
    await chain.mining(work);
    expect(landed.length).toBe(3);
    expect(landed.find((l) => l.order === 0)!.tx).toBe(idOf(decodeTx(unhex(old))));
    m.rate = 1;
    await settle(c, w, COIN, fees(landed));
  }, 60_000);

  test('goes up by itself after six blocks without a place', async () => {
    const m = market(2), c = connect(folder(), { nodes: [m.node] }), w = await c.newWallet(), landed: Landed[] = [];
    await chain.give(w.address, COIN);
    const work = c.send(records(bytes(16), 1), { wallets: [w], budget: PLENTY, onLanded: (l) => { landed.push(l); } });
    await until(() => m.sent.length === 1);
    for (let i = 0; i < 5; i++) await chain.only();
    await wait(300);
    expect(m.sent.length).toBe(1);
    await chain.only();
    await until(() => m.sent.length === 2);
    await chain.mining(work);
    await settle(c, w, COIN, fees(landed));
  }, 60_000);

  test('stops at the budget before paying, and goes on later without paying twice', async () => {
    const c = connect(folder(), { nodes: [market(1).node] }), w = await c.newWallet(), item = bytes(16), list = records(item, 6, 50_000), landed: Landed[] = [];
    await chain.give(w.address, COIN);
    let most = 100n;
    const options = { wallets: [w], done: landed, budget: () => most - fees(landed), onLanded: (l: Landed) => { landed.push(l); } };
    const refused = await c.send(list, options).then(() => null, (e) => e);
    expect(refused).toBeInstanceOf(NeedsMoney);
    expect((await chain.pool()).length).toBe(0);
    expect((await c.balance(w.address)).final).toBe(COIN);
    // One entry of this size costs about 12,700.
    most = 40_000n;
    expect(await chain.mining(c.send(list, options)).then(() => null, (e) => e)).toBeInstanceOf(NeedsMoney);
    expect(landed.length).toBe(3);
    expect(fees(landed)).toBeLessThanOrEqual(most);
    most = COIN;
    await chain.mining(c.send(list, options));
    expect(landed.map((l) => l.order).sort()).toEqual([0, 1, 2, 3, 4, 5]);
    await settle(c, w, COIN, fees(landed));
  }, 60_000);

  test('an empty wallet asks for money, and several small payments are enough', async () => {
    const c = connect(folder(), { nodes: [market(1).node] }), w = await c.newWallet(), list = records(bytes(16), 3, 50_000), landed: Landed[] = [];
    const options = { wallets: [w], done: landed, budget: PLENTY, onLanded: (l: Landed) => { landed.push(l); } };
    expect(await c.send(list, options).then(() => null, (e) => e)).toBeInstanceOf(NeedsMoney);
    for (let i = 0; i < 2; i++) await chain.give(w.address, 9_000n);
    expect(await chain.mining(c.send(list, options)).then(() => null, (e) => e)).toBeInstanceOf(NeedsMoney);
    expect(landed.length).toBe(1);
    for (let i = 0; i < 4; i++) await chain.give(w.address, 9_000n);
    await chain.mining(c.send(list, options));
    expect(landed.length).toBe(3);
    await settle(c, w, 54_000n, fees(landed));
  }, 60_000);

  test('a price that rises while entries wait stops the rest, and a lower price lets it go on', async () => {
    const m = market(1), c = connect(folder(), { nodes: [m.node] }), w = await c.newWallet(), list = records(bytes(16), 2, 100_000), landed: Landed[] = [];
    await chain.give(w.address, 60_000n);
    const options = { wallets: [w], done: landed, budget: () => 60_000n - fees(landed), onLanded: (l: Landed) => { landed.push(l); } };
    const work = c.send(list, options).then(() => null, (e) => e);
    await until(() => m.sent.length === 1);
    m.rate = 10; await chain.mine();
    expect(await work).toBeInstanceOf(NeedsMoney);
    expect(m.sent.length).toBe(1);
    m.rate = 1;
    await chain.mining(c.send(list, options));
    expect(landed.length).toBe(2);
    await settle(c, w, 60_000n, fees(landed));
  }, 60_000);

  test('money that was in a block and then is not', async () => {
    const m = market(1), c = connect(folder(), { finalBlocks: 6, nodes: [m.node] }), w = await c.newWallet(), item = bytes(16), landed: Landed[] = [];
    await chain.give(w.address, COIN);
    const [coin] = (await chain.call('scantxoutset', ['start', [`addr(${w.address})`]])).unspents, block = await chain.call('getbestblockhash');
    expect(await c.balance(w.address)).toEqual({ final: 0n, pending: COIN });
    const work = c.send(records(item, 2), { wallets: [w], budget: PLENTY, onLanded: (l) => { landed.push(l); } }).then(() => null, (e) => e);
    await chain.mine(3);
    await wait(500);
    expect(await c.balance(w.address)).toEqual({ final: 0n, pending: COIN });
    // The block disappears, and the sender replaces the payment by another one.
    await chain.call('invalidateblock', [block]);
    const { txid } = await chain.call('bumpfee', [coin.txid], 'miner');
    await chain.mine(5);
    // The node still remembers it from the dropped block, which must not count.
    expect((await chain.call('getrawtransaction', [coin.txid, 1])).confirmations).toBe(0);
    await wait(500);
    expect(m.sent.length).toBe(0);
    expect(await work).toBeInstanceOf(NeedsMoney);
    expect(await c.balance(w.address)).toEqual({ final: 0n, pending: COIN });
    // Once the new payment is final, everything works with that one.
    await chain.mine(1);
    expect(await c.balance(w.address)).toEqual({ final: COIN, pending: 0n });
    let done = false;
    const again = c.send(records(item, 2), { wallets: [w], budget: PLENTY, onLanded: (l) => { landed.push(l); } }).finally(() => { done = true; });
    await until(() => m.sent.length > 0);
    expect(decodeTx(unhex(m.sent[0]!)).ins.map((i) => i.tx)).toEqual([txid]);
    while (!done) { await chain.mine(); await wait(120); }
    await again;
    expect(landed.length).toBe(2);
    for (const l of landed) expect((await c.height()) - l.block + 1).toBeGreaterThanOrEqual(6);
  }, 60_000);

  test('a reorganised chain', async () => {
    const c = connect(folder(), { finalBlocks: 3 }), w = await c.newWallet(), item = bytes(16), landed: Landed[] = [];
    await chain.give(w.address, COIN);
    await chain.mine(3);
    const work = c.send(records(item, 2), { wallets: [w], budget: PLENTY, onLanded: (l) => { landed.push(l); } });
    await until(async () => (await chain.pool()).length === 1);
    await chain.mine();
    const from = await chain.call('getbestblockhash');
    await until(async () => (await chain.pool()).length === 2);
    await chain.mine();
    await wait(200);
    await chain.call('invalidateblock', [from]);
    expect(landed.length).toBe(0);
    // The new branch leaves everything out at first.
    for (let i = 0; i < 3; i++) await chain.only();
    for (const t of await chain.pool()) expect(await c.read(t)).toBeNull();
    await until(async () => (await chain.pool()).length === 3);
    let done = false; void work.finally(() => { done = true; });
    while (!done) { await chain.mine(); await wait(150); }
    await work;
    expect(landed.length).toBe(2);
    expect(await c.landed([w.address], item)).toEqual([...landed].sort((a, b) => a.block - b.block || a.order - b.order));
    for (const l of landed) expect((await c.read(l.tx))!.block).toBe(l.block);
    const home = await c.newWallet(), back = c.transfer(w, home.address, 'all'); done = false; void back.finally(() => { done = true; });
    while (!done) { await chain.mine(); await wait(100); }
    const b = await back;
    expect(COIN - b.sent - b.fee).toBe(fees(landed));
  }, 60_000);

  test('an entry in a dropped block is not saved, and is sent again', async () => {
    const m = market(1), c = connect(folder(), { finalBlocks: 3, nodes: [m.node] }), w = await c.newWallet(), item = bytes(16), landed: Landed[] = [];
    await chain.give(w.address, COIN);
    await chain.mine(3);
    const work = c.send(records(item, 1), { wallets: [w], budget: PLENTY, onLanded: (l) => { landed.push(l); } });
    await until(() => m.sent.length === 1);
    await chain.mine();
    await until(() => m.sent.length === 2);
    const cheap = m.sent[1]!, id = idOf(decodeTx(unhex(cheap)));
    m.rate = 9; await chain.only();
    await until(() => m.sent.length === 3);
    const better = idOf(decodeTx(unhex(m.sent[2]!)));
    // The cheap one is in a block for a moment, which throws the better one out. Then that block disappears, and the better one gets in.
    await chain.only(cheap);
    await until(async () => (await c.read(id)) !== null);
    await chain.call('invalidateblock', [await chain.call('getbestblockhash')]);
    await chain.only(m.sent[2]!);
    expect((await chain.call('getrawtransaction', [id, 1])).confirmations).toBe(0);
    expect(await c.read(id)).toBeNull();
    let done = false; void work.finally(() => { done = true; });
    while (!done) { await chain.mine(); await wait(120); }
    await work;
    expect(landed.map((l) => l.tx)).toEqual([better]);
    expect((await c.read(better))!.block).toBe(landed[0]!.block);
  }, 60_000);

  test('stopped after preparing: the amounts set aside come back', async () => {
    const c = connect(folder()), w = await c.newWallet(), stop = new AbortController();
    await chain.give(w.address, COIN);
    const work = c.send(records(bytes(16), 5, 100_000), { wallets: [w], budget: PLENTY, signal: stop.signal, onLanded: () => {} }).then(() => null, (e) => e);
    await until(async () => (await chain.pool()).length === 1);
    const [prepared] = await chain.pool(), { fees: cost } = await chain.call('getmempoolentry', [prepared]);
    stop.abort(new Error('enough'));
    expect((await work).message).toBe('enough');
    const back = await settle(c, w, COIN, BigInt(Math.round(cost.base * 1e8)));
    expect((await chain.call('getrawtransaction', [back.tx, 1])).vin.length).toBe(6);
  }, 60_000);

  test('payments after a crash are continued and never made twice', async () => {
    const logs = folder(), m = market(1), a = connect(logs, { nodes: [m.node] }), w = await a.newWallet(), to = (await a.newWallet()).address;
    await chain.give(w.address, COIN);
    // Written down, but no node ever heard of it.
    m.offline = true;
    const lost = a.transfer(w, to, 5_000n).then(() => null, (e) => e);
    await wait(800);
    await a.close();
    expect(await lost).toBeInstanceOf(Error);
    m.offline = false;
    const b = connect(logs, { nodes: [m.node] }), one = await chain.mining(b.transfer(w, to, 5_000n));
    expect(await b.balance(to)).toEqual({ final: 5_000n, pending: 0n });
    expect(m.sent.length).toBe(1);
    // Two on purpose, at the same time, are two payments. The second waits for the change of the first.
    const two = await chain.mining(Promise.all([b.transfer(w, to, 5_000n), b.transfer(w, to, 5_000n)]));
    expect(two[0]!.tx).not.toBe(two[1]!.tx);
    expect((await b.balance(to)).final).toBe(15_000n);
    // Nobody waits for this one any more when the rest is sent back.
    const gone = b.transfer(w, to, 7_000n).then(() => null, (e) => e);
    await until(async () => (await chain.pool()).length === 1);
    await b.close();
    await gone;
    const c = connect(logs), rest = await chain.call('getmempoolentry', [(await chain.pool())[0]]);
    await settle(c, w, COIN, 22_000n + one.fee + two[0]!.fee + two[1]!.fee + BigInt(Math.round(rest.fees.base * 1e8)));
    expect((await c.balance(to)).final).toBe(22_000n);
  }, 60_000);

  for (const amount of [50_000n, 'all'] as const) for (const mined of [false, true]) test(`a payment (${amount}) is not made twice when the log is lost, ${mined ? 'after' : 'before'} it was in a block`, async () => {
    const logs = folder(), m = market(1), a = connect(logs, { nodes: [m.node] }), w = await a.newWallet(), to = (await a.newWallet()).address;
    await chain.give(w.address, COIN);
    const first = a.transfer(w, to, amount).then(() => null, (e) => e);
    await until(async () => (await chain.pool()).length === 1);
    await a.close();
    expect(await first).toBeInstanceOf(Error);
    const id = idOf(decodeTx(unhex(m.sent[0]!)));
    rmSync(logs, { recursive: true, force: true });
    if (mined) await chain.mine();
    const b = connect(logs, { nodes: [m.node] }), paid = await chain.mining(b.transfer(w, to, amount));
    expect(paid.tx).toBe(id);
    expect(await b.balance(to)).toEqual({ final: paid.sent, pending: 0n });
    expect((await b.balance(w.address)).final).toBe(COIN - paid.sent - paid.fee);
    // It counts once. The next one with the same words is a new payment, and money that arrives late still goes home.
    if (amount === 'all') {
      expect(await b.transfer(w, to, 'all').then(() => null, (e) => e)).toBeInstanceOf(NeedsMoney);
      await chain.give(w.address, 70_000n);
    }
    const next = await chain.mining(b.transfer(w, to, amount));
    expect(next.tx).not.toBe(id);
    expect((await b.balance(to)).final).toBe(paid.sent + next.sent);
  }, 60_000);

  test('a payment with a stuck fee is replaced, and only one version pays', async () => {
    const m = market(1), c = connect(folder(), { nodes: [m.node] }), w = await c.newWallet(), to = (await c.newWallet()).address;
    await chain.give(w.address, COIN);
    const pay = c.transfer(w, to, 50_000n);
    await until(() => m.sent.length === 1);
    m.rate = 8; await chain.only();
    await until(() => m.sent.length === 2);
    await chain.only(m.sent[0]!);
    const paid = await chain.mining(pay);
    expect(paid.tx).toBe(idOf(decodeTx(unhex(m.sent[0]!))));
    expect((await c.balance(to)).final).toBe(50_000n);
    m.rate = 1;
    await settle(c, w, COIN, 50_000n + paid.fee);
    expect(await c.transfer(w, to, 5_000n).then(() => null, (e) => e)).toBeInstanceOf(NeedsMoney);
    expect(await c.transfer(w, to, 'all').then(() => null, (e) => e)).toBeInstanceOf(NeedsMoney);
    expect(await c.transfer(w, to, 100n).then(() => null, (e) => e.message)).toMatch(/less than 330/);
  }, 60_000);

  test('an old copy of the log is brought up to date from the chain', async () => {
    const logs = folder(), old = folder(), item = bytes(16), list = records(item, 4), landed: Landed[] = [];
    const a = connect(logs), w = await a.newWallet(), options = { wallets: [w], budget: PLENTY, onLanded: (l: Landed) => { landed.push(l); } };
    await chain.give(w.address, COIN);
    await chain.mining(a.send(list.slice(0, 2), options));
    cpSync(logs, old, { recursive: true });
    await chain.mining(a.send(list.slice(2), options));
    await a.close();
    const b = connect(old), again: Landed[] = [];
    expect((await b.landed([w.address], item)).length).toBe(4);
    await chain.mining(b.send(list, { ...options, onLanded: (l) => { again.push(l); } }));
    expect(again.map((l) => l.tx).sort()).toEqual(landed.map((l) => l.tx).sort());
    expect(fees(again)).toBe(fees(landed));
    // The same number with other contents was paid for already, so it is not written again.
    const other: Landed[] = [];
    await b.send(records(item, 1), { ...options, onLanded: (l) => { other.push(l); } });
    expect(other[0]!.tx).toBe(landed.find((l) => l.order === 0)!.tx);
    await settle(b, w, COIN, fees(landed));
  }, 60_000);

  test('crumbs from strangers do not hold up a refund, and a folder serves one program', async () => {
    const logs = folder(), c = connect(logs), w = await c.newWallet(), home = (await c.newWallet()).address;
    await chain.give(w.address, COIN);
    await chain.give(w.address, 600n, false);
    const pool = await chain.pool(), work = c.transfer(w, home, 'all');
    await until(async () => (await chain.pool()).length === 2);
    await chain.only((await chain.pool()).find((t) => !pool.includes(t))!);
    const back = await work;
    expect(back.sent + back.fee).toBe(COIN);
    const second = connect(logs);
    expect(await second.landed([w.address], bytes(16)).then(() => null, (e) => e.message)).toMatch(/Another program uses the lists in this folder/);
    await chain.mine();
  }, 60_000);

  test('errors never carry the address of a node', async () => {
    const c = connect(folder(), { nodes: [{ kind: 'core', url: 'http://user:secret-token@127.0.0.1:9/secret-token/' }] });
    const e = await c.height().then(() => null, (x) => x);
    expect(e).toBeInstanceOf(Error);
    expect(`${e.message} ${e.stack} ${JSON.stringify(e)}`).not.toContain('secret-token');
  }, 60_000);
});
