// One of two nodes belongs to an attacker. Whatever it says, nothing is paid twice, and nothing that is not on the chain counts as saved.
import { afterEach, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import type { Landed, RecordBytes, SendOptions, Wallet } from '../src/connector';
import { createSolana, type SolanaConnector, type SolanaSettings } from '../src/chains/solana';
import { dataTransaction, keyFrom } from '../src/chains/solana/codec';
import { openAddress } from '../src/chains/solana/direct';
import { decodeRecord, encodeRecord, newItemNumber } from '../src/format';
import { MockChain, MockNode } from './solana-mock';

const item = newItemNumber();
const record = (n: number, size = 50): RecordBytes => encodeRecord(2, item, n, randomBytes(size));
const some = (count: number) => Array.from({ length: count }, (_, n) => record(n));
const upTo = (n: number) => Array.from({ length: n }, (_, i) => i);
async function* list<T>(items: Iterable<T>) { yield* items; }

describe('Solana connector, with one node that lies', () => {
  const chains: MockChain[] = [], nodes: MockNode[] = [], open: SolanaConnector[] = [];
  afterEach(async () => {
    await Promise.all(open.splice(0).map((c) => c.close()));
    for (const n of nodes.splice(0)) n.stop();
    for (const c of chains.splice(0)) c.stop();
  });
  const connect = (urls: string[], more: Partial<SolanaSettings> = {}) => { const c = createSolana({ network: 'solana-local', rpc: urls, pollMs: 40, resendMs: 150, piecesPerSecond: 200, ...more }); open.push(c); return c; };
  /** The liar comes first, so it is the one that is asked. */
  const setup = (more: Partial<SolanaSettings> = {}, honestNodes = 1) => {
    const chain = new MockChain();
    chains.push(chain);
    const liar = new MockNode(chain), rest = Array.from({ length: honestNodes }, () => new MockNode(chain)), honest = rest[0]!;
    nodes.push(liar, ...rest);
    return { chain, liar, honest, c: connect([liar.url, ...rest.map((n) => n.url)], more) };
  };
  const wallet = async (c: SolanaConnector, chain: MockChain, lamports: bigint): Promise<Wallet> => { const w = await c.newWallet(); chain.balances.set(w.address, lamports); return w; };
  const send = async (c: SolanaConnector, records: Iterable<RecordBytes>, w: Wallet, more: Partial<SendOptions> = {}) => {
    const landed: Landed[] = [];
    let error: unknown;
    await c.send(list(records), { wallets: [w], budget: () => 1_000_000_000n, ...more, onLanded: (l) => { landed.push(l); } }).catch((e) => { error = e; });
    return { landed, error, orders: landed.map((l) => l.order).sort((a, b) => a - b) };
  };
  const paid = (chain: MockChain, w: Wallet) => chain.txs.filter((t) => t.signer === w.address);

  /** Says that every blockhash is over at once, and hands in what it got as late as it still can. */
  const buries = (chain: MockChain, liar: MockNode, way: 'height' | 'last height') => {
    chain.rule = () => (late ? 'land' : 'lose');
    let late = false;
    liar.hook = (method, p) => {
      if (method === 'sendTransaction') { const wire = new Uint8Array(Buffer.from(p[0], 'base64')); setTimeout(() => { late = true; chain.take(wire); late = false; }, 1200); }
      if (method === 'getSignatureStatuses') return { result: { context: { slot: 2 ** 40 }, value: p[0].map(() => null) } };
      if (way === 'height' && method === 'getEpochInfo') return { result: { absoluteSlot: 2 ** 40, blockHeight: 2 ** 40 } };
      if (way === 'last height' && method === 'getLatestBlockhash') return { result: { context: { slot: chain.slot }, value: { blockhash: chain.latest().value, lastValidBlockHeight: 5 } } };
      return undefined;
    };
  };
  // With one honest node nobody can tell who lies, so it stops and says so. With two honest ones it goes on.
  for (const way of ['height', 'last height'] as const) for (const honest of [1, 2]) {
    test(`a false ${way} never leads to a second payment for a piece, with ${honest} honest`, async () => {
      const { chain, liar, c } = setup({}, honest), w = await wallet(c, chain, 100_000_000n);
      buries(chain, liar, way);
      const { orders, error } = await send(c, some(10), w);
      if (honest === 2) { expect(error).toBeUndefined(); expect(orders).toEqual(upTo(10)); } else expect(String(error)).toContain('do not agree');
      await Bun.sleep(1500);
      expect(paid(chain, w).length).toBe(10);
    }, 60_000);

    test(`a false ${way} never sends a transfer twice, with ${honest} honest`, async () => {
      const { chain, liar, c } = setup({}, honest), a = await wallet(c, chain, 100_000_000n), b = await c.newWallet();
      buries(chain, liar, way);
      const sent = await c.transfer(a, b.address, 2_000_000n).then(() => 'sent', String);
      expect(sent).toContain(honest === 2 ? 'sent' : 'do not agree');
      await Bun.sleep(1500);
      expect(chain.balance(b.address)).toBe(2_000_000n);
    }, 60_000);
  }

  test('while the honest node does not answer, nothing is given up as lost', async () => {
    const { chain, liar, honest, c } = setup(), w = await wallet(c, chain, 100_000_000n);
    await c.balance(w.address);
    await c.transfer(w, (await c.newWallet()).address, 2_000_000n);
    buries(chain, liar, 'height');
    honest.hook = (method) => (['getSignatureStatuses', 'getEpochInfo', 'getLatestBlockhash'].includes(method) ? new Response('slow down', { status: 429 }) : undefined);
    const sending = send(c, some(5), w);
    await Bun.sleep(2500);
    honest.hook = () => undefined;
    expect(String((await sending).error)).toContain('do not agree');
    expect(paid(chain, w).length).toBe(6);
  }, 60_000);

  for (const honest of [1, 2]) test(`a balance that is too low never leaves money behind, with ${honest} honest`, async () => {
    const { chain, liar, c } = setup({}, honest), a = await wallet(c, chain, 100_000_000n), b = await c.newWallet();
    for (const said of [0, 2_000_000]) {
      liar.hook = (method) => (method === 'getBalance' ? { result: { context: { slot: chain.slot }, value: said } } : undefined);
      expect((await c.balance(a.address)).final).not.toBe(0n);
    }
    const sent = await c.transfer(a, b.address, 'all').then((t) => t.sent, String);
    if (honest === 2) { expect(sent).toBe(99_995_000n); expect(chain.balance(a.address)).toBe(0n); } else { expect(sent).toContain('do not agree'); expect(chain.balance(a.address)).toBe(100_000_000n); }
  }, 60_000);

  test('the word of one node that a piece is lost is not enough, also when the other one only knows the height', async () => {
    const { chain, liar, honest, c } = setup(), w = await wallet(c, chain, 100_000_000n);
    await c.balance(w.address);
    buries(chain, liar, 'last height');
    honest.hook = (method) => (method === 'getSignatureStatuses' || method === 'getSignaturesForAddress' ? new Response('', { status: 503 }) : undefined);
    const sending = send(c, some(5), w);
    await Bun.sleep(9000);
    expect(paid(chain, w).length).toBe(5);
    honest.hook = () => undefined;
    expect(String((await sending).error)).toContain('do not agree');
    expect(paid(chain, w).length).toBe(5);
  }, 90_000);

  test('a piece counts only where and when the other node sees it too', async () => {
    const { chain, liar, c } = setup({}, 2), w = await wallet(c, chain, 100_000_000n);
    chain.rule = (_, times) => (times < 4 ? 'lose' : 'land');
    liar.hook = (method, p) => (method === 'getSignatureStatuses' ? { result: { context: { slot: chain.slot }, value: p[0].map(() => ({ slot: 77, err: null, confirmationStatus: 'finalized' })) } } : undefined);
    const early: number[] = [], landed: Landed[] = [];
    await c.send(list(some(10)), { wallets: [w], budget: () => 1_000_000_000n, onLanded: (l) => { landed.push(l); if (!chain.txs.some((t) => t.id === l.tx && t.slot === l.block)) early.push(l.order); } });
    expect(landed.length).toBe(10);
    expect(early).toEqual([]);
  }, 40_000);

  test('many at once are confirmed with the list of the wallet, not with a question for each', async () => {
    const { chain, liar, honest, c } = setup({ piecesPerSecond: 1000 }), w = await wallet(c, chain, 100_000_000n);
    const { error, landed } = await send(c, some(1500), w);
    expect(error).toBeUndefined();
    expect(landed.length).toBe(1500);
    expect(landed.every((l) => chain.txs.some((t) => t.id === l.tx && t.slot === l.block))).toBe(true);
    expect(paid(chain, w).length).toBe(1500);
    expect(honest.asked.getSignatureStatuses ?? 0).toBeLessThan(10);
    expect(liar.asked.getSignaturesForAddress ?? 0).toBe(0);
  }, 60_000);

  describe('the second node is gone for a while', () => {
    const begin = async (more: Partial<SolanaSettings> = {}) => {
      const said: string[] = [], { chain, liar, honest, c } = setup({ onWait: (why) => said.push(why), ...more }), w = await wallet(c, chain, 100_000_000n), landed: Landed[] = [];
      await c.balance(w.address);
      honest.hook = () => new Response('', { status: 503 });
      const sending = (count: number) => c.send(list(some(count)), { wallets: [w], budget: () => 1_000_000_000n, onLanded: (l) => { landed.push(l); } }).then(() => 'done', (e) => String(e));
      return { chain, liar, honest, c, w, said, landed, sending };
    };
    const real = (chain: MockChain, l: Landed) => chain.txs.some((t) => t.id === l.tx && t.slot === l.block);

    test('nothing counts on the word of one, it says so once, and it goes on by itself when the other is back', async () => {
      const { chain, liar, honest, w, said, landed, sending } = await begin(), all = sending(20);
      await Bun.sleep(36_000);
      expect(paid(chain, w).length).toBe(20);
      expect(landed).toEqual([]);
      expect(said.length).toBe(1);
      expect(said[0]).toMatch(/only one node answers.*goes on by itself/);
      // After a long time a node has forgotten the short list of what it has just seen, and only its history still knows.
      const gone = new Set(paid(chain, w).map((t) => t.id)), forgets = (node: MockNode) => { node.hook = (method, p) => (method === 'getSignatureStatuses' && !p[1]?.searchTransactionHistory ? { result: { context: { slot: chain.slot }, value: p[0].map((id: string) => { const t = gone.has(id) ? undefined : chain.txs.find((x) => x.id === id); return t ? { slot: t.slot, err: null, confirmationStatus: t.slot <= chain.final ? 'finalized' : 'confirmed' } : null; }) } } : undefined); };
      for (const node of [liar, honest]) forgets(node);
      expect(await all).toBe('done');
      expect(landed.map((l) => l.order).sort((a, b) => a - b)).toEqual(upTo(20));
      expect(landed.every((l) => real(chain, l))).toBe(true);
      expect(paid(chain, w).length).toBe(20);
      expect(said.length).toBe(1);
    }, 90_000);

    test('a piece that was dropped and called saved never counts, and nothing is paid twice', async () => {
      const { chain, liar, honest, w, landed, sending } = await begin();
      let dropped = '';
      chain.rule = (t) => (t.id === (dropped ||= t.id) ? 'lose' : 'land');
      liar.hook = (method, p) => (method === 'getSignatureStatuses' ? { result: { context: { slot: chain.slot }, value: p[0].map((id: string) => ({ slot: chain.txs.find((t) => t.id === id)?.slot ?? chain.final, err: null, confirmationStatus: 'finalized' })) } } : undefined);
      const all = sending(20);
      await Bun.sleep(36_000);
      expect(landed).toEqual([]);
      honest.hook = () => undefined;
      expect(await all).toContain('do not agree');
      expect(landed.map((l) => l.order)).not.toContain(0);
      expect(landed.every((l) => real(chain, l))).toBe(true);
      expect(paid(chain, w).length).toBe(19);
    }, 120_000);

    test('no new pieces are paid for without an end meanwhile', async () => {
      const { chain, honest, w, landed, sending } = await begin({ piecesPerSecond: 1400 }), going = sending(9000);
      let before = -1;
      for (let i = 0; i < 40 && (before < 1 || before !== paid(chain, w).length); i++) { before = paid(chain, w).length; await Bun.sleep(1500); }
      expect(before).toBeGreaterThan(4000);
      expect(before).toBeLessThan(6500);
      expect(landed).toEqual([]);
      honest.hook = () => undefined;
      expect(await going).toBe('done');
      expect(landed.length).toBe(9000);
      expect(paid(chain, w).length).toBe(9000);
    }, 180_000);

    test('what a wallet holds is not believed from one node when all of it is to be moved', async () => {
      const { chain, liar, c, w } = await begin(), to = await c.newWallet();
      liar.hook = (method) => (method === 'getBalance' ? { result: { context: { slot: chain.slot }, value: 2_000_000 } } : undefined);
      expect(await c.transfer(w, to.address, 'all').then(() => 'sent', String)).toMatch(/Only one Solana node says what this wallet holds/);
      expect(paid(chain, w).length).toBe(0);
    }, 60_000);
  });

  test('after a restart, history that one node leaves out is never paid for again', async () => {
    const { chain, liar, honest, c } = setup(), w = await wallet(c, chain, 100_000_000n);
    await send(c, some(10), w);
    const without = (rows: any[], id: (r: any) => string) => rows.filter((r) => { const t = chain.txs.find((x) => x.id === id(r))!; return decodeRecord(t.wire.subarray(t.wire.length - 64 - 75, t.wire.length - 64))!.order !== 4; });
    const mine = () => chain.txs.filter((t) => t.signer === w.address && t.slot <= chain.final);
    liar.hook = (method) => (method === 'getSignaturesForAddress' ? { result: without(mine().reverse().map((t) => ({ signature: t.id, slot: t.slot, err: null })), (r) => r.signature) }
      : method === 'getTransactionsForAddress' ? { result: { data: without(mine().map((t) => ({ id: t.id, slot: t.slot, transactionIndex: 0, transaction: [Buffer.from(t.wire).toString('base64'), 'base64'], meta: { err: null, fee: Number(t.fee) } })), (r) => r.id), paginationToken: null } } : undefined);
    for (const more of [{}, { bulkHistory: liar.url }]) {
      const found = await connect([liar.url, honest.url], more).landed([w.address], item).then((l) => l.length, (e) => String(e));
      // All of it, or a clear refusal. Never nine.
      if (found !== 10) expect(found).toContain('do not agree');
    }
  }, 60_000);

  test('after a restart, a false zero or a false height never hides what is still on its way', async () => {
    const { chain, liar, honest, c } = setup(), w = await wallet(c, chain, 100_000_000n), { value, lastValid } = chain.latest(), slow = dataTransaction(keyFrom(w.secret), record(0).bytes, value, lastValid, 0n);
    liar.hook = (method) => (method === 'getBalance' ? { result: { context: { slot: chain.slot }, value: 0 } } : method === 'getEpochInfo' ? { result: { absoluteSlot: chain.final, blockHeight: 2 ** 40 } } : method === 'getLatestBlockhash' ? { result: { context: { slot: chain.slot }, value: { blockhash: value, lastValidBlockHeight: 5 } } } : undefined);
    setTimeout(() => chain.take(slow.wire), 1000);
    const found = await connect([liar.url, honest.url]).landed([w.address], item);
    expect(found.map((l) => l.order)).toEqual([0]);
  }, 60_000);

  test('after a restart, a piece that only one node has seen does not count as saved', async () => {
    const { chain, liar, honest, c } = setup(), w = await wallet(c, chain, 100_000_000n), { value, lastValid } = chain.latest();
    await send(c, some(3), w);
    // Signed by us but never on the chain, and one that somebody else made up.
    const kept = dataTransaction(keyFrom(w.secret), record(7).bytes, value, lastValid, 0n), forged = dataTransaction(keyFrom(randomBytes(32)), record(8).bytes, value, lastValid, 0n);
    forged.wire.set(keyFrom(w.secret).publicKey, 42);
    const row = (t: { wire: Uint8Array }) => ({ slot: 1001, transactionIndex: 0, transaction: [Buffer.from(t.wire).toString('base64'), 'base64'], meta: { err: null, fee: 5000 } });
    for (const more of [kept, forged]) {
      liar.hook = (method, p) => {
        const mine = chain.txs.filter((t) => t.slot <= chain.final);
        if (method === 'getSignaturesForAddress') return { result: [...mine].reverse().map((t) => ({ signature: t.id, slot: t.slot, err: null as unknown })).concat({ signature: more.id, slot: 1001, err: null }) };
        if (method === 'getTransaction' && p[0] === more.id) return { result: row(more) };
        if (method === 'getTransactionsForAddress') return { result: { data: [row(more), ...mine.map((t) => ({ ...row(t), slot: t.slot }))], paginationToken: null } };
        return undefined;
      };
      for (const how of [{}, { bulkHistory: liar.url }]) {
        const found = await connect([liar.url, honest.url], how).landed([w.address], item).then((l) => l.map((x) => x.order).sort(), (e) => String(e));
        if (typeof found === 'string') expect(found).toContain('do not agree'); else expect(found).toEqual([0, 1, 2]);
      }
    }
  }, 150_000);

  test('other content under a known ID is never read', async () => {
    const { chain, liar, honest, c } = setup(), w = await wallet(c, chain, 100_000_000n);
    const { landed: [l] } = await send(c, some(1), w), real = chain.txs.find((t) => t.id === l!.tx)!, other = dataTransaction(keyFrom(randomBytes(32)), record(0).bytes, chain.latest().value, 1, 0n);
    const swapped = other.wire.slice(); swapped.set(real.wire.subarray(real.wire.length - 64), swapped.length - 64);
    for (const wire of [other.wire, swapped]) {
      liar.hook = (method) => (method === 'getTransaction' ? { result: { slot: real.slot, transaction: [Buffer.from(wire).toString('base64'), 'base64'], meta: { err: null, fee: 5000 } } }
        : method === 'getBlock' ? { result: { transactions: [{ transaction: [Buffer.from(wire).toString('base64'), 'base64'], meta: { err: null, fee: 5000 } }] } } : undefined);
      expect((await c.read(l!.tx, l!.block))!.signer).toBe(w.address);
      expect(await connect([liar.url]).read(l!.tx, l!.block)).toBeNull();
    }
    // A false slot or a false failure is asked again elsewhere.
    liar.hook = (method) => (method === 'getTransaction' ? { result: { slot: 5, transaction: [Buffer.from(real.wire).toString('base64'), 'base64'], meta: { err: { InstructionError: [0, 'Custom'] }, fee: 5000 } } } : undefined);
    expect((await c.read(l!.tx, l!.block))!.block).toBe(real.slot);
  }, 40_000);

  test('a false price for the least balance or for a landed piece changes nothing', async () => {
    const { chain, liar, c } = setup(), w = await wallet(c, chain, 100_000_000n);
    liar.hook = (method, p) => (method === 'getMinimumBalanceForRentExemption' ? { result: 10_000_000_000 }
      : method === 'getTransaction' ? (() => { const t = chain.txs.find((x) => x.id === p[0] && x.slot <= chain.final); return { result: t ? { slot: t.slot, transaction: [Buffer.from(t.wire).toString('base64'), 'base64'], meta: { err: null, fee: 9_000_000 } } : null }; })() : undefined);
    const { error, landed } = await send(c, some(5), w);
    expect(error).toBeUndefined();
    expect(landed.map((l) => l.fee)).toEqual(Array(5).fill(5000n));
    expect((await c.rates()).fixedCost).toBeLessThan(2_000_000n);
  }, 40_000);

  test('the direct sender never opens a line to a machine that is not on the open internet', () => {
    for (const a of ['127.0.0.1:8787', '10.0.0.5:22', '192.168.1.1:80', '172.16.0.1:80', '169.254.169.254:80', '100.64.1.1:1', '0.0.0.0:1', '224.0.0.1:5', '[::1]:80', '[fd00::1]:80', '[fe80::1]:80', 'localhost:80', 'example.com:80', '']) expect(openAddress(a)).toBe(false);
    for (const a of ['64.130.50.1:8009', '172.32.0.1:8009', '[2a01:4f8::1]:8009']) expect(openAddress(a)).toBe(true);
  });
});
