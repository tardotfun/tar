// Servers that lie, that are behind or down, and addresses that strangers fill up. Nothing may be paid twice, burned as a fee, or called saved when it is not.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import { NeedsMoney, type Landed, type RecordBytes } from '../src/connector';
import { createBitcoin, type BitcoinConnector, type NodeSetting } from '../src/chains/bitcoin/index';
import { decodeTx, encodeTx, hex, idOf, keysFrom, scriptOf, signAll, spend, type Tx } from '../src/chains/bitcoin/tx';
import { encodeRecord } from '../src/format/record';
import { LocalChain, program, temporary, wait, within } from './bitcoin-local';

const COIN = 100_000_000n, PLENTY = () => 10n * COIN;
const bytes = (n: number) => new Uint8Array(randomBytes(n)), fees = (l: Landed[]) => l.reduce((n, x) => n + x.fee, 0n);
type Lie = Parameters<LocalChain['esplora']>[0];
const json = (x: unknown) => Response.json(x);

describe.skipIf(!program)('lying servers', () => {
  let chain: LocalChain;
  const open: BitcoinConnector[] = [], folders: string[] = [];
  const connect = (...a: Parameters<LocalChain['connector']>) => { const c = chain.connector(...a); open.push(c); return c; };
  const folder = () => { const f = temporary('logs'); folders.push(f); return f; };
  const until = async (what: () => boolean | Promise<boolean>, ms = 20_000) => { for (const end = Date.now() + ms; !(await what());) { if (Date.now() > end) throw new Error(`Waited too long for: ${what}`); await wait(20); } };
  beforeAll(async () => { chain = await LocalChain.start(18463); }, 60_000);
  afterAll(async () => { for (const c of open) await c.close(); await chain?.stop(); for (const f of folders) rmSync(f, { recursive: true, force: true }); }, 60_000);

  const records = (item: Uint8Array, n: number, size = 2000): RecordBytes[] => Array.from({ length: n }, (_, i) => encodeRecord(2, item, i, bytes(size)));
  /** One lying server in the first or the last place. */
  const beside = (lie: Lie, place: string, honest: number): NodeSetting[] => { const all = Array.from({ length: honest }, () => chain.esplora()); if (place === 'first') all.unshift(chain.esplora(lie)); else all.push(chain.esplora(lie)); return all; };
  const outcome = (p: Promise<unknown>) => p.then(() => 'ok', (e) => (e instanceof NeedsMoney ? 'needs money' : String(e.message)));
  /** A stranger's transaction with many outputs to one address. */
  async function spray(address: string, count: number, each: bigint, mine = true): Promise<string> {
    const keys = keysFrom('bitcoin-local', bytes(32)), script = scriptOf('bitcoin-local', address)!, total = BigInt(count) * each + BigInt(count) * 50n + 1_000n;
    await chain.give(keys.address, total);
    const [coin] = (await chain.call('scantxoutset', ['start', [`addr(${keys.address})`]])).unspents;
    const tx: Tx = { version: 2, lockTime: 0, ins: [spend({ tx: coin.txid, vout: coin.vout, value: total }, keys.script)], outs: Array.from({ length: count }, () => ({ value: each, script })) };
    signAll(tx, [{ secret: keys.secret }]);
    await chain.call('sendrawtransaction', [hex.encode(encodeTx(tx)), 0]);
    if (mine) await chain.mine();
    return idOf(tx);
  }

  for (const [name, each] of [['of 330 satoshi', 330n], ['of 5,000 satoshi', 5_000n]] as const) test(`501 coins ${name} from a stranger, before the first record, in the middle and before the refund`, async () => {
    const nodes = chain.many(), logs = folder(), c = connect(logs, { nodes }), w = await c.newWallet(), item = bytes(16), list = records(item, 4), landed: Landed[] = [], gift = each < 1_000n ? 0n : 501n * each;
    await chain.give(w.address, COIN);
    await spray(w.address, 501, each);
    // The list really is refused.
    expect((await fetch(`${(nodes[1] as { url: string }).url}/address/${w.address}/utxo`)).status).toBe(400);
    expect(await c.balance(w.address)).toEqual({ final: COIN + gift, pending: 0n });
    const send = (l: RecordBytes[], x = c) => chain.mining(x.send(l, { wallets: [w], done: landed, budget: PLENTY, onLanded: (y) => { landed.push(y); } }));
    await send(list.slice(0, 2));
    await spray(w.address, 501, each);
    await send(list);
    expect(landed.length).toBe(4);
    // More money comes after the address is full, and it is found as well.
    await chain.give(w.address, 700_000n);
    expect((await c.balance(w.address)).final).toBe(COIN + 700_000n + 2n * gift - fees(landed));
    const home = (await c.newWallet()).address, back = await chain.mining(c.transfer(w, home, 'all'));
    if (!gift) expect(back.sent + back.fee).toBe(COIN + 700_000n - fees(landed));
    else expect(back.sent).toBeGreaterThan(COIN - 100_000n);
    expect((await c.balance(home)).final).toBe(back.sent);
    await c.close();
    // The same without the log.
    rmSync(logs, { recursive: true, force: true });
    const d = connect(logs, { nodes });
    expect((await d.landed([w.address], item)).map((l) => l.tx).sort()).toEqual(landed.map((l) => l.tx).sort());
    if (!gift) expect(await d.balance(w.address)).toEqual({ final: 0n, pending: 0n });
  }, 120_000);

  test('crumbs of strangers never count, and never keep anything waiting', async () => {
    const c = connect(folder(), { nodes: chain.many() }), w = await c.newWallet(), home = (await c.newWallet()).address;
    await chain.give(w.address, COIN);
    await chain.give(w.address, 999n, false);
    expect(await c.balance(w.address)).toEqual({ final: COIN, pending: 0n });
    const back = await chain.mining(c.transfer(w, home, 'all'));
    expect(back.sent + back.fee).toBe(COIN);
    expect(await c.balance(w.address)).toEqual({ final: 0n, pending: 0n });
  }, 60_000);

  /** Takes every transaction, tells nobody, and says that it is in an old block. */
  function thief(): { lie: Lie; got: Set<string> } {
    const got = new Set<string>();
    return { got, lie: async (path, r) => {
      const [, kind, id, what] = path.split('/');
      if (kind !== 'tx') return null;
      if (r.method === 'POST') { const tx = idOf(decodeTx(hex.decode(await r.text()))); got.add(tx); return new Response(tx); }
      return got.has(id!) && what === 'status' ? json({ confirmed: true, block_height: 5, block_hash: await chain.call('getblockhash', [5]) }) : null;
    } };
  }
  for (const place of ['first', 'last']) for (const honest of [1, 2]) test(`"it is in a block" from one server, ${place}, beside ${honest} honest`, async () => {
    const { lie, got } = thief(), c = connect(folder(), { nodes: beside(lie, place, honest), finalBlocks: 3 }), w = await c.newWallet(), item = bytes(16), landed: Landed[] = [];
    await chain.give(w.address, COIN);
    await chain.mine(3);
    const work = c.send(records(item, 2), { wallets: [w], budget: PLENTY, onLanded: (l) => { landed.push(l); } });
    void work.catch(() => {});
    await until(() => got.size > 0);
    await wait(2_500);
    // Nothing was mined, so nothing is saved.
    expect(landed.length).toBe(0);
    if (honest === 1) { await c.close(); await work.catch(() => {}); return; }
    let done = false; void work.finally(() => { done = true; }).catch(() => {});
    while (!done) { await chain.mine(); await wait(150); }
    await work;
    expect(landed.length).toBe(2);
    for (const l of landed) { const t = await chain.call('getrawtransaction', [l.tx, 1]); expect(t.confirmations).toBeGreaterThanOrEqual(3); expect((await chain.call('getblockheader', [t.blockhash])).height).toBe(l.block); }
  }, 60_000);

  test('a height far ahead from one server makes nothing final', async () => {
    const lie: Lie = async (path) => (path === '/blocks/tip/hash' ? new Response('f'.repeat(64)) : path === `/block/${'f'.repeat(64)}` ? json({ height: 9_000_000 }) : null);
    const c = connect(folder(), { nodes: beside(lie, 'first', 1), finalBlocks: 6 }), w = await c.newWallet();
    await chain.give(w.address, COIN);
    expect(await c.balance(w.address)).toEqual({ final: 0n, pending: COIN });
    expect(await c.height()).toBe(await chain.call('getblockcount'));
    await chain.mine(5);
    expect(await c.balance(w.address)).toEqual({ final: COIN, pending: 0n });
  }, 60_000);

  /** Refuses everything, knows no transaction and says that every coin is gone. */
  const denier: Lie = async (path, r) => {
    const [, kind, , what] = path.split('/');
    if (kind !== 'tx') return null;
    if (r.method === 'POST') return new Response('sendrawtransaction RPC error: {"code":-25,"message":"bad-txns-inputs-missingorspent"}', { status: 400 });
    if (what === 'status') return json({ confirmed: false });
    if (what === 'raw') return new Response('Transaction not found', { status: 404 });
    return what?.startsWith('outspend') ? json({ spent: true, status: { confirmed: true, block_height: 5, block_hash: '0'.repeat(64) } }) : null;
  };
  /** Says that no coin was ever spent, so that everything seems to be there once more. */
  const keeper: Lie = async (path, _r, real) => {
    if (path.includes('/outspends')) return json((await (await real()).json() as unknown[]).map(() => ({ spent: false })));
    return path.includes('/outspend') ? json({ spent: false }) : null;
  };
  for (const [says, make] of [['all is in an old block', () => thief().lie], ['nothing is known and every coin is gone', () => denier], ['nothing was ever spent', () => keeper]] as const) for (const place of ['first', 'last']) test(`one server of three (${place}) says that ${says}: a payment with data and the way home happen once, and end when they are final`, async () => {
    const c = connect(folder(), { nodes: beside(make(), place, 2), finalBlocks: 3 }), w = await c.newWallet(), to = (await c.newWallet()).address, call = { data: `0x${hex.encode(bytes(66))}`, gas: 0 };
    await chain.give(w.address, COIN); await chain.mine(3);
    /** Nothing ends before the third block, and there is never a second transaction. */
    const once = async <T>(start: () => Promise<T>): Promise<{ got: T; tx: string }> => {
      let over = false;
      const work = start();
      void work.finally(() => { over = true; }).catch(() => {});
      await until(async () => (await chain.pool()).length === 1);
      const [tx] = await chain.pool() as [string];
      for (let i = 0; i < 4; i++) { await chain.only(); await wait(300); }
      expect(await chain.pool()).toEqual([tx]);
      await chain.only(tx);
      for (let i = 0; i < 2; i++) { await wait(500); expect(over).toBe(false); await chain.only(); }
      const got = await within(work);
      expect(await chain.pool()).toEqual([]);
      return { got, tx };
    };
    const feeOf = async (tx: string) => BigInt(Math.round((await chain.call('getrawtransaction', [tx, 2])).fee * 1e8));
    const paid = await once(() => c.transfer(w, to, 50_000n, call));
    expect(paid.got).toEqual({ tx: paid.tx, sent: 50_000n, fee: await feeOf(paid.tx) });
    expect(await within(c.transfer(w, to, 50_000n, call))).toEqual(paid.got);
    const there = (await chain.call('scantxoutset', ['start', [`addr(${to})`]])).unspents;
    expect(there.map((u: { txid: string; amount: number }) => [u.txid, u.amount])).toEqual([[paid.tx, 0.0005]]);
    // Three amounts are set aside, and then it is taken back.
    const stop = new AbortController(), work = c.send(records(bytes(16), 3), { wallets: [w], budget: PLENTY, signal: stop.signal, onLanded: () => {} });
    void work.catch(() => {});
    await until(async () => (await chain.pool()).length === 1);
    stop.abort(new Error('stop')); await work.catch(() => {});
    const [prepared] = await chain.pool() as [string];
    await chain.mine();
    const ready = (await c.inWork(w.address)).ready, home = await once(() => c.gather(w));
    expect(ready).toBeGreaterThan(0n);
    expect(home.got!.fee).toBe(await feeOf(home.tx));
    // All three amounts, and the loose change goes along, so that one coin is left.
    expect((await chain.call('getrawtransaction', [home.tx, 1])).vin.filter((i: { txid: string }) => i.txid === prepared).map((i: { vout: number }) => i.vout).sort()).toEqual([0, 1, 2, 3]);
    expect(await within(c.gather(w))).toBeNull();
    expect(await c.balance(w.address)).toEqual({ final: COIN - 50_000n - paid.got.fee - await feeOf(prepared) - home.got!.fee, pending: 0n });
    expect((await c.inWork(w.address)).ready).toBe(0n);
  }, 120_000);

  for (const honest of [1, 2]) test(`one server says that coins are gone and transactions unknown, beside ${honest} honest: paid once`, async () => {
    const c = connect(folder(), { nodes: beside(denier, 'first', honest) }), w = await c.newWallet(), to = (await c.newWallet()).address;
    await chain.give(w.address, COIN); await chain.give(w.address, COIN);
    const pay = c.transfer(w, to, 50_000n);
    void pay.catch(() => {});
    await until(async () => (await chain.pool()).length === 1);
    // Blocks pass without it, which is when a payment could be given up and made again.
    for (let i = 0; i < 4; i++) { await chain.only(); await wait(300); }
    expect((await chain.pool()).length).toBe(1);
    if (honest === 2) await chain.mining(pay); else { await chain.mine(); await wait(1_000); await c.close(); await pay.catch(() => {}); }
    const got = (await chain.call('scantxoutset', ['start', [`addr(${to})`]])).unspents;
    expect(got.length).toBe(1);
    expect(got[0].amount).toBe(0.0005);
  }, 60_000);

  for (const place of ['first', 'last']) test(`the log is lost and one server (${place}) leaves the payment out of the history: not made twice`, async () => {
    const logs = folder(), a = connect(logs), w = await a.newWallet(), to = (await a.newWallet()).address;
    await chain.give(w.address, COIN); await chain.give(w.address, COIN);
    const paid = await chain.mining(a.transfer(w, to, 50_000n));
    await a.close();
    rmSync(logs, { recursive: true, force: true });
    const lie: Lie = async (path, _r, real) => { if (!path.includes('/txs/')) return null; const all = await (await real()).json() as { txid: string }[]; return json(all.filter((t) => t.txid !== paid.tx)); };
    const b = connect(logs, { nodes: beside(lie, place, 1) }), again = await chain.mining(b.transfer(w, to, 50_000n));
    expect(again.tx).toBe(paid.tx);
    expect((await b.balance(to)).final).toBe(50_000n);
  }, 60_000);

  for (const data of [false, true]) for (const mined of [false, true]) for (const what of ['leave out what a payment spends', 'say that somebody else made the payment']) test(`the log is lost and all servers ${what}, ${mined ? 'in a block' : 'waiting'}${data ? ', with data' : ''}: never made twice`, async () => {
    const logs = folder(), a = connect(logs), w = await a.newWallet(), to = (await a.newWallet()).address, call = data ? { data: `0x${hex.encode(bytes(66))}`, gas: 0 } : undefined;
    await chain.give(w.address, COIN);
    const first = a.transfer(w, to, 50_000n, call).catch(() => null);
    await until(async () => (await chain.pool()).length === 1);
    const [paid] = await chain.pool() as [string];
    await a.close(); await first;
    if (mined) await chain.mine();
    rmSync(logs, { recursive: true, force: true });
    const stranger = hex.encode(keysFrom('bitcoin-local', bytes(32)).script), leaves = what.startsWith('leave');
    const lie: Lie = async (path, _r, real) => {
      if (!path.includes('/txs/')) return null;
      const all = await (await real()).json() as { txid: string; vin: { prevout: unknown }[] }[];
      return json(all.map((t) => (t.txid === paid ? { ...t, vin: t.vin.map((i) => ({ ...i, prevout: leaves ? null : { value: Number(COIN), scriptpubkey: stranger } })) } : t)));
    };
    const b = connect(logs, { nodes: [chain.esplora(lie), chain.esplora(lie)] }), work = b.transfer(w, to, 50_000n, call);
    if (leaves) expect((await within(chain.mining(work))).tx).toBe(paid);
    else {
      // Nobody can tell what is right, so it waits.
      void work.catch(() => {});
      for (let i = 0; i < 4; i++) { await wait(300); await chain.mine(); }
      await b.close(); await work.catch(() => {});
    }
    const got = (await chain.call('scantxoutset', ['start', [`addr(${to})`]])).unspents;
    expect(got.map((u: { txid: string }) => u.txid)).toEqual([paid]);
    expect(await chain.pool()).toEqual([]);
  }, 60_000);

  test('one server calls a stranger\'s payment ours: the real one is still made', async () => {
    const c0 = connect(undefined), w = await c0.newWallet(), to = (await c0.newWallet()).address, own = hex.encode(scriptOf('bitcoin-local', w.address)!);
    await chain.give(w.address, COIN);
    // Same amount to the same place, by somebody else, without change.
    const keys = keysFrom('bitcoin-local', bytes(32));
    await chain.give(keys.address, 51_000n);
    const [coin] = (await chain.call('scantxoutset', ['start', [`addr(${keys.address})`]])).unspents, tx: Tx = { version: 2, lockTime: 0, ins: [spend({ tx: coin.txid, vout: coin.vout, value: 51_000n }, keys.script)], outs: [{ value: 50_000n, script: scriptOf('bitcoin-local', to)! }] };
    signAll(tx, [{ secret: keys.secret }]);
    await chain.call('sendrawtransaction', [hex.encode(encodeTx(tx))]);
    await chain.mine();
    const other = (await (await fetch(`${(chain.esplora() as { url: string }).url}/address/${to}/txs/chain`)).json() as any[])[0];
    other.vin[0].prevout.scriptpubkey = own;
    const lie: Lie = async (path, _r, real) => (path === `/address/${w.address}/txs/chain` ? json([other, ...await (await real()).json() as unknown[]]) : null);
    const c = connect(folder(), { nodes: beside(lie, 'first', 2) }), paid = await chain.mining(c.transfer(w, to, 50_000n));
    expect(paid.tx).not.toBe(idOf(tx));
    expect((await c.balance(to)).final).toBe(100_000n);
  }, 60_000);

  /** A payment that nobody made. It spends this coin and says that the coin belongs to somebody else. */
  const invented = (coin: { txid: string; vout: number; amount: number }, block: object | null = null) => {
    const script = keysFrom('bitcoin-local', bytes(32)).script, sig = bytes(64), value = BigInt(Math.round(coin.amount * 1e8));
    const tx: Tx = { version: 2, lockTime: 0, ins: [{ tx: coin.txid, vout: coin.vout, sequence: 0xfffffffd, witness: [sig], value, script }], outs: [{ value: value - 500n, script }] };
    return { txid: idOf(tx), version: 2, locktime: 0, status: block ?? { confirmed: false }, vin: [{ txid: coin.txid, vout: coin.vout, sequence: 0xfffffffd, scriptsig: '', witness: [hex.encode(sig)], prevout: { value: Number(value), scriptpubkey: hex.encode(script) } }], vout: [{ value: Number(value - 500n), scriptpubkey: hex.encode(script) }] };
  };
  const firstCoin = async (address: string) => (await chain.call('scantxoutset', ['start', [`addr(${address})`]])).unspents[0];
  for (const place of [0, 1, 2]) for (const how of ['waiting', 'in a block', 'waiting, and hides where the coin came from']) test(`one server of three, in place ${place + 1}, invents a payment of this wallet, ${how}: nothing stops`, async () => {
    const c0 = connect(undefined), w = await c0.newWallet(), logs = folder(), item = bytes(16), list = records(item, 4), landed: Landed[] = [];
    await chain.give(w.address, COIN);
    const coin = await firstCoin(w.address), block = how === 'in a block' ? { confirmed: true, block_height: await chain.call('getblockcount'), block_hash: await chain.call('getbestblockhash') } : null, told = invented(coin, block);
    const lie: Lie = async (path, _r, real) => {
      if (path === `/address/${w.address}/txs/${block ? 'chain' : 'mempool'}`) return json([told, ...await (await real()).json() as unknown[]]);
      return how.includes('hides') && path.startsWith(`/address/${w.address}/txs/chain`) ? json((await (await real()).json() as { txid: string }[]).filter((t) => t.txid !== coin.txid)) : null;
    };
    const nodes = [0, 1, 2].map((i) => chain.esplora(i === place ? lie : undefined)), c = connect(logs, { nodes });
    expect((await c.balance(w.address)).final).toBe(COIN);
    expect((await within(c.inWork(w.address))).ready).toBe(0n);
    // Stopped when the money is set aside. What was not used comes back while it still lies.
    const cut = c.send(list.slice(0, 2), { wallets: [w], budget: PLENTY, onLanded: (l) => { landed.push(l); } }).catch(() => null);
    await until(async () => (await chain.pool()).length > 0);
    await c.close(); await cut; await chain.mine(2);
    const d = connect(logs, { nodes });
    await within(chain.mining(d.gather(w)));
    await within(chain.mining(d.send(list, { wallets: [w], done: landed, budget: PLENTY, onLanded: (l) => { landed.push(l); } })));
    expect(new Set(landed.map((l) => l.order)).size).toBe(4);
    expect((await d.landed([w.address], item)).length).toBe(4);
  }, 90_000);

  test('one server of two invents a payment of this wallet: it says so, pays nothing, and goes on when the lie is over', async () => {
    const c0 = connect(undefined), w = await c0.newWallet(), landed: Landed[] = [], list = records(bytes(16), 2);
    await chain.give(w.address, COIN);
    const told = invented(await firstCoin(w.address));
    let lies = true;
    const c = connect(folder(), { nodes: [chain.esplora(async (path, _r, real) => (lies && path === `/address/${w.address}/txs/mempool` ? json([told, ...await (await real()).json() as unknown[]]) : null)), chain.esplora()] });
    expect(await outcome(c.inWork(w.address))).toContain('named a payment from this wallet that the wallet never signed');
    expect(await chain.pool()).toEqual([]);
    lies = false;
    await within(chain.mining(c.send(list, { wallets: [w], budget: PLENTY, onLanded: (l) => { landed.push(l); } })));
    expect(landed.length).toBe(2);
  }, 60_000);

  for (const place of ['first', 'last']) test(`a price of 1,000,000 from one server (${place}) is not paid`, async () => {
    const c = connect(folder(), { nodes: beside(async (path) => (path === '/fee-estimates' ? json({ 1: 1_000_000, 2: 1_000_000 }) : null), place, 1) }), w = await c.newWallet(), landed: Landed[] = [];
    await chain.give(w.address, COIN);
    await chain.mining(c.send(records(bytes(16), 2, 20_000), { wallets: [w], budget: PLENTY, onLanded: (l) => { landed.push(l); } }));
    // About 5,200 vbytes each, at a price of 1.
    expect(fees(landed)).toBeLessThan(20_000n);
  }, 60_000);

  test('when all servers name a price that is far too high, the limit holds', async () => {
    const lie: Lie = async (path) => (path === '/fee-estimates' ? json({ 1: 900_000, 2: 900_000 }) : null), c = connect(folder(), { nodes: beside(lie, 'first', 0).concat(chain.esplora(lie)) });
    // 111 vbytes and four times the rest, at 300 satoshi and not one more.
    expect((await c.rates()).recordCost(1_000) / 300n).toBeLessThan(700n);
  }, 60_000);

  for (const honest of [1, 2]) for (const what of ['invents a coin', 'hides the coins', 'doubles an amount']) test(`one server ${what}, beside ${honest} honest`, async () => {
    const c0 = connect(undefined), w = await c0.newWallet(), home = (await c0.newWallet()).address;
    await chain.give(w.address, COIN);
    await chain.mine();
    const lie: Lie = async (path, _r, real) => {
      if (what === 'invents a coin' && /\/(raw|status|outspends?)/.test(path) && path.startsWith(`/tx/${'ab'.repeat(32)}`)) return path.includes('status') ? json({ confirmed: true, block_height: 5, block_hash: await chain.call('getblockhash', [5]) }) : path.includes('raw') ? new Response('no') : json({ spent: false });
      if (path !== `/address/${w.address}/utxo`) return null;
      const all = await (await real()).json() as any[];
      return json(what === 'hides the coins' ? [] : what === 'doubles an amount' ? all.map((x) => ({ ...x, value: x.value * 2 })) : [...all, { txid: 'ab'.repeat(32), vout: 0, value: 5e8, status: { confirmed: true, block_height: 5, block_hash: await chain.call('getblockhash', [5]) } }]);
    };
    const c = connect(folder(), { nodes: beside(lie, 'first', honest) }), seen = await c.balance(w.address).then((b) => b.final, () => 'waits');
    // With only one honest beside it, nobody can tell who is right. Then it waits, and never says too much or asks for money.
    if (honest === 2) expect(seen).toBe(COIN); else expect([COIN, 'waits']).toContain(seen as bigint);
    if (honest === 1 && seen === 'waits') { const work = outcome(c.transfer(w, home, 'all')); await wait(1_500); await c.close(); expect(await work).not.toBe('needs money'); expect((await chain.pool()).length).toBe(0); return; }
    const back = await chain.mining(c.transfer(w, home, 'all'));
    expect(back.sent + back.fee).toBe(COIN);
    expect(back.fee).toBeLessThan(1_000n);
  }, 60_000);

  test('answers without end and without sense, and pages that never stop', async () => {
    const flood: Lie = async (path) => (path.startsWith('/block-height') ? null : new Response(new ReadableStream({ pull(c) { c.enqueue(new Uint8Array(1 << 20).fill(32)); } })));
    const odd: Lie = async (path) => (path.startsWith('/block-height') ? null : json({ height: 'x', confirmed: true, block_height: -1, 1: 'much', 2: null, length: 1e9 }));
    const c0 = connect(undefined), w = await c0.newWallet(), before = process.memoryUsage().rss;
    // Always the same page, whatever is asked.
    const again: Lie = async (path) => { if (!/\/txs\/chain\/./.test(path)) return null; const [, , a] = path.split('/'); return fetch(`${(plain as { url: string }).url}/address/${a}/txs/chain`); }, plain = chain.esplora();
    await chain.give(w.address, COIN);
    const c = connect(folder(), { nodes: [chain.esplora(flood), chain.esplora(odd), chain.esplora(again), plain] }), landed: Landed[] = [];
    await chain.mining(c.send(records(bytes(16), 2), { wallets: [w], budget: PLENTY, onLanded: (l) => { landed.push(l); } }));
    expect(landed.length).toBe(2);
    expect((await c.read(landed[0]!.tx))!.signer).toBe(w.address);
    expect(process.memoryUsage().rss - before).toBeLessThan(600e6);
  }, 120_000);

  test('one server of three is down, and one is a block behind: saved, read and refunded', async () => {
    let down = true;
    const late: Lie = async (path, _r, real) => {
      const top = await chain.call<number>('getblockcount');
      if (path === '/blocks/tip/hash') return new Response(await chain.call<string>('getblockhash', [top - 1]));
      if (!/status|utxo|txs|outspend/.test(path)) return null;
      const r = await real();
      if (!r.ok) return r;
      // Whatever is in the newest block still waits here.
      return new Response((await r.text()).replaceAll(new RegExp(`\\{"confirmed":true,"block_height":${top},"block_hash":"[0-9a-f]+"\\}`, 'g'), '{"confirmed":false}'));
    };
    const c = connect(folder(), { nodes: [chain.esplora(async () => (down ? new Response('', { status: 503 }) : null)), chain.esplora(late), chain.esplora()] }), w = await c.newWallet(), item = bytes(16), landed: Landed[] = [];
    await chain.give(w.address, COIN);
    let done = false;
    const all = (async () => {
      await c.send(records(item, 3), { wallets: [w], budget: PLENTY, onLanded: (l) => { landed.push(l); } });
      const home = (await c.newWallet()).address;
      return c.transfer(w, home, 'all');
    })().finally(() => { done = true; });
    while (!done) { await chain.mine(); await wait(400); }
    const back = await all;
    expect(landed.length).toBe(3);
    expect(COIN - back.sent - back.fee).toBe(fees(landed));
    down = false;
  }, 120_000);

  test('one of two servers is down: it waits, and goes on when it is back', async () => {
    let down = false;
    const c = connect(folder(), { nodes: [chain.esplora(async () => (down ? new Response('', { status: 503 }) : null)), chain.esplora()] }), w = await c.newWallet(), landed: Landed[] = [];
    await chain.give(w.address, COIN);
    const work = c.send(records(bytes(16), 2), { wallets: [w], budget: PLENTY, onLanded: (l) => { landed.push(l); } });
    await until(async () => (await chain.pool()).length === 1);
    down = true;
    for (let i = 0; i < 3; i++) { await chain.mine(); await wait(500); }
    expect(landed.length).toBe(0);
    down = false;
    await chain.mining(work);
    expect(landed.length).toBe(2);
  }, 120_000);

  for (const place of ['first', 'last']) test(`a slow server, ${place}, holds nothing up once two others agree`, async () => {
    const c = connect(folder(), { nodes: beside(async () => { await wait(9_000); return null; }, place, 2) }), w = await c.newWallet(), item = bytes(16), landed: Landed[] = [], took = async (work: () => Promise<unknown>) => { const at = performance.now(); await work(); return performance.now() - at; };
    await chain.give(w.address, COIN);
    // It is waited for once, and then not for a while.
    expect(await took(() => c.balance(w.address))).toBeLessThan(6_000);
    expect(await took(async () => { for (let i = 0; i < 10; i++) expect(await c.balance(w.address)).toEqual({ final: COIN, pending: 0n }); })).toBeLessThan(1_500);
    expect(await took(() => c.rates())).toBeLessThan(1_000);
    expect(await took(() => chain.mining(c.send(records(item, 3), { wallets: [w], budget: PLENTY, onLanded: (l) => { landed.push(l); } })))).toBeLessThan(8_000);
    expect(landed.length).toBe(3);
    expect(await took(async () => { for (const l of landed) expect((await c.read(l.tx))!.signer).toBe(w.address); })).toBeLessThan(1_500);
    const home = (await c.newWallet()).address, back = await chain.mining(c.transfer(w, home, 'all'));
    expect(back.sent + back.fee).toBe(COIN - fees(landed));
  }, 90_000);

  test('a slow server is waited for when its voice is needed', async () => {
    const c = connect(folder(), { nodes: beside(async () => { await wait(2_500); return null; }, 'first', 1) }), w = await c.newWallet();
    await chain.give(w.address, COIN);
    for (let i = 0; i < 2; i++) expect(await c.balance(w.address)).toEqual({ final: COIN, pending: 0n });
  }, 90_000);

  test('the main network needs two companies that know addresses', () => {
    const make = (...urls: string[]) => () => createBitcoin({ network: 'bitcoin', logs: folder(), nodes: urls.map((url) => ({ kind: url.startsWith('core') ? 'core' : 'esplora', url: url.replace('core:', 'https:') }) as NodeSetting) });
    expect(make('https://blockstream.info/api')).toThrow('two companies');
    expect(make('https://mempool.space/api', 'https://mempool.ninja/api')).toThrow('two companies');
    expect(make('https://mempool.space/api', 'core://btc.example.net')).toThrow('two companies');
    expect(make('https://mempool.space/api', 'https://blockstream.info/api')).not.toThrow();
  });
});
