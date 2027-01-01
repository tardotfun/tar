// A payment with bytes written beside it, and the way home for what was set aside for records.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import { NeedsMoney, type RecordBytes, type Wallet } from '../src/connector';
import type { BitcoinConnector } from '../src/chains/bitcoin/index';
import { revealWeight } from '../src/chains/bitcoin/entry';
import { decodeTx, feeFor, hex, idOf, scriptOf, type Tx } from '../src/chains/bitcoin/tx';
import { encodeRecord } from '../src/format/record';
import { LocalChain, program, temporary, wait, within } from './bitcoin-local';

const COIN = 100_000_000n, bytes = (n: number) => new Uint8Array(randomBytes(n)), text = () => `0x${hex.encode(bytes(32))}`, hexOf = (t: string) => hex.encode(new TextEncoder().encode(t));
const order = (t: string) => ({ data: `0x${hexOf(t)}`, gas: 0 });

describe.skipIf(!program)('payments with data', () => {
  let chain: LocalChain;
  const open: BitcoinConnector[] = [], folders: string[] = [];
  const folder = () => { const f = temporary('logs'); folders.push(f); return f; };
  const until = async (what: () => boolean | Promise<boolean>, ms = 20_000) => { for (const end = Date.now() + ms; !(await what());) { if (Date.now() > end) throw new Error(`Waited too long for: ${what}`); await wait(20); } };
  beforeAll(async () => { chain = await LocalChain.start(18503); }, 60_000);
  afterAll(async () => { for (const c of open) await c.close(); await chain?.stop(); for (const f of folders) rmSync(f, { recursive: true, force: true }); }, 60_000);

  const begin = (many: boolean, rate: number, finalBlocks = 1) => {
    const m = chain.market(rate, many), logs = folder();
    let c: BitcoinConnector;
    const start = () => { c = chain.connector(logs, { nodes: m.nodes, finalBlocks }); open.push(c); return c; };
    start();
    return { m, get c() { return c; }, again: async (lose = false) => { await c.close(); if (lose) rmSync(logs, { recursive: true, force: true }); return start(); } };
  };
  const on = async (tx: string): Promise<Tx> => decodeTx(hex.decode(await chain.call('getrawtransaction', [tx])));
  const feeOf = async (id: string): Promise<bigint> => {
    const waiting = await chain.call('getmempoolentry', [id]).catch(() => null), t = waiting ? null : await chain.call('getrawtransaction', [id, 2]);
    return BigInt(Math.round((waiting ? waiting.fees.base : t.fee) * 1e8));
  };
  const fails = (p: Promise<unknown>) => p.then(() => { throw new Error('It did not fail'); }, (e) => e);
  /** The payment, then the text, then the change. */
  const exactly = (t: Tx, to: string, amount: bigint, words: string, w: Wallet, change: bigint) => {
    expect(t.outs.map((o) => [o.value, hex.encode(o.script)])).toEqual([[amount, hex.encode(scriptOf('bitcoin-local', to)!)], [0n, `6a42${hexOf(words)}`], [change, hex.encode(scriptOf('bitcoin-local', w.address)!)]]);
  };
  /** Of `n` records one is published, and the others are only set aside. Then the program stops. */
  async function halfway(x: ReturnType<typeof begin>, n: number, size = 3000): Promise<{ w: Wallet; given: bigint; prepared: string; written: string; aside: bigint }> {
    const w = await x.c.newWallet(), item = bytes(16), list: RecordBytes[] = Array.from({ length: n }, (_, i) => encodeRecord(2, item, i, bytes(size))), given = COIN, stop = new AbortController(), one = feeFor(revealWeight(list[0]!.bytes.length), BigInt(x.m.rate * 1000));
    await chain.give(w.address, given); await chain.mine(5);
    let limit = given;
    const work = x.c.send(list, { wallets: [w], budget: () => limit, signal: stop.signal, onLanded: () => {} }).then(() => null, (e) => e);
    await until(() => x.m.sent.length === 1);
    const prepared = idOf(decodeTx(hex.decode(x.m.sent[0]!)));
    limit = await feeOf(prepared) + one * 3n / 2n;
    await chain.mine();
    await until(() => x.m.sent.length === 2);
    stop.abort(new Error('stop')); await work; await x.again();
    return { w, given, prepared, written: idOf(decodeTx(hex.decode(x.m.sent[1]!))), aside: (await on(prepared)).outs.slice(1, n).reduce((a, o) => a + o.value, 0n) };
  }

  for (const many of [false, true]) {
    const nodes = many ? 'a plain node and two public ones' : 'one node';
    test(`the amount, the text and the change, in this order, and only once, ${nodes}`, async () => {
      const x = begin(many, 3), w = await x.c.newWallet(), to = (await x.c.newWallet()).address, words = text(), call = order(words);
      await chain.give(w.address, COIN);
      const paid = await chain.mining(x.c.transfer(w, to, 70_000n, call));
      expect(paid.sent).toBe(70_000n);
      expect(paid.fee).toBe(await feeOf(paid.tx));
      exactly(await on(paid.tx), to, 70_000n, words, w, COIN - 70_000n - paid.fee);
      expect(await x.c.balance(w.address)).toEqual({ final: COIN - 70_000n - paid.fee, pending: 0n });
      // Asked for again, at once, after a restart and with a lost log.
      expect(await Promise.all([x.c.transfer(w, to, 70_000n, call), x.c.transfer(w, to, 70_000n, { ...call, data: call.data.toUpperCase().replace('0X', '0x') })])).toEqual([paid, paid]);
      for (const lose of [false, true]) { await x.again(lose); expect(await chain.mining(x.c.transfer(w, to, 70_000n, call))).toEqual(paid); }
      // Without the text, with another one, and with another amount it is something else.
      const others: string[] = [];
      for (const [amount, c] of [[70_000n, undefined], [70_000n, order(text())], [80_000n, call]] as const) others.push((await chain.mining(x.c.transfer(w, to, amount, c))).tx);
      expect(new Set([paid.tx, ...others]).size).toBe(4);
      expect((await x.c.balance(to)).final).toBe(290_000n);
    }, 120_000);

    test(`a fee that is too low goes up, and the amount and the text stay, ${nodes}`, async () => {
      const x = begin(many, 2), w = await x.c.newWallet(), to = (await x.c.newWallet()).address, words = text();
      await chain.give(w.address, 150_000n); await chain.give(w.address, 90_000n);
      // Everything but the cost. Only the change can pay for more.
      const amount = 240_000n - await x.c.callCost(0, w.address), work = x.c.transfer(w, to, amount, order(words));
      await until(() => x.m.sent.length === 1);
      x.m.rate = 3.9; await chain.only();
      await until(() => x.m.sent.length === 2);
      const paid = await chain.mining(work), [a, b] = x.m.sent.map((r) => decodeTx(hex.decode(r))) as [Tx, Tx], change = (t: Tx) => t.outs[2]?.value ?? 0n;
      expect(paid.tx).toBe(idOf(b));
      expect(paid.sent).toBe(amount);
      expect(a.outs.slice(0, 2)).toEqual(b.outs.slice(0, 2));
      expect(change(b)).toBeLessThan(change(a));
      if (change(b)) exactly(b, to, amount, words, w, 240_000n - amount - paid.fee);
      expect((await x.c.balance(to)).final).toBe(amount);
      // One more time, now from a second version.
      expect(await x.c.transfer(w, to, amount, order(words))).toEqual(paid);
    }, 120_000);

    for (const when of ['signed, and nobody has heard of it', 'sent, and the log is gone', 'in a block, and the log is gone']) test(`stopped when it is ${when}, ${nodes}`, async () => {
      const x = begin(many, 2), w = await x.c.newWallet(), to = (await x.c.newWallet()).address, call = order(text());
      await chain.give(w.address, COIN);
      x.m.offline = when.startsWith('signed');
      const first = fails(x.c.transfer(w, to, 70_000n, call));
      if (x.m.offline) await wait(1_000); else await until(async () => (await chain.pool()).length === 1);
      const gone = x.m.offline ? undefined : (await chain.pool())[0];
      await x.c.close(); await first;
      if (when.startsWith('in a block')) await chain.mine();
      x.m.offline = false;
      await x.again(!!gone);
      const paid = await chain.mining(x.c.transfer(w, to, 70_000n, call));
      if (gone) expect(paid.tx).toBe(gone);
      expect(x.m.sent).toHaveLength(1);
      expect([(await x.c.balance(to)).final, (await x.c.balance(w.address)).final]).toEqual([70_000n, COIN - 70_000n - paid.fee]);
    }, 120_000);

    test(`what is set aside goes home, then to another address, and nothing stays behind, ${nodes}`, async () => {
      const x = begin(many, 5), { w, given, prepared, written, aside } = await halfway(x, 4), to = (await x.c.newWallet()).address;
      const known = (await x.c.inWork(w.address)).ready;
      expect(known).toBe(aside + await feeOf(written));
      // The published one may take its time. Nobody waits for it.
      const work = x.c.gather(w);
      await until(() => x.m.sent.length === 3);
      const home = idOf(decodeTx(hex.decode(x.m.sent[2]!)));
      await chain.only(home);
      const got = (await work)!;
      expect(got.fee).toBe(await feeOf(home));
      expect(await chain.pool()).toEqual([written]);
      await chain.mine();
      expect(await x.c.gather(w)).toBeNull();
      const all = given - await feeOf(prepared) - await feeOf(written) - got.fee;
      expect(await x.c.balance(w.address)).toEqual({ final: all, pending: 0n });
      expect((await x.c.inWork(w.address)).ready).toBe(0n);
      const amount = all - await x.c.callCost(0, w.address), paid = await chain.mining(x.c.transfer(w, to, amount, order(text()))), rest = all - amount - paid.fee;
      // The published record gave a little back. That coin lies beside the change.
      const sent = await on(paid.tx), value = async (i: { tx: string; vout: number }) => (await on(i.tx)).outs[i.vout]!.value, ins = (await Promise.all(sent.ins.map(value))).reduce((a, b) => a + b, 0n);
      expect(sent.outs[2]!.value).toBe(ins - amount - paid.fee);
      expect(await x.c.balance(w.address)).toEqual({ final: rest, pending: 0n });
      const last = await chain.mining(x.c.transfer(w, to, 'all'));
      expect(last.sent + last.fee).toBe(rest);
      expect(await x.c.balance(w.address)).toEqual({ final: 0n, pending: 0n });
    }, 120_000);

    test(`stopped on the way home, ${nodes}: the same one is finished, and its fee is told`, async () => {
      for (const offline of [true, false]) {
        const x = begin(many, 5), { w, given, prepared, written } = await halfway(x, 4);
        x.m.offline = offline;
        const first = fails(x.c.gather(w));
        if (offline) await wait(1_500); else await until(() => x.m.sent.length === 3);
        await x.c.close(); await first;
        x.m.offline = false;
        await x.again();
        const got = (await chain.mining(x.c.gather(w)))!;
        await chain.mine();
        expect(x.m.sent).toHaveLength(3);
        expect(got.fee).toBe(await feeOf(idOf(decodeTx(hex.decode(x.m.sent[2]!)))));
        expect((await x.c.balance(w.address)).final).toBe(given - await feeOf(prepared) - await feeOf(written) - got.fee);
        await x.again();
        expect(await x.c.gather(w)).toBeNull();
      }
    }, 120_000);
  }

  for (const many of [false, true]) test(`the fee on the way home goes up, and it ends only when it is deep enough, ${many ? 'a plain node and two public ones' : 'one node'}`, async () => {
    const x = begin(many, 2, 3), { w, given, prepared, written } = await halfway(x, 4);
    let got: { fee: bigint } | null | undefined;
    const work = x.c.gather(w).then((g) => { got = g; });
    await until(() => x.m.sent.length === 3);
    x.m.rate = 9; await chain.only();
    await until(() => x.m.sent.length === 4);
    const [a, b] = x.m.sent.slice(2).map((r) => decodeTx(hex.decode(r))) as [Tx, Tx], home = hex.encode(scriptOf('bitcoin-local', w.address)!);
    expect(b.ins.map((i) => `${i.tx}:${i.vout}`).sort()).toEqual(a.ins.map((i) => `${i.tx}:${i.vout}`).sort());
    expect(b.outs.map((o) => hex.encode(o.script))).toEqual([home]);
    expect(b.outs[0]!.value).toBeLessThan(a.outs[0]!.value);
    await chain.only(idOf(b));
    for (let i = 0; i < 2; i++) { await wait(700); expect(got).toBeUndefined(); await chain.only(); }
    await within(work);
    expect(got!.fee).toBe(await feeOf(idOf(b)));
    await chain.mine(3);
    expect(await x.c.balance(w.address)).toEqual({ final: given - await feeOf(prepared) - await feeOf(written) - got!.fee, pending: 0n });
    expect(await x.c.gather(w)).toBeNull();
    expect(x.m.sent).toHaveLength(4);
  }, 120_000);

  test('twice at once, and with the log lost: one way home', async () => {
    const x = begin(false, 5), { w } = await halfway(x, 4);
    const both = await chain.mining(Promise.all([x.c.gather(w), x.c.gather(w)]));
    expect(both.filter(Boolean)).toHaveLength(1);
    expect(x.m.sent).toHaveLength(3);
    const before = await x.c.balance(w.address);
    await x.again(true);
    expect(await x.c.gather(w)).toBeNull();
    expect(await x.c.balance(w.address)).toEqual(before);
  }, 120_000);

  test('nothing is set aside, or it is worth less than bringing it home', async () => {
    const x = begin(false, 1), w = await x.c.newWallet();
    await chain.give(w.address, COIN);
    expect(await x.c.gather(w)).toBeNull();
    const { w: other } = await halfway(x, 3, 200);
    await chain.mine();
    x.m.rate = 200;
    expect(await x.c.gather(other)).toBeNull();
    x.m.rate = 1;
    expect(await chain.mining(x.c.gather(other))).not.toBeNull();
  }, 120_000);

  test('the cost counts every coin that may have to go along, and leaves room for a higher fee', async () => {
    const x = begin(false, 4), w = await x.c.newWallet(), to = (await x.c.newWallet()).address;
    expect(await x.c.callCost(0)).toBeGreaterThan(0n);
    for (let i = 0; i < 6; i++) await chain.give(w.address, 20_000n);
    const cost = await x.c.callCost(0, w.address), paid = await chain.mining(x.c.transfer(w, to, 120_000n - cost, order(text())));
    expect((await on(paid.tx)).ins).toHaveLength(6);
    expect(cost).toBeGreaterThanOrEqual(2n * paid.fee);
    expect(cost).toBeLessThan(2n * paid.fee + 600n);
  }, 120_000);

  test('too little money asks for it and signs nothing, and wrong data is refused', async () => {
    const x = begin(false, 2), w = await x.c.newWallet(), to = (await x.c.newWallet()).address, call = order(text());
    await chain.give(w.address, 50_000n);
    expect(await fails(x.c.transfer(w, to, 50_000n, call))).toBeInstanceOf(NeedsMoney);
    await x.again();
    expect(x.m.sent).toHaveLength(0);
    expect((await x.c.balance(w.address)).final).toBe(50_000n);
    for (const data of ['', '0x', '0x1', 'ab', '0xzz', `0x${'00'.repeat(81)}`]) await expect(x.c.transfer(w, to, 5_000n, { data, gas: 0 })).rejects.toThrow('1 to 80 bytes');
    await expect(x.c.transfer(w, to, 'all', call)).rejects.toThrow('exact amount');
    // The longest one is passed on by a normal node too.
    const long = await chain.mining(x.c.transfer(w, to, 5_000n, { data: `0x${'61'.repeat(80)}`, gas: 0 }));
    expect(hex.encode((await on(long.tx)).outs[1]!.script)).toBe(`6a4c50${'61'.repeat(80)}`);
  }, 120_000);
});
