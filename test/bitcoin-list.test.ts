// What lies on the disk beside a wallet decides nothing by itself. Something is signed again only for the places and amounts that this wallet signed before.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { appendFileSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { OverLimit, type Landed, type RecordBytes, type Wallet } from '../src/connector';
import { Changed } from '../src/chains/list';
import type { BitcoinConnector } from '../src/chains/bitcoin/index';
import { preparedKey } from '../src/chains/bitcoin/entry';
import { decodeTx, encodeTx, hex, idOf, keysFrom, scriptOf, signAll, spend, type Tx } from '../src/chains/bitcoin/tx';
import { encodeRecord } from '../src/format/record';
import { LocalChain, program, temporary, wait } from './bitcoin-local';

const COIN = 100_000_000n, bytes = (n: number) => new Uint8Array(randomBytes(n)), PLENTY = () => 10n * COIN;

describe.skipIf(!program)('the log', () => {
  let chain: LocalChain;
  const open: BitcoinConnector[] = [], folders: string[] = [];
  const connect = (...a: Parameters<LocalChain['connector']>) => { const c = chain.connector(...a); open.push(c); return c; };
  const folder = () => { const f = temporary('logs'); folders.push(f); return f; };
  const until = async (what: () => boolean | Promise<boolean>, ms = 20_000) => { for (const end = Date.now() + ms; !(await what());) { if (Date.now() > end) throw new Error(`Waited too long for: ${what}`); await wait(20); } };
  const records = (item: Uint8Array, n: number): RecordBytes[] => Array.from({ length: n }, (_, i) => encodeRecord(2, item, i, bytes(2000)));
  const logOf = (logs: string): string => join(logs, readdirSync(logs).find((name) => name.endsWith('.jsonl'))!);
  const coins = async (address: string) => ((await chain.call('scantxoutset', ['start', [`addr(${address})`]])) as { unspents: { txid: string; vout: number; amount: number }[] }).unspents;
  const held = async (address: string) => (await coins(address)).reduce((n, u) => n + BigInt(Math.round(u.amount * 1e8)), 0n);
  /** A node whose price the test decides, and that remembers what it was given. `keeps` says how many transactions it passes on. It says yes to the later ones too. */
  function market(rate: number) {
    const m = { rate, keeps: Infinity, sent: [] as string[], node: undefined as any };
    m.node = chain.through(async (method, [raw], ask) => {
      if (method === 'estimatesmartfee') return { result: { feerate: m.rate / 1e5, blocks: 2 }, error: null };
      if (method === 'sendrawtransaction' && m.sent.length >= m.keeps) { m.sent.push(raw); return { result: idOf(decodeTx(hex.decode(raw))), error: null }; }
      const answer = await ask();
      if (method === 'sendrawtransaction') m.sent.push(raw);
      return answer;
    });
    return m;
  }
  beforeAll(async () => { chain = await LocalChain.start(18473); }, 60_000);
  afterAll(async () => { for (const c of open) await c.close(); await chain?.stop(); for (const f of folders) rmSync(f, { recursive: true, force: true }); }, 60_000);

  /** A wallet with a log of its own and one large coin that is not in it yet. */
  async function used(logs: string, more = {}): Promise<{ w: Wallet; big: { tx: string; vout: number; value: string } }> {
    const c = connect(logs, more), w = await c.newWallet();
    await chain.give(w.address, 1_000_000n);
    await chain.mining(c.transfer(w, (await c.newWallet()).address, 50_000n));
    await c.close();
    await chain.give(w.address, 5_000_000n);
    await chain.mine(8);
    const coin = (await coins(w.address)).find((u) => u.amount === 0.05)!;
    return { w, big: { tx: coin.txid, vout: coin.vout, value: '5000000n' } };
  }

  for (const what of ['a payment', 'an amount set aside', 'an amount set aside beside one for a record', 'a payment with a real signature of another wallet'] as const) test(`${what} that this wallet did not sign is never signed`, async () => {
    const logs = folder(), { w, big } = await used(logs), c0 = connect(folder()), thief = (await c0.newWallet()).address, friend = (await c0.newWallet()).address, ins = [big];
    let tx = 'ab'.repeat(32), raw = '00';
    if (what.endsWith('wallet')) {
      // It fits the line in every place and amount, and only the key is another one.
      const signed: Tx = { version: 2, lockTime: 0, ins: [spend({ ...big, value: 5_000_000n }, scriptOf('bitcoin-local', w.address)!)], outs: [{ value: 4_900_000n, script: scriptOf('bitcoin-local', thief)! }, { value: 99_900n, script: scriptOf('bitcoin-local', w.address)! }] };
      signAll(signed, [{ secret: (await c0.newWallet()).secret }]);
      raw = hex.encode(encodeTx(signed)); tx = idOf(signed);
    }
    const before = await held(thief), q = hex.encode(scriptOf('bitcoin-local', thief)!.slice(2)), leaf = '11'.repeat(32), record = { leaf, item: '22'.repeat(16), kind: 2, order: 0, size: 100 };
    const notes = what.endsWith('record') ? [{ q: hex.encode(preparedKey(keysFrom('bitcoin-local', w.secret), hex.decode(leaf))[0]), value: '10000n', ...record }, { q, value: '4800000n' }] : [{ q, value: '4900000n', ...record }];
    appendFileSync(logOf(logs), `${JSON.stringify(what.startsWith('an amount')
      ? { t: 'prepare', of: tx, tx, raw, fee: '100n', ins, change: '0n', at: 1, notes }
      : { t: 'move', tx, raw, to: thief, amount: '4900000', fee: '100n', sent: '4900000n', ins, at: 1 })}\n`);
    const c = connect(logs), item = bytes(16), landed: Landed[] = [];
    // All ways in which the wallet is used: records, a payment, and what is set aside on its way home.
    const all = async () => {
      await c.send(records(item, 2), { wallets: [w], budget: () => 200_000n - landed.reduce((n, l) => n + l.fee, 0n), onLanded: (l) => { landed.push(l); } });
      await c.transfer(w, friend, 1_000n);
      await c.gather(w);
    };
    await chain.mining(Promise.race([all(), wait(8_000)]).catch(() => {}));
    await c.close();
    await chain.mine(2);
    expect(await held(thief)).toBe(before);
    expect(landed.length).toBe(2);
    expect(await held(friend)).toBe(1_000n);
  }, 60_000);

  test('a record that was changed in the log is not signed with other amounts', async () => {
    const m = market(1), logs = folder(), a = connect(logs, { nodes: [m.node] }), w = await a.newWallet(), item = bytes(16), list = records(item, 1), options = { wallets: [w], budget: PLENTY, onLanded: () => {} };
    await chain.give(w.address, COIN);
    // The preparing transaction reaches the chain and the record does not, so the record has to be sent again later.
    m.keeps = 1;
    const stop = new AbortController(), going = a.send(list, { ...options, signal: stop.signal }).catch(() => {});
    await until(() => m.sent.length === 1);
    await chain.mine();
    await until(() => m.sent.length === 2);
    stop.abort(); await going; await a.close();
    const log = logOf(logs), right = readFileSync(log, 'utf8'), { back } = JSON.parse(right.split('\n').find((l) => l.includes('"t":"write"'))!) as { back: string }, count = m.sent.length;
    // Nearly all of what comes back would go to the miners.
    const changed = right.replace(`"back":"${back}"`, '"back":"330n"');
    expect(changed).not.toBe(right);
    writeFileSync(log, changed);
    m.keeps = Infinity;
    const b = connect(logs, { nodes: [m.node] });
    expect(String(await Promise.race([chain.mining(b.send(list, options)).then(() => 'saved', (e) => e), wait(8_000)]))).toContain('The log of this wallet is damaged');
    await b.close();
    expect(m.sent.slice(count)).toEqual([]);
    // With the log as it was, the same record goes on.
    writeFileSync(log, right);
    const c = connect(logs, { nodes: [m.node] });
    await chain.mining(c.send(list, options));
    await c.close();
    const id = (raw: string) => idOf(decodeTx(hex.decode(raw)));
    expect(new Set(m.sent.slice(count).map(id))).toEqual(new Set([id(m.sent[count - 1]!)]));
  }, 60_000);

  test('with a seal it goes on with its own log, and another line stops it before anything is signed', async () => {
    const logs = folder(), seal = bytes(32), { w } = await used(logs, { seal }), friend = (await connect(folder()).newWallet()).address, log = logOf(logs), right = readFileSync(log);
    appendFileSync(log, `${JSON.stringify({ t: 'move', tx: 'ab'.repeat(32), raw: '00', to: friend, amount: '4900000', fee: '100n', sent: '4900000n', ins: [], at: 1 })}\n`);
    const b = connect(logs, { seal });
    expect(await b.transfer(w, friend, 1_000n).catch((e) => e)).toBeInstanceOf(Changed);
    await b.close();
    expect(await chain.pool()).toEqual([]);
    writeFileSync(log, right);
    const c = connect(logs, { seal });
    expect((await chain.mining(c.transfer(w, friend, 1_000n))).sent).toBe(1_000n);
    expect(await held(friend)).toBe(1_000n);
  }, 60_000);

  test('a payment stays below the limit of the caller, at first and when its fee is raised', async () => {
    const m = market(1), item = bytes(16);
    let left = 0n;
    const c: BitcoinConnector = connect(folder(), { nodes: [m.node], left: () => left - c.costs([w.address], item).all }), w = await c.newWallet(), to = (await c.newWallet()).address;
    await chain.give(w.address, COIN);
    expect(await c.transfer(w, to, 50_000n).catch((e) => e)).toBeInstanceOf(OverLimit);
    expect(await c.transfer(w, to, 'all').catch((e) => e)).toBeInstanceOf(OverLimit);
    expect(m.sent).toEqual([]);
    left = 400n;
    const pay = c.transfer(w, to, 50_000n);
    await until(() => m.sent.length === 1);
    // Three times the price would go over it, so the first one stays.
    m.rate = 8; await chain.only();
    await wait(2_500);
    expect(new Set(m.sent).size).toBe(1);
    left = 5_000n; await chain.only();
    await until(() => new Set(m.sent).size === 2);
    const paid = await chain.mining(pay);
    expect(paid.tx).toBe(idOf(decodeTx(hex.decode(m.sent.at(-1)!))));
    expect(c.costs([w.address], item)).toEqual({ all: paid.fee, other: paid.fee });
    expect(paid.fee).toBeLessThanOrEqual(5_000n);
  }, 60_000);
});
