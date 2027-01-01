import { afterEach, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { NeedsMoney, type Landed, type RecordBytes, type SendOptions, type Wallet } from '../src/connector';
import { createSolana, MAX_CONTENT, type SolanaConnector, type SolanaSettings } from '../src/chains/solana';
import { dataTransaction, keyFrom, MAX_WIRE, parseRecord, transferTransaction } from '../src/chains/solana/codec';
import { decodeRecord, encodeRecord, newItemNumber } from '../src/format';
import { base58 } from '@scure/base';
import { MockChain, MockNode, readWire } from './solana-mock';

const HASH = base58.encode(new Uint8Array(32).fill(9)), item = newItemNumber();
const record = (n: number, size = 50, kind: 1 | 2 | 3 | 4 = 2): RecordBytes => encodeRecord(kind, item, n, randomBytes(size));
const some = (count: number, size?: number) => Array.from({ length: count }, (_, n) => record(n, size));
async function* list<T>(items: Iterable<T>) { yield* items; }

describe('Solana transactions', () => {
  test('a full piece fills the transaction to the last byte, and one more is refused', () => {
    const key = keyFrom(randomBytes(32)), full = record(7, MAX_CONTENT), tx = dataTransaction(key, full.bytes, HASH, 1, 1234n);
    expect(MAX_CONTENT).toBe(3881);
    expect(tx.wire.length).toBe(MAX_WIRE);
    expect(tx.fee).toBe(6234n);
    const back = parseRecord(tx.wire)!;
    expect(back).toMatchObject({ id: tx.id, signer: key.address, legacy: false });
    expect(Buffer.from(back.data).equals(full.bytes)).toBe(true);
    expect(readWire(tx.wire)).toMatchObject({ id: tx.id, priority: 1234n, blockhash: HASH });
    expect(() => dataTransaction(key, record(7, MAX_CONTENT + 1).bytes, HASH, 1, 0n)).toThrow('4097');
  });
  test('a key is taken as 32 or 64 bytes, and halves that do not match are refused', () => {
    const k = keyFrom(randomBytes(32));
    expect(keyFrom(k.secret).address).toBe(k.address);
    const bad = k.secret.slice(); bad[40]! ^= 1;
    expect(() => keyFrom(bad)).toThrow('do not belong together');
    expect(() => keyFrom(new Uint8Array(31))).toThrow();
  });
  test('records in older transactions are read, and damaged ones never throw', () => {
    const data = record(3, 200).bytes, payer = randomBytes(32), program = randomBytes(32), signature = randomBytes(64);
    const compact = (n: number) => (n < 128 ? [n] : [(n & 127) | 128, n >> 7]);
    for (const version of [[], [128]]) {
      const wire = Uint8Array.from([1, ...signature, ...version, 1, 0, 1, 2, ...payer, ...program, ...new Uint8Array(32), 2, 1, 1, 0, 2, 8, 8, 1, 0, ...compact(data.length), ...data, ...(version.length ? [0] : [])]);
      const back = parseRecord(wire)!;
      expect(back).toMatchObject({ id: base58.encode(signature), signer: base58.encode(payer), legacy: true });
      expect(Buffer.from(back.data).equals(data)).toBe(true);
      for (let n = 0; n < wire.length; n += 7) expect(parseRecord(wire.subarray(0, n))).toBeNull();
      // Exactly its length: a byte more, or an end that is missing, is another thing than what was signed.
      expect(parseRecord(wire.subarray(0, -1))).toBeNull();
      expect(parseRecord(Uint8Array.from([...wire, 0]))).toBeNull();
      if (version.length) expect(parseRecord(Uint8Array.from([...wire.subarray(0, -1), 1, ...randomBytes(32), 2, 0, 1, 1, 2]))).toMatchObject({ id: base58.encode(signature) });
    }
    const tx = dataTransaction(keyFrom(randomBytes(32)), data, HASH, 1, 0n).wire;
    for (let n = 0; n < tx.length; n += 5) expect(parseRecord(tx.subarray(0, n))).toBeNull();
    for (let n = 0; n < 2000; n++) parseRecord(randomBytes(n % 400));
  });
  test('a transfer carries no record, and another copy number gives another signature', () => {
    const key = keyFrom(randomBytes(32)), to = randomBytes(32), a = transferTransaction(key, to, 5n, HASH, 1, 0n), b = transferTransaction(key, to, 5n, HASH, 1, 0n, 1);
    expect(parseRecord(a.wire)).toBeNull();
    expect(a.id).not.toBe(b.id);
    expect(readWire(b.wire)).toMatchObject({ to: base58.encode(to), lamports: 5n });
  });
});

describe('Solana connector, against a chain that misbehaves', () => {
  const chains: MockChain[] = [], nodes: MockNode[] = [], open: SolanaConnector[] = [];
  afterEach(async () => {
    await Promise.all(open.splice(0).map((c) => c.close()));
    for (const n of nodes.splice(0)) n.stop();
    for (const c of chains.splice(0)) c.stop();
  });
  const setup = (count = 1, more: Partial<SolanaSettings> = {}, life?: number) => {
    const chain = new MockChain(20, life);
    chains.push(chain);
    const own = Array.from({ length: count }, () => new MockNode(chain));
    nodes.push(...own);
    const c = createSolana({ network: 'solana-local', rpc: own.map((n) => n.url), pollMs: 40, resendMs: 150, piecesPerSecond: 500, ...more });
    open.push(c);
    return { chain, nodes: own, node: own[0]!, c };
  };
  const wallet = async (c: SolanaConnector, chain: MockChain, lamports: bigint): Promise<Wallet> => { const w = await c.newWallet(); chain.balances.set(w.address, lamports); return w; };
  const send = async (c: SolanaConnector, records: Iterable<RecordBytes>, wallets: Wallet[], more: Partial<SendOptions> = {}) => {
    const landed: Landed[] = [];
    let error: unknown;
    await c.send(list(records), { wallets, budget: () => 1_000_000_000n, ...more, onLanded: async (l) => { landed.push(l); await more.onLanded?.(l); } }).catch((e) => { error = e; });
    return { landed, error, orders: landed.map((l) => l.order).sort((a, b) => a - b) };
  };
  const upTo = (n: number) => Array.from({ length: n }, (_, i) => i);
  /** What a wallet paid for, counted on the chain and not by the connector. */
  const paid = (chain: MockChain, w: Wallet) => chain.txs.filter((t) => t.signer === w.address);

  test('lost ones are sent again, the same signature, until they land', async () => {
    const { chain, c } = setup(), w = await wallet(c, chain, 10_000_000n);
    chain.rule = (_, times) => (times < 3 ? 'lose' : 'land');
    const { orders, landed, error } = await send(c, some(40), [w]);
    expect(error).toBeUndefined();
    expect(orders).toEqual(upTo(40));
    expect(new Set(chain.arrived.map((x) => x.id)).size).toBe(40);
    expect(landed.every((l) => l.fee === 5000n && chain.txs.find((t) => t.id === l.tx)!.slot === l.block)).toBe(true);
    expect(10_000_000n - chain.balance(w.address)).toBe(200_000n);
  }, 20_000);

  test('a new one is signed only after the blockhash is over, and it pays a little more', async () => {
    const { chain, c } = setup(1, { piecesPerSecond: 200 }), w = await wallet(c, chain, 10_000_000n), first = new Map<string, string>();
    chain.rule = (x) => { const n = Buffer.from(x.data.subarray(21, 25)).toString('hex'); if (!first.has(n)) first.set(n, x.id); return first.get(n) === x.id ? 'lose' : 'land'; };
    const { orders, error, landed } = await send(c, some(5), [w]);
    expect(error).toBeUndefined();
    expect(orders).toEqual(upTo(5));
    expect(landed.every((l) => l.fee === 5500n)).toBe(true);
    for (const x of chain.txs) {
      const before = chain.arrived.filter((a) => a.id !== x.id && Buffer.from(a.data).equals(x.wire.subarray(x.wire.length - 64 - 75, x.wire.length - 64)));
      for (const b of before) expect(chain.hashes.get(b.blockhash)!).toBeLessThan(x.slot);
    }
  }, 30_000);

  test('a node that says "unknown" about a landed one never leads to a second payment', async () => {
    const { chain, c, nodes: [a, b] } = setup(3), w = await wallet(c, chain, 10_000_000n);
    // The first node hides everything for good. The others are right but come last.
    a!.hook = (method, p) => (method === 'getSignatureStatuses' ? { result: { context: { slot: chain.slot }, value: p[0].map(() => null) } } : undefined);
    const { orders, error } = await send(c, some(10), [w]);
    expect(error).toBeUndefined();
    expect(orders).toEqual(upTo(10));
    expect(paid(chain, w).length).toBe(10);
    expect(b!.asked.getSignatureStatuses).toBeGreaterThan(0);
  }, 30_000);

  test('a node that is behind does not count as proof that something is lost', async () => {
    const { chain, c, node } = setup(), w = await wallet(c, chain, 10_000_000n);
    // It knows the height, but its answers about signatures come from an old slot, until long after the blockhash is over.
    const until = chain.slot + chain.life + 200;
    node.hook = (method, p) => (method === 'getSignatureStatuses' && chain.slot < until ? { result: { context: { slot: 900 }, value: p[0].map(() => null) } } : undefined);
    const { orders, error } = await send(c, some(5), [w]);
    expect(error).toBeUndefined();
    expect(orders).toEqual(upTo(5));
    expect(paid(chain, w).length).toBe(5);
  }, 30_000);

  test('being told to slow down, in every known form, loses nothing', async () => {
    const { chain, c, node } = setup(1, { piecesPerSecond: 200 }), w = await wallet(c, chain, 10_000_000n);
    let n = 0;
    node.hook = () => { n++; return n % 7 === 3 ? new Response('slow down', { status: 429, headers: { 'retry-after': '0' } }) : n % 7 === 5 ? { error: { code: -32007, message: '50/second request limit reached' } } : n % 11 === 0 ? new Response('<html>', { status: 503 }) : undefined; };
    const { orders, error } = await send(c, some(30), [w]);
    expect(error).toBeUndefined();
    expect(orders).toEqual(upTo(30));
    expect(paid(chain, w).length).toBe(30);
    const back: number[] = [];
    for await (const r of c.history(w.address, 0, await c.height())) back.push(decodeRecord(r.bytes)!.order);
    expect(back.sort((x, y) => x - y)).toEqual(upTo(30));
  }, 60_000);

  test('many repeats leave room for the questions about what landed, and never pass the limit of the node', async () => {
    const { chain, c, node } = setup(1, { rpcPerSecond: 50, resendMs: 300, pollMs: 400 }, 3000), w = await wallet(c, chain, 10_000_000n), sends: number[] = [], questions: number[] = [];
    chain.rule = (_, times) => (times < 3 ? 'lose' : 'land');
    node.hook = (method) => { (method === 'sendTransaction' ? sends : method === 'getSignatureStatuses' ? questions : []).push(performance.now()); return undefined; };
    const { orders, error } = await send(c, some(120), [w]);
    expect(error).toBeUndefined();
    expect(orders).toEqual(upTo(120));
    expect(paid(chain, w).length).toBe(120);
    const most = Math.max(...sends.map((t) => sends.filter((x) => x >= t && x < t + 3000).length)), gap = Math.max(...questions.slice(1).map((t, i) => t - questions[i]!));
    // 80% of 50 a second for three seconds, and a few for the uneven clock of a busy computer. Without the rule it is about 150.
    expect(most).toBeLessThanOrEqual(130);
    expect(gap).toBeLessThan(3000);
  }, 60_000);

  test('only final counts: one that is seen and then drops out of the chain is sent again', async () => {
    const { chain, c, node } = setup(), w = await wallet(c, chain, 10_000_000n), until = chain.slot + 60, early: number[] = [];
    chain.rule = () => (chain.slot < until ? 'lose' : 'land');
    node.hook = (method, p) => (method === 'getSignatureStatuses' && chain.slot < until ? { result: { context: { slot: chain.slot }, value: p[0].map(() => ({ slot: chain.slot, err: null, confirmationStatus: 'confirmed' })) } } : undefined);
    const { orders, error } = await send(c, some(5), [w], { onLanded: (l) => { if (!chain.txs.some((t) => t.id === l.tx && t.slot === l.block && t.slot <= chain.final)) early.push(l.order); } });
    expect(error).toBeUndefined();
    expect(orders).toEqual(upTo(5));
    expect(early).toEqual([]);
    expect(paid(chain, w).length).toBe(5);
  }, 20_000);

  test('one that lands and fails stops the send, and its fee is counted', async () => {
    const { chain, c } = setup(1, { piecesPerSecond: 50 }), w = await wallet(c, chain, 10_000_000n);
    chain.rule = (x) => (x.data[21] === 3 ? 'fail' : 'land');
    const { orders, error } = await send(c, some(200), [w]);
    expect(String(error)).toContain('landed but failed, and cost 5000 lamports');
    expect(orders).not.toContain(3);
    // Everything that had left by then is still reported.
    expect(orders.length).toBe(paid(chain, w).length - 1);
    expect(orders.length).toBeLessThan(200);
  }, 30_000);

  test('it never spends more than what is left of the budget', async () => {
    const { chain, c } = setup(), w = await wallet(c, chain, 100_000_000n);
    let left = 62_000n;
    const { orders, error } = await send(c, some(50), [w], { budget: () => left, onLanded: (l) => { left -= l.fee; } });
    expect(error).toBeInstanceOf(NeedsMoney);
    expect(orders.length).toBe(12);
    expect(paid(chain, w).length).toBe(12);
    left += 1_000_000n;
    const done = await c.landed([w.address], item);
    expect(done.length).toBe(12);
    const rest = await send(c, some(50), [w], { done, budget: () => left });
    expect(rest.error).toBeUndefined();
    expect(paid(chain, w).length).toBe(50);
  }, 40_000);

  test('a wallet that runs dry asks for money and keeps its least balance', async () => {
    const { chain, c } = setup(), w = await wallet(c, chain, 890_880n + 5000n * 7n);
    const { orders, error } = await send(c, some(20), [w]);
    expect(error).toBeInstanceOf(NeedsMoney);
    expect(orders.length).toBe(7);
    expect(chain.balance(w.address)).toBe(890_880n);
  }, 20_000);

  test('several writers share the pieces, and the main one signs the rest', async () => {
    const { chain, c } = setup(), wallets = [await wallet(c, chain, 10_000_000n), await wallet(c, chain, 10_000_000n), await wallet(c, chain, 10_000_000n)];
    const { error } = await send(c, [record(0, 80, 1), ...some(60), record(0, 80, 3)], wallets);
    expect(error).toBeUndefined();
    expect(wallets.map((w) => paid(chain, w).length).sort((a, b) => a - b)).toEqual([20, 20, 22]);
    for (const t of chain.txs) if (parseRecord(t.wire)!.data[4] !== 2) expect(t.signer).toBe(wallets[0]!.address);
    const done = await c.landed(wallets.map((w) => w.address), item);
    expect(done.length).toBe(62);
  }, 30_000);

  test('stopping waits for what is signed, and a second start pays only for the rest', async () => {
    const { chain, c, node } = setup(1, { piecesPerSecond: 100 }), w = await wallet(c, chain, 100_000_000n), stop = new AbortController(), all = some(100);
    const one = await send(c, all, [w], { signal: stop.signal, onLanded: (l) => { if (l.order === 10) stop.abort(new Error('restart')); } });
    expect(String(one.error)).toContain('restart');
    expect(one.landed.length).toBe(paid(chain, w).length);
    // A new connector, as after a real restart. The old one still holds the same blockhash, so it would sign the very same transactions again.
    const next = createSolana({ network: 'solana-local', rpc: [node.url], pollMs: 40, resendMs: 150 });
    open.push(next);
    const two = await send(next, all, [w], { done: one.landed });
    expect(two.error).toBeUndefined();
    expect(two.landed.length).toBe(100 - one.landed.length);
    expect(paid(chain, w).length).toBe(100);
  }, 30_000);

  test('after a restart it waits until nothing old can land, then finds all of it, through both kinds of history', async () => {
    const { chain, c, node } = setup(1, { piecesPerSecond: 100 }), w = await wallet(c, chain, 100_000_000n), late = keyFrom(w.secret), { value, lastValid } = chain.latest();
    await send(c, some(10), [w]);
    const slow = dataTransaction(late, record(10).bytes, value, lastValid, 0n);
    // Sent before the restart, and lands only after the question began.
    setTimeout(() => chain.take(slow.wire), 1000);
    expect((await c.landed([w.address], item)).map((l) => l.order).sort((a, b) => a - b)).toEqual(upTo(11));
    const bulk = createSolana({ network: 'solana-local', rpc: [node.url], bulkHistory: node.url });
    open.push(bulk);
    expect((await bulk.landed([w.address], item)).length).toBe(11);
    expect(node.asked.getTransactionsForAddress).toBeGreaterThan(0);
    expect((await bulk.landed([w.address], newItemNumber())).length).toBe(0);
  }, 40_000);

  test('what a history service that is behind leaves out is asked for by name', async () => {
    const { chain, node, c } = setup(), w = await wallet(c, chain, 100_000_000n);
    await send(c, some(10), [w]);
    node.hook = (method) => (method === 'getTransactionsForAddress' ? { result: { data: [], paginationToken: null } } : undefined);
    const bulk = createSolana({ network: 'solana-local', rpc: [node.url], bulkHistory: node.url });
    open.push(bulk);
    expect((await bulk.landed([w.address], item)).length).toBe(10);
  }, 30_000);

  test('a number that is there twice counts once, the first that landed', async () => {
    const { chain, c } = setup(), w = await wallet(c, chain, 100_000_000n), key = keyFrom(w.secret), put = async (priority: bigint) => { const h = chain.latest(), t = dataTransaction(key, record(0).bytes, h.value, h.lastValid, priority); chain.take(t.wire); await Bun.sleep(60); return t.id; };
    const first = await put(0n);
    await put(1n);
    const done = await c.landed([w.address], item);
    expect(done.map((l) => l.tx)).toEqual([first]);
  }, 20_000);

  test('transfers: exact amounts, all of it, two equal ones, and refusals that cost nothing', async () => {
    const { chain, c } = setup(), a = await wallet(c, chain, 10_000_000n), b = await c.newWallet();
    const [x, y] = await Promise.all([c.transfer(a, b.address, 1_000_000n), c.transfer(a, b.address, 1_000_000n)]);
    const z = await c.transfer(a, b.address, 1_000_000n);
    expect(new Set([x.tx, y.tx, z.tx]).size).toBe(3);
    expect(chain.balance(b.address)).toBe(3_000_000n);
    expect(await c.transfer(b, a.address, 'all')).toMatchObject({ sent: 2_995_000n, fee: 5000n });
    expect(chain.balance(b.address)).toBe(0n);
    const count = chain.arrived.length;
    await expect(c.transfer(b, a.address, 'all')).rejects.toBeInstanceOf(NeedsMoney);
    await expect(c.transfer(a, b.address, 1000n)).rejects.toThrow('cannot receive less than');
    await expect(c.transfer(a, b.address, chain.balance(a.address) - 5000n - 1000n)).rejects.toThrow('would leave 1000');
    await expect(c.transfer(a, a.address, 1_000_000n)).rejects.toThrow('cannot pay itself');
    await expect(c.transfer(a, b.address, 0n)).rejects.toThrow();
    // Enough to send and to be received, and still the network would never take it.
    chain.balances.set(b.address, chain.least + 4_999n);
    await expect(c.transfer(b, a.address, 'all')).rejects.toBeInstanceOf(NeedsMoney);
    expect(chain.arrived.length).toBe(count);
    chain.balances.set(b.address, chain.least + 5_000n);
    expect(await c.transfer(b, a.address, 'all')).toMatchObject({ sent: chain.least });
  }, 40_000);

  test('crumbs that keep coming do not hold up a transfer of everything', async () => {
    const { chain, c, nodes } = setup(2), a = await wallet(c, chain, 10_000_000n), b = await c.newWallet(), began = Date.now();
    chain.rule = () => 'fail';
    // One lamport each 100 ms, and final half a second later.
    for (const n of nodes) n.hook = (m, p) => (m === 'getBalance' && p[0] === a.address ? { result: { context: { slot: chain.slot }, value: 10_000_000 + Math.floor((Date.now() - began + (p[1].commitment === 'finalized' ? 0 : 500)) / 100) } } : undefined);
    await expect(c.transfer(a, b.address, 'all')).rejects.toThrow('landed but failed');
    expect(Date.now() - began).toBeLessThan(6_000);
    expect(BigInt(chain.arrived[0]!.lamports!)).toBeGreaterThanOrEqual(10_000_005n - 5_000n);
  }, 60_000);

  test('a transfer that is lost until its blockhash ends is paid once', async () => {
    const { chain, c } = setup(), a = await wallet(c, chain, 10_000_000n), b = await c.newWallet();
    let first = '';
    chain.rule = (x) => { first ||= x.id; return x.id === first ? 'lose' : 'land'; };
    const t = await c.transfer(a, b.address, 2_000_000n);
    expect(t.tx).not.toBe(first);
    expect(chain.balance(b.address)).toBe(2_000_000n);
    expect(paid(chain, a).length).toBe(1);
  }, 30_000);

  test('an address of another network is refused before anything is sent', async () => {
    const { chain, nodes } = setup(2);
    for (const [network, genesis] of [['solana-testnet', '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d'], ['solana', 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG'], ['solana-local', '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d']] as const) {
      for (const n of nodes) n.genesis = genesis;
      const c = createSolana({ network, rpc: nodes.map((n) => n.url) }), w = await c.newWallet();
      open.push(c);
      chain.balances.set(w.address, 10_000_000n);
      expect(String((await send(c, some(1), [w])).error)).toContain('answers for');
      await expect(c.transfer(w, (await c.newWallet()).address, 1_000_000n)).rejects.toThrow('answers for');
    }
    for (const n of nodes) expect(n.asked.sendTransaction).toBeUndefined();
  });

  test('two addresses of one company are one voice on the main network', () => {
    // Companies that sell nodes under several names of their own.
    for (const [one, other] of [['a.quiknode.pro', 'b.quicknode.com'], ['solana-rpc.publicnode.com', 'solana.allnodes.com'], ['one.example.com', 'two.example.com']]) {
      expect(() => createSolana({ network: 'solana', rpc: [`https://${one}/x`, `https://${other}/y`] })).toThrow('two different companies');
    }
    void createSolana({ network: 'solana', rpc: ['https://solana-rpc.publicnode.com', 'https://rpc.example.com/y'] }).close();
  });

  test('no error ever holds the address of a node or a part of it', async () => {
    const { node, c } = setup(), said: string[] = [];
    const listen = async (p: Promise<unknown>) => { await p.catch((e) => { said.push(String(e), String(e.stack), JSON.stringify(e), String(e.cause)); }); };
    node.hook = () => ({ error: { code: -32600, message: `bad token ${node.token} at ${node.url}` } });
    await listen(c.height());
    node.hook = () => new Response(`forbidden ${node.token}`, { status: 403 });
    await listen(c.height());
    node.stop();
    await listen(c.balance('11111111111111111111111111111111'));
    expect(said.length).toBe(12);
    expect(said.join('\n')).not.toContain(node.token);
    expect(said.join('\n')).not.toContain(new URL(node.url).host);
  }, 30_000);

  test('without the direct program it sends over RPC and says so', async () => {
    const { chain, c } = setup(1, { route: 'direct', direct: { program: '/nowhere/tar-direct' } }), w = await wallet(c, chain, 10_000_000n);
    expect(c.route).toBe('rpc');
    expect((await send(c, some(3), [w])).orders).toEqual(upTo(3));
  }, 20_000);

  test('when no leader can be reached, the direct route falls back to RPC', async () => {
    const { chain, c } = setup(1, { route: 'direct', direct: { program: '/usr/bin/true' } }), w = await wallet(c, chain, 10_000_000n);
    expect(c.route).toBe('direct');
    expect((await send(c, some(3), [w])).orders).toEqual(upTo(3));
  }, 20_000);

  test('rates: a busy network costs more, up to the limit, and the least balance comes back', async () => {
    const { chain, c } = setup();
    const calm = await c.rates();
    expect(calm).toMatchObject({ maxContent: 3881, fixedCost: 890_880n + 15_000n, returned: 890_880n });
    expect(calm.recordCost(3881)).toBe(5000n);
    expect(() => calm.recordCost(3882)).toThrow();
    const pace = async (more: Partial<SolanaSettings>) => { const x = createSolana({ network: 'solana-local', rpc: [nodes[0]!.url], ...more }); open.push(x); return (await x.rates()).piecesPerSecond; };
    expect(await pace({})).toBe(500);
    expect(await pace({ rpcPerSecond: 50 })).toBe(40);
    expect(await pace({ rpcPerSecond: 50, route: 'direct', direct: { program: '/usr/bin/true' } })).toBe(500);
    expect(await pace({ piecesPerSecond: 1_000_000 })).toBe(1400);
    chain.price = 1_000_000;
    const busy = createSolana({ network: 'solana-local', rpc: [nodes[0]!.url], maxPriorityFee: 9000n });
    open.push(busy);
    expect((await busy.rates()).recordCost(1)).toBe(5000n + 2757n);
    chain.price = 1_000_000_000;
    const full = createSolana({ network: 'solana-local', rpc: [nodes[0]!.url], maxPriorityFee: 9000n });
    open.push(full);
    expect((await full.rates()).recordCost(1)).toBe(14_000n);
  });
});
