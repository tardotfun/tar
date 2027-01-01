import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Landed, Wallet } from '../src/connector';
import { NeedsMoney } from '../src/connector';
import { createBitcoin, type BitcoinConnector } from '../src/chains/bitcoin/index';
import { decodeTx, weigh } from '../src/chains/bitcoin/tx';
import { rebuild } from '../src/format/index';
import { encodeRecord } from '../src/format/record';
import { LocalChain, program, temporary, wait } from './bitcoin-local';
import { sample, save, sha } from './bitcoin-save';

const COIN = 100_000_000n, sum = (l: { fee: bigint }[]) => l.reduce((n, x) => n + x.fee, 0n);
const bytes = (n: number) => new Uint8Array(randomBytes(n)), hexOf = (b: Uint8Array) => Buffer.from(b).toString('hex');

describe.skipIf(!program)('on a local chain', () => {
  let chain: LocalChain;
  const open: BitcoinConnector[] = [], folders: string[] = [];
  const connect = (...a: Parameters<LocalChain['connector']>) => { const c = chain.connector(...a); open.push(c); return c; };
  const folder = () => { const f = temporary('logs'); folders.push(f); return f; };
  beforeAll(async () => { chain = await LocalChain.start(); }, 60_000);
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

  /** Every satoshi that went in must be a reported fee or come back with the refund. */
  async function settle(c: BitcoinConnector, wallet: Wallet, given: bigint, fees: bigint): Promise<{ sent: bigint; fee: bigint }> {
    const home = await c.newWallet(), back = await chain.mining(c.transfer(wallet, home.address, 'all'));
    expect(given - back.sent).toBe(fees + back.fee);
    expect(await c.balance(home.address)).toEqual({ final: back.sent, pending: 0n });
    expect(await c.balance(wallet.address)).toEqual({ final: 0n, pending: 0n });
    return back;
  }
  const once = (landed: Landed[]) => expect(new Set(landed.map((l) => `${l.kind}:${l.order}`)).size).toBe(landed.length);

  test('saves 1.5 MB, reads it back from the chain alone, and refunds the rest', async () => {
    const c = connect(folder()), wallet = await c.newWallet(), data = sample(1_500_000, 1), item = bytes(16), out = join(folder(), 'back');
    await chain.give(wallet.address, COIN / 2n);
    await chain.give(wallet.address, COIN / 2n);
    const rates = await c.rates(), start = await c.height();
    const { id, landed } = await chain.mining(save(c, wallet, item, data, COIN));
    const blocks = (await c.height()) - start;
    once(landed);
    expect(landed.length).toBe(1 + 4 + 1 + 1);
    // A stranger: another connector, no logs, only the ID.
    const stranger = connect(undefined);
    await rebuild(stranger, id, out);
    expect(sha(readFileSync(out))).toBe(sha(data));
    for (const l of landed) {
      expect((await stranger.read(l.tx, l.block))!.signer).toBe(wallet.address);
      const t = await chain.call('getrawtransaction', [l.tx, 1]);
      expect(weigh(decodeTx(Uint8Array.from(Buffer.from(t.hex, 'hex'))))).toBe(t.weight);
      expect(t.weight).toBeLessThanOrEqual(400_000);
    }
    expect(await stranger.landed([wallet.address], item)).toEqual(await c.landed([wallet.address], item));
    const fees = sum(landed), quote = landed.reduce((n, l) => n + rates.recordCost(Math.max(0, [0, 300, l.order < 3 ? rates.maxContent : 1_500_000 - 3 * rates.maxContent, 250, 700][l.kind]!)), 0n);
    const back = await settle(c, wallet, COIN, fees);
    expect(quote + rates.fixedCost - rates.returned).toBeGreaterThanOrEqual(fees + back.fee);
    console.log(`1.5 MB: ${fees} satoshi for records and ${back.fee} for the refund at 1 satoshi a vbyte, ${(Number(fees) / 1.5).toFixed(0)} vbytes a MB, quote ${quote + rates.fixedCost - rates.returned}, ${blocks} blocks`);
  }, 120_000);

  test('works through a public kind of server, also with a lost log and more than one page of history', async () => {
    const node = chain.esplora(), c = connect(folder(), { nodes: [node] }), wallet = await c.newWallet(), item = bytes(16), landed: Landed[] = [];
    await chain.give(wallet.address, COIN);
    const list = Array.from({ length: 40 }, (_, i) => encodeRecord(2, item, i, bytes(900 + i)));
    await chain.mining(c.send(list, { wallets: [wallet], budget: () => COIN, onLanded: (l) => { landed.push(l); } }));
    expect(landed.length).toBe(40);
    const fresh = connect(folder(), { nodes: [node] }), found = await fresh.landed([wallet.address], item);
    expect(found).toEqual([...landed].sort((a, b) => a.block - b.block || a.order - b.order));
    expect(hexOf((await fresh.read(found[7]!.tx))!.bytes)).toBe(hexOf(list[found[7]!.order]!.bytes));
    const again: Landed[] = [];
    await fresh.send(list, { wallets: [wallet], budget: () => COIN, onLanded: (l) => { again.push(l); } });
    expect(sum(again)).toBe(sum(landed));
    const data = sample(420_000, 3), second = bytes(16), out = join(folder(), 'back'), saved = await chain.mining(save(fresh, wallet, second, data, COIN));
    await rebuild(fresh, saved.id, out);
    expect(sha(readFileSync(out))).toBe(sha(data));
    // The program for strangers shares no code with this connector.
    const alone = join(folder(), 'alone'), reader = Bun.spawn(['node', join(import.meta.dir, '../src/format/reader/tar-read.mjs'), saved.id, '--node', (node as { url: string }).url, '--out', alone], { stdout: 'pipe', stderr: 'pipe' });
    if (await reader.exited) throw new Error(await new Response(reader.stderr).text());
    expect(sha(readFileSync(alone))).toBe(sha(data));
    await settle(fresh, wallet, COIN, sum(landed) + sum(saved.landed));
  }, 120_000);

  describe('killed in the middle', () => {
    const isEntry = (raw: string) => decodeTx(Uint8Array.from(Buffer.from(raw, 'hex'))).ins[0]!.witness.length === 3;
    const cases: { name: string; at: (seen: { prepared: number; entries: number }, entry: boolean) => boolean; send: boolean; lose?: boolean }[] = [
      { name: 'before the preparing transaction goes out', at: (s, e) => !e && s.prepared === 1, send: false },
      { name: 'after the preparing transaction went out', at: (s, e) => !e && s.prepared === 1, send: true },
      { name: 'after the preparing transaction went out, and the log is lost', at: (s, e) => !e && s.prepared === 1, send: true, lose: true },
      { name: 'before an entry goes out', at: (s, e) => e && s.entries === 2, send: false },
      { name: 'after an entry went out', at: (s, e) => e && s.entries === 2, send: true },
      { name: 'after an entry went out, and the log is lost', at: (s, e) => e && s.entries === 2, send: true, lose: true },
    ];
    for (const { name, at, send, lose } of cases) test(name, async () => {
      const logs = folder(), secret = bytes(32), item = bytes(16), length = 1_000_000, seed = 9;
      const c0 = connect(undefined), wallet = await c0.fromSecret(secret), seen = { prepared: 0, entries: 0 };
      await chain.give(wallet.address, COIN);
      let child: ReturnType<typeof Bun.spawn>, killed = false;
      const node = chain.through(async (method, [raw], ask) => {
        if (method !== 'sendrawtransaction' || killed) return killed ? null : ask();
        const entry = isEntry(raw);
        seen[entry ? 'entries' : 'prepared']++;
        if (!at(seen, entry)) return ask();
        killed = true;
        if (send) await ask();
        child.kill('SIGKILL');
        return null;
      });
      const most = COIN.toString();
      child = Bun.spawn([process.execPath, join(import.meta.dir, 'bitcoin-save.ts'), JSON.stringify({ settings: { network: 'bitcoin-local', nodes: [node], logs, pollMs: 40 }, secret: hexOf(secret), item: hexOf(item), length, seed, most })], { stdout: 'inherit', stderr: 'inherit' });
      await chain.mining(child.exited);
      expect(killed).toBe(true);
      if (lose) rmSync(logs, { recursive: true, force: true });
      const c = connect(logs), data = sample(length, seed), { id, landed } = await chain.mining(save(c, wallet, item, data, COIN)), out = join(folder(), 'back');
      once(landed);
      await rebuild(c, id, out);
      expect(sha(readFileSync(out))).toBe(sha(data));
      // The chain itself must hold each record once: nothing was paid twice.
      const all = await connect(undefined).landed([wallet.address], item);
      expect(all.length).toBe(landed.length);
      await settle(c, wallet, COIN, sum(landed));
    }, 120_000);
  });
});
