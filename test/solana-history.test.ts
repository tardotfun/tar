// Reading what was saved, also long ago, when the node that answers getTransactionsForAddress is dead and only the usual ones are left. Some of them forget after hours, and the one that
// keeps everything allows few questions. Nothing may be left out or come twice.
import { afterEach, describe, expect, test } from 'bun:test';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Landed, RecordBytes, SendOptions, Wallet } from '../src/connector';
import { createSolana, type SolanaConnector, type SolanaSettings } from '../src/chains/solana';
import { dataTransaction, keyFrom, type Key } from '../src/chains/solana/codec';
import { Rpc } from '../src/chains/solana/rpc';
import * as f from '../src/format';
import { MockChain, MockNode, readWire } from './solana-mock';

const item = f.newItemNumber(), BULK = 'getTransactionsForAddress';
const record = (n: number): RecordBytes => f.encodeRecord(2, item, n, randomBytes(50));
async function* list<T>(items: Iterable<T>) { yield* items; }
const closed = (status: number) => () => new Response('no', { status });
const answer = (code: number, message: string) => () => ({ error: { code, message } });
/** Every way in which a link can be dead. */
const DEAD: Record<string, () => Response | { error: { code: number; message: string } } | { result: unknown }> = {
  'status 401': closed(401), 'status 402': closed(402), 'status 403': closed(403), 'status 404': closed(404), 'status 429': closed(429), 'status 500': closed(500),
  'status 403 with an error inside': () => Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'This endpoint is disabled' } }, { status: 403 }),
  'an unknown method': answer(-32601, 'Method not found'), 'an error with status 200': answer(-32000, 'This endpoint is disabled'), 'a limit with status 200': answer(-32007, 'daily request limit reached'),
  'nothing in the answer': () => ({ result: null }), 'a page that is not JSON': () => new Response('<html>'),
};

