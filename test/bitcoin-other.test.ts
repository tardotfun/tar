// The same wallet is used in another program too. What that program signs looks different, and none of it is a fault of a server.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { TEST_NETWORK, WIF } from '@scure/btc-signer';
import { randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import type { Landed, RecordBytes, Wallet } from '../src/connector';
import type { BitcoinConnector } from '../src/chains/bitcoin/index';
import { keysFrom } from '../src/chains/bitcoin/tx';
import { encodeRecord } from '../src/format/record';
import { LocalChain, program, temporary, wait, within } from './bitcoin-local';

const COIN = 100_000_000n, PLENTY = () => 10n * COIN, bytes = (n: number) => new Uint8Array(randomBytes(n));
const text = (satoshi: bigint) => Number(satoshi) / 1e8;

describe.skipIf(!program)('the wallet is used in another program too', () => {
  let chain: LocalChain;
  const open: BitcoinConnector[] = [], folders: string[] = [];
  const connect = (...a: Parameters<LocalChain['connector']>) => { const c = chain.connector(...a); open.push(c); return c; };
  const folder = () => { const f = temporary('logs'); folders.push(f); return f; };
  beforeAll(async () => { chain = await LocalChain.start(18483); }, 60_000);
  afterAll(async () => { for (const c of open) await c.close(); await chain?.stop(); for (const f of folders) rmSync(f, { recursive: true, force: true }); }, 60_000);
  const records = (item: Uint8Array, n: number): RecordBytes[] => Array.from({ length: n }, (_, i) => encodeRecord(2, item, i, bytes(2000)));
  const coinsOf = async (address: string): Promise<{ txid: string; vout: number; amount: number }[]> => (await chain.call('scantxoutset', ['start', [`addr(${address})`]])).unspents;
  const lies = async (address: string): Promise<bigint> => BigInt(Math.round((await coinsOf(address)).reduce((n, c) => n + c.amount, 0) * 1e8));
  /** Bitcoin Core signs it with this type. `change` goes back to the same address. */
  async function payElsewhere(w: Wallet, type: string, amount: bigint, change: bigint, worth?: bigint): Promise<string> {
    const wif = WIF(TEST_NETWORK).encode(w.secret), { checksum } = await chain.call('getdescriptorinfo', [`tr(${wif})`]), c = (await coinsOf(w.address)).find((x) => worth === undefined || BigInt(Math.round(x.amount * 1e8)) === worth)!;
    const raw = await chain.call('createrawtransaction', [[{ txid: c.txid, vout: c.vout }], [{ [keysFrom('bitcoin-local', bytes(32)).address]: text(amount) }, ...(change ? [{ [w.address]: text(change) }] : [])]]);
    const { psbt } = await chain.call('descriptorprocesspsbt', [await chain.call('converttopsbt', [raw]), [`tr(${wif})#${checksum}`], type]), { hex } = await chain.call('finalizepsbt', [psbt]);
    expect((await chain.call('decoderawtransaction', [hex])).vin[0].txinwitness.map((x: string) => x.length / 2)).toEqual([type === 'DEFAULT' ? 64 : 65]);
    return chain.call('sendrawtransaction', [hex]);
  }
  const servers = { 'one node': () => ({}), 'two servers': () => ({ nodes: [chain.esplora(), chain.esplora()] }) };

  for (const [name, nodes] of Object.entries(servers)) for (const type of ['DEFAULT', 'ALL', 'NONE', 'SINGLE', 'ALL|ANYONECANPAY', 'NONE|ANYONECANPAY', 'SINGLE|ANYONECANPAY']) test(`it paid before with the type ${type}, ${name}: the rest is counted, and records are written with it`, async () => {
    const c = connect(folder(), nodes()), w = await c.newWallet(), landed: Landed[] = [], item = bytes(16);
    await chain.give(w.address, COIN);
    await payElsewhere(w, type, 40_000_000n, 59_990_000n);
    await chain.mine();
    expect(await c.balance(w.address)).toEqual({ final: 59_990_000n, pending: 0n });
    await within(chain.mining(c.send(records(item, 2), { wallets: [w], budget: PLENTY, onLanded: (l) => { landed.push(l); } })));
    expect(landed.length).toBe(2);
    expect((await c.balance(w.address)).final).toBe(59_990_000n - landed.reduce((n, l) => n + l.fee, 0n));
  }, 60_000);

  for (const [name, nodes] of Object.entries(servers)) for (const mined of [true, false]) test(`it pays while money is set aside for records, ${name}, ${mined ? 'in a block' : 'still waiting'}: all of that comes back`, async () => {
    const logs = folder(), a = connect(logs, nodes()), w = await a.newWallet();
    await chain.give(w.address, COIN);
    const work = a.send(records(bytes(16), 3), { wallets: [w], budget: PLENTY, onLanded: () => {} }).catch(() => null);
    for (let i = 0; !(await chain.pool()).length && i < 200; i++) await wait(50);
    await a.close(); await work;
    const held = (await chain.pool()).length;
    expect(held).toBeGreaterThan(0);
    await chain.mine(2);
    await chain.give(w.address, 200_000n);
    await payElsewhere(w, 'ALL', 199_000n, 0n, 200_000n);
    if (mined) await chain.mine();
    const b = connect(logs, nodes()), back = await within(chain.mining(b.gather(w)));
    await chain.mine();
    const { final } = await b.balance(w.address);
    expect(final).toBe(await lies(w.address));
    // All but the fees of the first transaction and of bringing it back.
    expect(final + (back?.fee ?? 0n)).toBeGreaterThan(COIN - 20_000n);
    expect((await b.inWork(w.address)).ready).toBe(0n);
  }, 90_000);

  test('a signature that does not fit is a fault of that server, and the next one is asked', async () => {
    const c0 = connect(undefined), w = await c0.newWallet();
    await chain.give(w.address, COIN);
    const id = await payElsewhere(w, 'ALL', 40_000_000n, 59_990_000n);
    await chain.mine();
    let told = 0;
    const wrong = chain.esplora(async (path, _r, real) => {
      if (!path.includes('/txs/chain')) return null;
      return Response.json((await (await real()).json() as any[]).map((t) => { if (t.txid !== id) return t; told++; const s = t.vin[0].witness[0] as string; return { ...t, vin: [{ ...t.vin[0], witness: [`${s.slice(0, 20)}${s[20] === '0' ? '1' : '0'}${s.slice(21)}`] }] }; }));
    });
    const c = connect(folder(), { nodes: [wrong, chain.esplora(), chain.esplora()] });
    expect(await c.balance(w.address)).toEqual({ final: 59_990_000n, pending: 0n });
    await c.inWork(w.address);
    expect(told).toBeGreaterThan(0);
  }, 60_000);
});
