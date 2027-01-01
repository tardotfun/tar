// Money that is prepared for records and not used yet. Together with the balance it must always be everything that was given, less the fees that are paid.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import { NeedsMoney, type Landed, type RecordBytes, type Wallet } from '../src/connector';
import type { BitcoinConnector } from '../src/chains/bitcoin/index';
import { revealWeight } from '../src/chains/bitcoin/entry';
import { COIN_WEIGHT, decodeTx, DUST, feeFor, hex, idOf } from '../src/chains/bitcoin/tx';
import { encodeRecord } from '../src/format/record';
import { LocalChain, program, temporary, wait, within } from './bitcoin-local';

const bytes = (n: number) => new Uint8Array(randomBytes(n)), records = (item: Uint8Array, n: number, size = 3000): RecordBytes[] => Array.from({ length: n }, (_, i) => encodeRecord(2, item, i, bytes(size)));

describe.skipIf(!program)('money in work', () => {
  let chain: LocalChain;
  const open: BitcoinConnector[] = [], folders: string[] = [];
  const folder = () => { const f = temporary('logs'); folders.push(f); return f; };
  const until = async (what: () => boolean | Promise<boolean>, ms = 20_000) => { for (const end = Date.now() + ms; !(await what());) { if (Date.now() > end) throw new Error(`Waited too long for: ${what}`); await wait(20); } };
  beforeAll(async () => { chain = await LocalChain.start(18483); }, 60_000);
  afterAll(async () => { for (const c of open) await c.close(); await chain?.stop(); for (const f of folders) rmSync(f, { recursive: true, force: true }); }, 60_000);

  const feeOf = async (id: string): Promise<bigint> => {
    const waiting = await chain.call('getmempoolentry', [id]).catch(() => null), t = waiting ? null : await chain.call('getrawtransaction', [id, 2]);
    return BigInt(Math.round((waiting ? waiting.fees.base : t.fee) * 1e8));
  };
  const begin = (many: boolean, rate: number, finalBlocks = 6) => {
    const m = chain.market(rate, many), logs = folder();
    let c: BitcoinConnector;
    const start = () => { c = chain.connector(logs, { nodes: m.nodes, finalBlocks }); open.push(c); return c; };
    start();
    return {
      m, get c() { return c; },
      again: async () => { await c.close(); return start(); },
      /** Writes until `what`, and then the program stops in the middle. */
      until: async (w: Wallet, list: RecordBytes[], what: () => boolean | Promise<boolean>) => { const stop = new AbortController(), work = c.send(list, { wallets: [w], budget: () => 10n ** 9n, onLanded: () => {}, signal: stop.signal }); work.catch(() => {}); await until(what); stop.abort(new Error('stop')); await work.catch(() => {}); await c.close(); return start(); },
    };
  };
  const finish = async (work: Promise<unknown>) => { let done = false; void work.finally(() => { done = true; }).catch(() => {}); while (!done) { await chain.mine(); await wait(80); } await work; };
  const ids = (m: { sent: string[] }) => m.sent.map((raw) => idOf(decodeTx(hex.decode(raw))));
  /** What the preparing transaction set aside for its first `n` outputs. */
  const aside = (raw: string, n: number): bigint => decodeTx(hex.decode(raw)).outs.slice(0, n).reduce((a, o) => a + o.value, 0n);
  const all = async (c: BitcoinConnector, w: Wallet) => { const b = await c.balance(w.address), i = await c.inWork(w.address); expect(i.change).toBe(0n); return { ready: i.ready, sum: b.final + b.pending + i.ready }; };

  for (const many of [false, true]) {
    const nodes = many ? 'a plain node and two public ones' : 'one node';
    test(`a restart between the two steps, ${nodes}: everything is still there, and it goes on without more money`, async () => {
      const x = begin(many, 10), w = await x.c.newWallet(), item = bytes(16), list = records(item, 4), landed: Landed[] = [];
      // Today's cost and a tenth more.
      const rates = await x.c.rates(), base = list.reduce((n, r) => n + rates.recordCost(r.bytes.length - 25), rates.fixedCost), given = base * 11n / 10n;
      await chain.give(w.address, given); await chain.mine(5);
      expect(await all(x.c, w)).toEqual({ ready: 0n, sum: given });
      await x.until(w, list, () => x.m.sent.length === 1);
      const fee = await feeOf(ids(x.m)[0]!), ready = aside(x.m.sent[0]!, 4);
      // Waiting for its block, and with one block.
      expect(await all(x.c, w)).toEqual({ ready, sum: given - fee });
      expect((await x.c.balance(w.address)).final).toBe(0n);
      await chain.mine();
      await x.again();
      expect(await all(x.c, w)).toEqual({ ready, sum: given - fee });
      // A save that has begun does not lack anything at the same price.
      expect(given - fee).toBeGreaterThanOrEqual(base);
      // A stop in the hour after publishing: what the records used up counts until they are final, and the rest that came back is in the balance.
      await x.until(w, list, () => x.m.sent.length === 5);
      const paid = (await Promise.all(ids(x.m).map(feeOf))).reduce((a, b) => a + b, 0n);
      expect(await all(x.c, w)).toEqual({ ready: paid - fee, sum: given - fee });
      for (let i = 0; i < 5; i++) {
        await chain.mine(); await x.again();
        expect(await all(x.c, w)).toEqual({ ready: paid - fee, sum: given - fee });
      }
      await finish(x.c.send(list, { wallets: [w], budget: () => given, onLanded: (l) => { landed.push(l); } }));
      expect(landed.length).toBe(4);
      expect(x.m.sent.length).toBe(5);
      expect(await all(x.c, w)).toEqual({ ready: 0n, sum: given - paid });
    }, 120_000);

    test(`the price rises by 35% and comes back, ${nodes}: what is prepared counts all the time`, async () => {
      const x = begin(many, 10), w = await x.c.newWallet(), list = records(bytes(16), 3), landed: Landed[] = [], rates = await x.c.rates();
      const given = list.reduce((n, r) => n + rates.recordCost(r.bytes.length - 25), rates.fixedCost) * 11n / 10n;
      await chain.give(w.address, given); await chain.mine(5);
      await x.until(w, list, () => x.m.sent.length === 1);
      await chain.mine();
      const ready = aside(x.m.sent[0]!, 3), sum = given - await feeOf(ids(x.m)[0]!);
      for (const rate of [13.5, 10]) { x.m.rate = rate; await x.again(); expect(await all(x.c, w)).toEqual({ ready, sum }); }
      const work = x.c.send(list, { wallets: [w], budget: () => given, onLanded: (l) => { landed.push(l); } });
      await finish(work);
      expect(landed.length).toBe(3);
    }, 120_000);

    for (const [name, rate] of [['rises by 35%', 13.5], ['doubles', 20]] as const) test(`the price ${name} and stays, ${nodes}: only what is missing beside the prepared amounts is asked for`, async () => {
      const x = begin(many, 10, 1), w = await x.c.newWallet(), list = records(bytes(16), 3), landed: Landed[] = [], size = list[0]!.bytes.length;
      const given = 3n * (feeFor(revealWeight(size), 12_500n) + DUST + 1n) + 4_000n;
      await chain.give(w.address, given);
      await x.until(w, list, () => x.m.sent.length === 1);
      await chain.mine();
      const ready = aside(x.m.sent[0]!, 3), loose = given - ready - await feeOf(ids(x.m)[0]!);
      x.m.rate = rate;
      const now = BigInt(rate * 1000);
      let asked = 0n;
      for (let times = 0; landed.length < 3; times++) {
        if (times > 3) throw new Error('It asks again and again');
        const e = await within(chain.mining(x.c.send(list, { wallets: [w], done: [...landed], budget: () => 10n ** 9n, onLanded: (l) => { landed.push(l); } })).then(() => null, (x) => x));
        if (!e) break;
        expect(e).toBeInstanceOf(NeedsMoney);
        asked += e.needed;
        await chain.give(w.address, e.needed);
      }
      // What all of them need now, less what was there, and one coin more for each time.
      const coin = feeFor(COIN_WEIGHT, now), lacks = 3n * (feeFor(revealWeight(size), now) + coin + DUST) - ready;
      expect(asked).toBeGreaterThan(0n);
      expect(asked).toBeLessThanOrEqual(lacks + 3n * coin);
      expect((await all(x.c, w)).sum).toBeLessThanOrEqual(loose + 3n * (2n * coin + DUST));
    }, 120_000);

    test(`the price rises while the preparing transaction waits, ${nodes}: the amounts in it are not asked for again`, async () => {
      const x = begin(many, 10, 1), w = await x.c.newWallet(), list = records(bytes(16), 3), size = list[0]!.bytes.length, given = 3n * (feeFor(revealWeight(size), 12_500n) + DUST + 1n) + 4_000n;
      await chain.give(w.address, given);
      const work = x.c.send(list, { wallets: [w], budget: () => 10n ** 9n, onLanded: () => {} }).then(() => null, (e) => e);
      await until(() => x.m.sent.length === 1);
      let said = false; void work.then(() => { said = true; });
      x.m.rate = 40; await chain.only();
      await wait(1_500);
      // Its own change is on its way too, and the next blocks may still take it. After six blocks nobody waits for that any more.
      expect(said).toBe(false);
      for (let i = 0; i < 5; i++) await chain.only();
      const e = await within(work);
      expect(e).toBeInstanceOf(NeedsMoney);
      // The fee of a transaction with about 300 vbytes, and a coin that pays for itself.
      expect(e.needed).toBeLessThan(400n * 40n);
      // Exactly that much is enough to go on.
      await chain.only(await chain.call('sendtoaddress', [w.address, (Number(e.needed) / 1e8).toFixed(8)], 'miner'));
      const stop = new AbortController(), again = x.c.send(list, { wallets: [w], budget: () => 10n ** 9n, onLanded: () => {}, signal: stop.signal });
      again.catch(() => {});
      await until(() => x.m.sent.length === 2);
      stop.abort(new Error('stop')); await again.catch(() => {});
      expect(aside(x.m.sent[1]!, 3)).toBe(aside(x.m.sent[0]!, 3));
      await chain.mine();
    }, 120_000);

    test(`the price rises while a record waits for its block, ${nodes}: after six blocks only the higher fee is asked for`, async () => {
      const x = begin(many, 10, 1), w = await x.c.newWallet(), list = records(bytes(16), 1, 20_000), size = list[0]!.bytes.length, landed: Landed[] = [];
      await chain.give(w.address, feeFor(revealWeight(size), 12_500n) + DUST + 2_500n);
      const send = (budget = 10n ** 9n) => x.c.send(list, { wallets: [w], budget: () => budget, onLanded: (l) => { landed.push(l); } }).then(() => null, (e) => e), work = send();
      await until(() => x.m.sent.length === 1);
      await chain.mine();
      await until(() => x.m.sent.length === 2);
      const first = decodeTx(hex.decode(x.m.sent[1]!)), held = aside(x.m.sent[0]!, 1);
      x.m.rate = 30;
      let said = false; void work.then(() => { said = true; });
      for (let i = 0; i < 5; i++) await chain.only();
      await wait(1_000);
      expect(said).toBe(false);
      await chain.only();
      const e = await within(work), coin = feeFor(COIN_WEIGHT, 30_000n);
      expect(e).toBeInstanceOf(NeedsMoney);
      // What was set aside is not asked for again.
      expect(e.needed).toBeLessThanOrEqual(feeFor(revealWeight(size), 30_000n) + coin + DUST - held);
      await chain.only(await chain.call('sendtoaddress', [w.address, (Number(e.needed) / 1e8).toFixed(8)], 'miner'));
      const again = send();
      await until(() => x.m.sent.length === 3);
      const second = decodeTx(hex.decode(x.m.sent[2]!));
      expect(second.ins[0]!.tx).toBe(first.ins[0]!.tx);
      expect(await within(chain.mining(again))).toBeNull();
      expect(landed.map((l) => l.tx)).toEqual([idOf(second)]);
    }, 120_000);

    test(`a stranger sends small coins all the time, ${nodes}: what is missing is said all the same`, async () => {
      const x = begin(many, 10), w = await x.c.newWallet(), list = records(bytes(16), 1, 20_000);
      await chain.give(w.address, 20_000n); await chain.mine(5);
      // The first one is there before anything is asked.
      await chain.give(w.address, 1_200n);
      let done = false;
      const work = x.c.send(list, { wallets: [w], budget: () => 10n ** 9n, onLanded: () => {} }).then(() => null, (e) => e).finally(() => { done = true; });
      for (let i = 0; i < 8 && !done; i++) { await chain.give(w.address, 1_200n); await wait(150); }
      // None of those coins is final yet, and no block comes any more. So this is still the same question, with time for a slow computer.
      expect(await within(work)).toBeInstanceOf(NeedsMoney);
      expect(x.m.sent).toHaveLength(0);
    }, 120_000);

    test(`an amount that does not even pay the lowest price does not count, ${nodes}`, async () => {
      const x = begin(many, 10, 1), w = await x.c.newWallet(), [one, two] = records(bytes(16), 2) as [RecordBytes, RecordBytes];
      await chain.give(w.address, 200_000n);
      await x.until(w, [one], () => x.m.sent.length === 1);
      x.m.rate = 20;
      await chain.give(w.address, 200_000n);
      await x.until(w, [two], () => x.m.sent.length === 2);
      const [cheap, dear] = [aside(x.m.sent[0]!, 1), aside(x.m.sent[1]!, 1)];
      expect((await x.c.inWork(w.address)).ready).toBe(cheap + dear);
      x.m.floor = 16; expect((await x.c.inWork(w.address)).ready).toBe(many ? cheap + dear : dear);
      x.m.floor = 60; expect((await x.c.inWork(w.address)).ready).toBe(many ? cheap + dear : 0n);
      x.m.floor = 0; expect((await x.c.inWork(w.address)).ready).toBe(cheap + dear);
    }, 120_000);

    test(`a reorganisation, ${nodes}: never counted twice`, async () => {
      const x = begin(many, 2), w = await x.c.newWallet(), list = records(bytes(16), 2), given = 100_000n;
      await chain.give(w.address, given); await chain.mine(5);
      // Two versions of the preparing transaction. First the second one is in a block, and after a reorganisation the first one.
      const stop = x.until(w, list, () => x.m.sent.length === 2);
      await until(() => x.m.sent.length === 1);
      x.m.rate = 9; await chain.only();
      await stop;
      const ready = aside(x.m.sent[0]!, 2), [first, second] = ids(x.m) as [string, string];
      expect(aside(x.m.sent[1]!, 2)).toBe(ready);
      await chain.only(second);
      expect(await all(x.c, w)).toEqual({ ready, sum: given - await feeOf(second) });
      await chain.call('invalidateblock', [await chain.call('getbestblockhash')]);
      await chain.only(x.m.sent[0]!);
      expect(await all(x.c, w)).toEqual({ ready, sum: given - await feeOf(first) });
      // The records are written. Then the blocks with them and with the preparing transaction disappear, and both wait again.
      x.m.rate = 2;
      const at = await chain.call('getbestblockhash'), before = x.m.sent.length;
      await x.until(w, list, async () => x.m.sent.length >= before + 2 && (await chain.pool()).length === 2);
      const one = await feeOf(first), spent = (await Promise.all((await chain.pool()).map(feeOf))).reduce((a, b) => a + b, 0n), same = { ready: spent, sum: given - one };
      expect(await all(x.c, w)).toEqual(same);
      await chain.mine();
      expect(await all(x.c, w)).toEqual(same);
      await chain.call('invalidateblock', [at]);
      expect((await chain.pool()).length).toBe(3);
      expect(await all(x.c, w)).toEqual(same);
      await chain.only(); await chain.only();
      expect(await all(x.c, w)).toEqual(same);
    }, 120_000);

    test(`what is taken back does not count any more, ${nodes}`, async () => {
      const x = begin(many, 5), w = await x.c.newWallet(), home = (await x.c.newWallet()).address, list = records(bytes(16), 2);
      await chain.give(w.address, 100_000n); await chain.mine(5);
      await x.until(w, list, () => x.m.sent.length === 1);
      await chain.mine();
      expect((await x.c.inWork(w.address)).ready).toBeGreaterThan(0n);
      const back = x.c.transfer(w, home, 'all');
      await until(() => x.m.sent.length === 2);
      expect((await x.c.inWork(w.address)).ready).toBe(0n);
      await finish(back);
      expect(await all(x.c, w)).toEqual({ ready: 0n, sum: 0n });
    }, 120_000);
  }
});