describe('Solana, reading without getTransactionsForAddress', () => {
  const chains: MockChain[] = [], nodes: MockNode[] = [], open: SolanaConnector[] = [], dirs: string[] = [];
  afterEach(async () => {
    await Promise.all(open.splice(0).map((c) => c.close()));
    for (const n of nodes.splice(0)) n.stop();
    for (const c of chains.splice(0)) c.stop();
    await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
  });
  const world = () => { const chain = new MockChain(); chains.push(chain); const node = () => { const n = new MockNode(chain); nodes.push(n); return n; }; return { chain, node }; };
  const connect = (own: MockNode | null, rest: MockNode[], more: Partial<SolanaSettings> = {}) => { const c = createSolana({ network: 'solana-local', rpc: [...(own ? [own] : []), ...rest].map((n) => n.url), ...(own ? { bulkHistory: own.url } : {}), pollMs: 40, resendMs: 150, piecesPerSecond: 200, ...more }); open.push(c); return c; };
  /** So many of ours in each slot from `from` on, with one of a stranger and one of ours that failed in between. */
  const save = (chain: MockChain, key: Key, from: number, counts: number[]): string[] => {
    const ids: string[] = [], hash = chain.latest(), put = (k: Key, n: number, slot: number, err: unknown) => { const t = dataTransaction(k, record(n).bytes, hash.value, hash.lastValid, 0n); chain.txs.push({ id: t.id, slot, wire: t.wire, signer: k.address, keys: readWire(t.wire).keys, fee: t.fee, err }); return t.id; };
    for (const [i, count] of counts.entries()) {
      put(keyFrom(randomBytes(32)), 0, from + i, null);
      for (let k = 0; k < count; k++) ids.push(put(key, ids.length, from + i, null));
      put(key, 9999, from + i, { InstructionError: [0, 'Custom'] });
    }
    return ids;
  };
  const read = async (c: SolanaConnector, wallet: string, from: number, to: number) => { const out: string[] = []; for await (const r of c.history(wallet, from, to)) out.push(r.tx); return out; };

  for (const [name, dead] of Object.entries(DEAD)) for (const all of [true, false]) {
    test(`the node with getTransactionsForAddress is dead from the start, ${name}, ${all ? 'for everything' : 'only for the history'}`, async () => {
      const { chain, node } = world(), own = node(), c = connect(own, [node(), node()]), key = keyFrom(randomBytes(32)), ids = save(chain, key, 900, [3, 0, 1, 12, 5]);
      own.hook = (m) => (all || m === BULK ? dead() : undefined);
      expect(await read(c, key.address, 900, 904)).toEqual(ids);
      // It is left alone for some minutes, and the next time costs nothing.
      const before = own.asked[BULK] ?? 0, began = Date.now();
      expect(before).toBeLessThanOrEqual(4);
      expect(await read(c, key.address, 901, 903)).toEqual(ids.slice(3, 16));
      expect(own.asked[BULK] ?? 0).toBe(before);
      expect(Date.now() - began).toBeLessThan(2_000);
    }, 60_000);
  }
  test('the node with getTransactionsForAddress does not even take a connection', async () => {
    const { chain, node } = world(), own = node(), c = connect(own, [node(), node()]), key = keyFrom(randomBytes(32)), ids = save(chain, key, 900, [3, 0, 1, 12, 5]);
    own.stop();
    expect(await read(c, key.address, 900, 904)).toEqual(ids);
  }, 60_000);

  test('the node with getTransactionsForAddress dies after any page, also in the middle of a slot with several of ours: nothing is missing and nothing comes twice', async () => {
    const { chain, node } = world(), own = node(), rest = [node(), node()], key = keyFrom(randomBytes(32)), ids = save(chain, key, 900, [2, 5, 0, 1, 7, 3]);
    for (let page = 1; page <= ids.length; page++) for (const dies of [1, 2, 3]) {
      let pages = 0;
      own.page = page;
      own.hook = (m) => (m === BULK && ++pages > dies ? { error: { code: -32000, message: 'This endpoint is disabled' } } : undefined);
      expect(await read(connect(own, rest), key.address, 900, 905)).toEqual(ids);
    }
  }, 120_000);

  test('a node with getTransactionsForAddress that is well gives everything alone', async () => {
    const { chain, node } = world(), own = node(), c = connect(own, [node(), node()]), key = keyFrom(randomBytes(32)), ids = save(chain, key, 900, [2, 5, 0, 1, 7, 3]);
    own.page = 4;
    expect(await read(c, key.address, 900, 905)).toEqual(ids);
    expect(nodes.map((n) => (n.asked.getTransaction ?? 0) + (n.asked.getBlock ?? 0) + (n.asked.getSignaturesForAddress ?? 0))).toEqual([0, 0, 0]);
  }, 20_000);
  test('a node with getTransactionsForAddress that is behind does not give a list that is too short', async () => {
    const { chain, node } = world(), own = node(), c = connect(own, [node(), node()]), key = keyFrom(randomBytes(32)), ids = save(chain, key, 900, [2, 5, 0, 1, 7, 3]);
    own.behind = chain.slot - 903;
    const timer = setInterval(() => { own.behind = chain.slot - 903; }, 5);
    expect(await read(c, key.address, 900, 905)).toEqual(ids);
    clearInterval(timer);
  }, 20_000);

  /** The first one is dead, two public ones have forgotten, and the third has everything and allows five questions of a kind in a second. */
  const old = (from: number) => { const { chain, node } = world(), own = node(), young = node(), younger = node(), full = node(); own.hook = closed(401); young.oldest = from; younger.oldest = from + 30; full.limit = { count: 5, ms: 1000 }; return { chain, own, young, younger, full }; };
  test('something old is read at the pace of the one public node that still has it', async () => {
    const { chain, own, young, younger, full } = old(950), c = connect(own, [young, younger, full]), key = keyFrom(randomBytes(32)), ids = save(chain, key, 100, Array.from({ length: 60 }, (_, n) => (n % 3 ? 1 : 9)));
    expect(await read(c, key.address, 100, 159)).toEqual(ids);
    expect(full.refused).toBeGreaterThan(0);
  }, 90_000);
  test('a node that claims to have it and does not show it changes nothing, also while the right one only asks to slow down', async () => {
    const { chain, own, young, younger, full } = old(950), c = connect(own, [young, younger, full]), key = keyFrom(randomBytes(32)), ids = save(chain, key, 100, Array.from({ length: 30 }, (_, n) => (n % 3 ? 1 : 4)));
    younger.hook = (m) => (m === 'getFirstAvailableBlock' ? { result: 0 } : undefined);
    full.limit = { count: 2, ms: 1000 };
    expect(await read(c, key.address, 100, 129)).toEqual(ids);
    expect(full.refused).toBeGreaterThan(0);
  }, 120_000);
  test('when that one does not answer, it says so and never gives a list that is too short', async () => {
    const { chain, own, young, younger, full } = old(950), c = connect(own, [young, younger, full]), key = keyFrom(randomBytes(32)), ids = save(chain, key, 940, Array.from({ length: 20 }, () => 2));
    full.hook = closed(503);
    await expect(read(c, key.address, 940, 959)).rejects.toThrow('has blocks this old');
    full.hook = () => undefined;
    await Bun.sleep(15_500);
    expect(await read(c, key.address, 940, 959)).toEqual(ids);
  }, 90_000);

  const wallet = async (c: SolanaConnector, chain: MockChain, lamports: bigint): Promise<Wallet> => { const w = await c.newWallet(); chain.balances.set(w.address, lamports); return w; };
  test('a whole save is read back from it, and a save that was cut off goes on without paying twice', async () => {
    const { chain, own, young, younger, full } = old(0), dir = await mkdtemp(join(tmpdir(), 'tar-history-')), data = randomBytes(600_000), path = join(dir, 'data');
    dirs.push(dir); younger.oldest = 0; full.limit = undefined;
    const c = connect(null, [young, full]), w = await wallet(c, chain, 1_000_000_000n);
    await writeFile(path, data);
    const p = await f.prepare(path, path + '.packed'), opening = { writers: [w.address], size: p.size, hash: p.hash, orig: p.orig, pack: p.pack, piece: (await c.rates()).maxContent, type: 'application/octet-stream', name: 'test data', payer: w.address };
    const number = f.newItemNumber(), copy = new f.CopyIndex('solana-local', number, opening, p.blocks), source = await f.pathSource(p.path), options: SendOptions = { wallets: [w], budget: () => 900_000_000n, onLanded: (l: Landed) => { copy.add(l); } };
    try { await c.send(f.dataRecords({ item: number, opening, data: source, blocks: p.blocks }), options); await c.send(list(copy.indexRecords()), options); await c.send(list([copy.closingRecord()]), options); } finally { await source.close(); }
    // Time passes.
    young.oldest = chain.slot; younger.oldest = chain.slot; full.limit = { count: 5, ms: 1000 };
    const later = connect(own, [young, younger, full]), id = copy.id(), total = chain.txs.length;
    // Everything on this computer is final at once, and the small nodes still have the last slots.
    await f.rebuild(later, id, join(dir, 'back'));
    expect(createHash('sha256').update(await readFile(join(dir, 'back'))).digest('hex')).toBe(createHash('sha256').update(data).digest('hex'));
    expect((await later.landed([w.address], number)).length).toBe(total);
  }, 120_000);

  test('sending goes on when the first node in the list is dead in any way', async () => {
    for (const [name, dead] of Object.entries({ closed: closed(401), limit: closed(429), disabled: answer(-32000, 'This endpoint is disabled'), gone: null })) {
      const began = Date.now(), times: number[] = [];
      const { chain, node } = world(), own = node(), c = connect(own, [node(), node()]), w = await wallet(c, chain, 100_000_000n), to = await c.newWallet(), done: number[] = [];
      if (dead) own.hook = dead; else own.stop();
      await c.send(list(Array.from({ length: 30 }, (_, n) => record(n))), { wallets: [w], budget: () => 1_000_000_000n, onLanded: (l) => { done.push(l.order); } });
      expect(done.length).toBe(30);
      times.push(Date.now() - began);
      expect((await c.landed([w.address], item)).length).toBe(30);
      times.push(Date.now() - began);
      await c.transfer(w, to.address, 'all');
      expect(chain.txs.length).toBe(31);
      expect(chain.balance(w.address)).toBe(0n);
      times.push(Date.now() - began);
      if (process.env.TIMES) console.log(name, times.join(' '));
    }
  }, 180_000);

  test('one node that refuses to show transactions does not stop the others', async () => {
    const { chain, node } = world(), first = node(), c = connect(null, [first, node(), node()]), key = keyFrom(randomBytes(32)), ids = save(chain, key, 900, [1, 1, 1, 1]);
    first.hook = (m) => (m === 'getTransaction' || m === 'getBlock' ? { error: { code: -32601, message: 'Method not found' } } : undefined);
    expect(await read(c, key.address, 900, 903)).toEqual(ids);
    expect((await c.read(ids[2]!, 902))?.tx).toBe(ids[2]!);
  }, 30_000);
  test('one node that leaves something out, or makes something up, changes nothing', async () => {
    const { chain, node } = world(), liar = node(), c = connect(null, [liar, node()]), key = keyFrom(randomBytes(32)), ids = save(chain, key, 900, [2, 3, 4]), rows = (some: string[]) => some.map((signature) => ({ signature, slot: chain.txs.find((t) => t.id === signature)?.slot ?? 901, err: null })).reverse();
    for (const said of [ids.slice(4), [], [...ids.slice(0, 3), keyFrom(randomBytes(32)).address, ...ids.slice(3)]]) {
      liar.hook = (m) => (m === 'getSignaturesForAddress' ? { result: rows(said) } : undefined);
      expect((await read(c, key.address, 900, 902)).sort()).toEqual([...ids].sort());
    }
  }, 60_000);
  test('something that is not there is not there, and when nobody can know that, it says so', async () => {
    const { chain, own, young, younger, full } = old(950), c = connect(own, [young, younger, full]), key = keyFrom(randomBytes(32)), ids = save(chain, key, 100, [1]), other = save(new MockChain(), key, 100, [1])[0]!;
    expect((await c.read(ids[0]!, 100))?.tx).toBe(ids[0]!);
    expect(await c.read(other, 100)).toBeNull();
    full.stop();
    await expect(connect(own, [young, younger, full]).read(ids[0]!, 100)).rejects.toThrow();
  }, 60_000);

  test('a node that gave no answer for a while is asked last, and again after it answers', async () => {
    const { node } = world(), bad = node(), good = node(), { first } = await import('../src/chains/solana/rpc'), a = new Rpc(bad.url, 'a'), b = new Rpc(good.url, 'b'), ask = () => first([a, b], 'getSlot', []);
    bad.hook = closed(500);
    for (const began = Date.now(); Date.now() - began < 20_500; await Bun.sleep(500)) { await ask(); if (Date.now() - began < 19_000) expect(a.out).toBe(false); }
    expect(a.out).toBe(true);
    const before = bad.asked.getSlot!;
    for (let n = 0; n < 5; n++) await ask();
    expect(bad.asked.getSlot!).toBe(before);
    bad.hook = () => undefined;
    await a.call('getSlot', []);
    expect(a.out).toBe(false);
    // No key and no payment are known at once.
    bad.hook = closed(402);
    await ask();
    expect(a.out).toBe(true);
  }, 40_000);
});
