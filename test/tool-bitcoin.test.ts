// Needs Bitcoin Core. BITCOIND names it.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { TEST_NETWORK, WIF } from '@scure/btc-signer';
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { encodeTx, hex, idOf, keysFrom, scriptOf, type Tx } from '../src/chains/bitcoin/tx';
import { List, readList } from '../src/chains/list';
import { Folder } from '../src/tool/state';
import { LocalChain, program } from './bitcoin-local';
import { noise } from './evm-chain';
import { endAll, ends, idIn, judge, Place, run, start } from './tool';

const PORT = 18960, NODE = `http://local:local@127.0.0.1:${PORT}`;
describe.skipIf(!program)('on a real Bitcoin chain', () => {
  let chain: LocalChain;
  const doors: { stop(now?: boolean): unknown }[] = [];
  beforeAll(async () => { chain = await LocalChain.start(PORT); }, 60_000);
  afterAll(async () => { endAll(); for (const d of doors) d.stop(true); await chain.stop(); }, 30_000);
  let seed = 700;
  const wallet = async (place: Place, satoshi = 1_000_000n) => {
    const n = seed++, secret = noise(32, n), { address } = keysFrom('bitcoin-local', secret);
    await chain.give(address, satoshi);
    return { path: place.put(`wallet-${n}`, WIF(TEST_NETWORK).encode(secret)), address, secret };
  };
  const node = ['--node', `bitcoin-local=${NODE}`];
  /** What is at an address, in satoshi, from the node's own list of coins. */
  const holds = async (address: string): Promise<bigint> => BigInt(Math.round((await chain.call('scantxoutset', ['start', [`addr(${address})`]])).total_amount * 1e8));

  test('a whole save, a kill at any moment, and the price that was paid', async () => {
    let cut = 0;
    for (const [i, ms] of [[0, -1], [1, 0], [2, 500], [3, 1_200], [4, 2_500]] as const) {
      using place = new Place();
      const w = await wallet(place), data = noise(900_000, 30 + i), path = place.put('thing.bin', data), args = ['save', path, '--on', 'bitcoin-local', ...node, '--wallet', `bitcoin-local=${w.path}`, '--yes'];
      let text = '';
      if (ms < 0) text = ends(await chain.mining(run(args))).all;
      else {
        const first = start(args);
        await first.until(() => existsSync(`${path}.tarfun/save.json`) && /"agreed": true/.test(readFileSync(`${path}.tarfun/save.json`, 'utf8')));
        await chain.mining(Bun.sleep(ms));
        first.child.kill('SIGKILL');
        text = (await first.done).all;
        if (!/^Saved/m.test(text)) {
          cut++;
          const second = start(['resume', path, ...node, '--yes']);
          await chain.mining(Bun.sleep(1_500 + ms));
          second.child.kill('SIGKILL');
          text += (await second.done).all;
        }
        if (!/^Saved/m.test(text)) text += ends(await chain.mining(run(['resume', path, ...node, '--yes']))).all;
      }
      const id = idIn(text), paid = BigInt(Math.round(Number(/^Paid +(\S+) BTC$/m.exec(text)![1]) * 1e8));
      ends(await judge(id, NODE, place.at('back')));
      expect(place.bytes('back')).toEqual(data);
      ends(await run(['check', id, path, ...node]));
      const gone = 1_000_000n - await holds(w.address);
      // Every record once: what is missing in the wallet is what was said, up to the small amounts of the change.
      expect(gone).toBeLessThan(300_000n);
      expect(gone - paid < 2_000n && paid - gone < 2_000n).toBe(true);
    }
    expect(cut).toBeGreaterThan(1);
  }, 300_000);

  /** The same node with a price that stays the same, 2 satoshi for each vbyte. */
  const steady = (): string[] => {
    const door = Bun.serve({ port: 0, hostname: '127.0.0.1', maxRequestBodySize: 1 << 28, fetch: async (r) => {
      const body = await r.text(), { pathname, search } = new URL(r.url);
      if (body.includes('"estimatesmartfee"')) return Response.json({ result: { feerate: 0.00002, blocks: 2 }, error: null, id: 1 });
      return fetch(`http://127.0.0.1:${PORT}${pathname}${search}`, { method: r.method, headers: { authorization: r.headers.get('authorization') ?? '' }, ...(body && { body }) });
    } });
    doors.push(door);
    return ['--node', `bitcoin-local=http://local:local@127.0.0.1:${door.port}`];
  };
  const satoshi = (text: string, what: string): bigint => BigInt(Math.round(Number(new RegExp(`^${what} +(\\S+) BTC`, 'm').exec(text)![1]) * 1e8));
  const costs = async (path: string, at: string[]): Promise<bigint> => { const { out } = ends(await run(['price', path, '--on', 'bitcoin-local', ...at])); return satoshi(out, 'Price') + satoshi(out, 'Also needed'); };
  /** A save that is killed when amounts for its pieces are set aside, in a transaction that is in no block. */
  async function cut(path: string, w: { path: string; address: string }, at: string[]): Promise<void> {
    const going = start(['save', path, '--on', 'bitcoin-local', ...at, '--wallet', `bitcoin-local=${w.path}`, '--yes']), log = `${path}.tarfun/bitcoin/bitcoin-local-${w.address}.jsonl`;
    await going.until(async () => existsSync(log) && readFileSync(log, 'utf8').includes('"kind":2') && (await chain.pool()).length > 0);
    going.child.kill('SIGKILL');
    await going.done;
  }

  test('a wallet that holds the price and no more is enough after a stop, although all of it is on its way', async () => {
    using place = new Place();
    const data = noise(900_000, 60), path = place.put('thing.bin', data), at = steady(), w = await wallet(place, await costs(path, at) + 1_000n);
    await cut(path, w, at);
    const second = start(['resume', path, ...at, '--yes']);
    // No block comes, so nothing that the wallet holds is final.
    await Bun.sleep(4_000);
    if (second.child.exitCode !== null) throw new Error(second.text());
    const text = ends(await chain.mining(second.done)).all;
    ends(await judge(idIn(text), NODE, place.at('back')));
    expect(place.bytes('back')).toEqual(data);
    expect(text).not.toContain('set aside');
  }, 120_000);

  test('a save that is ended for good gives back what was set aside, before and after a block', async () => {
    for (const mined of [false, true]) {
      using place = new Place();
      const at = steady(), w = await wallet(place), path = place.put('thing.bin', noise(900_000, mined ? 62 : 61)), end = ['resume', path, ...at, '--give-up'];
      await cut(path, w, at);
      if (mined) await chain.mine();
      expect(ends(await run(end, { stdin: 'no\n' }), 1).err).toContain('Nothing was changed');
      expect(existsSync(`${path}.tarfun/save.json`)).toBe(true);
      // Stopped in the middle and asked for again.
      const first = start([...end, '--yes']);
      await Bun.sleep(900);
      first.child.kill('SIGKILL');
      await first.done;
      expect(ends(await chain.mining(run([...end, '--yes']))).all).toContain('This save has ended');
      expect(existsSync(`${path}.tarfun`)).toBe(false);
      await chain.mine();
      // Two or three small transactions were paid, and the amounts for the pieces are in the wallet again.
      expect(1_000_000n - await holds(w.address)).toBeLessThan(5_000n);
      expect(ends(await run(['resume', path, ...at]), 1).err).toContain('There is nothing to go on with');
    }
  }, 180_000);

  test('what was set aside and not used comes back before the notes are deleted', async () => {
    using place = new Place();
    const at = steady(), w = await wallet(place), left = place.put('left.bin', noise(700_000, 63)), data = noise(20_000, 64), path = place.put('thing.bin', data);
    await cut(left, w, at);
    await chain.mine();
    const aside = 1_000_000n - await holds(w.address);
    expect(aside).toBeGreaterThan(150_000n);
    const going = start(['save', path, '--on', 'bitcoin-local', ...at, '--wallet', `bitcoin-local=${w.path}`, '--yes']);
    await going.until(() => existsSync(`${path}.tarfun/save.json`) && /"agreed": true/.test(readFileSync(`${path}.tarfun/save.json`, 'utf8')));
    going.child.kill('SIGKILL');
    await going.done;
    // The notes of this wallet now know amounts that no record of this save will use, as if they were written here.
    const name = `bitcoin/bitcoin-local-${w.address}.jsonl`, keyOf = (of: string): Uint8Array => { const folder = new Folder(of); folder.sealWith('bitcoin-local', w.secret); return folder.listKey('bitcoin-local', folder.read()!.item); };
    rmSync(`${path}.tarfun/${name}`, { force: true });
    mkdirSync(`${path}.tarfun/bitcoin`, { recursive: true });
    const list = new List(`${path}.tarfun/${name}`, keyOf(path));
    list.add(readList(`${left}.tarfun/${name}`, keyOf(left)).lines); list.close();
    const text = ends(await chain.mining(run(['resume', path, ...at, '--yes']))).all;
    expect(text).toContain('what was set aside and not used is back in your wallet');
    expect(readdirSync(`${path}.tarfun`)).toEqual(['saved.txt']);
    await chain.mine();
    const gone = 1_000_000n - await holds(w.address), paid = satoshi(text, 'Paid');
    expect(gone).toBeLessThan(40_000n);
    expect(gone - paid < 2_000n && paid - gone < 2_000n).toBe(true);
    ends(await judge(idIn(text), NODE, place.at('back')));
    expect(place.bytes('back')).toEqual(data);
  }, 120_000);

  /** How often each record of an item is in the blocks. */
  const records = async (from: number, item: string): Promise<Map<string, number>> => {
    const out = new Map<string, number>();
    for (let h = from, end = await chain.call<number>('getblockcount'); h <= end; h++) for (const t of (await chain.call('getblock', [await chain.call('getblockhash', [h]), 2])).tx) {
      const script: string = t.vin[0].txinwitness?.[1] ?? '', at = script.indexOf('54415201');
      if (at < 0 || script.slice(at + 10, at + 42) !== item) continue;
      const name = `${script.slice(at + 8, at + 10)}:${script.slice(at + 42, at + 50)}`;
      out.set(name, (out.get(name) ?? 0) + 1);
    }
    return out;
  };

  test('a line of another person in a list of an own save pays nobody, and with the own list the save goes on', async () => {
    using place = new Place();
    const w = await wallet(place), data = noise(300_000, 65), path = place.put('thing.bin', data), notes = `${path}.tarfun`, own = `${notes}/bitcoin/bitcoin-local-${w.address}.jsonl`, landed = `${notes}/bitcoin-local.log`, thief = keysFrom('bitcoin-local', noise(32, 66)).address, from = await chain.call<number>('getblockcount');
    await cut(path, w, node);
    await chain.mine(8);
    await chain.give(w.address, 5_000_000n);
    await chain.mine(8);
    const big = (await chain.call('scantxoutset', ['start', [`addr(${w.address})`]])).unspents.find((u: { amount: number }) => u.amount === 0.05), ins = [{ tx: big.txid, vout: big.vout, value: '5000000n' }], tx = 'ab'.repeat(32), had = await holds(w.address);
    const group = { t: 'prepare', of: tx, tx, raw: '00', fee: '100n', ins, change: '0n', at: 1, notes: [{ q: hex.encode(scriptOf('bitcoin-local', thief)!.slice(2)), value: '4900000n', leaf: '11'.repeat(32), item: '22'.repeat(16), kind: 2, order: 0, size: 100 }] };
    for (const [what, list, line] of [['an amount set aside', own, group], ['a payment', own, { t: 'move', tx, raw: '00', to: thief, amount: '4900000', fee: '100n', sent: '4900000n', ins, at: 1 }], ['a fee below zero', landed, { kind: 2, order: 0, tx, block: 3, fee: '-5000000' }]] as const) {
      const right = existsSync(list) ? readFileSync(list) : null;
      appendFileSync(list, `${JSON.stringify(line)}\n`);
      const was = readFileSync(list);
      for (const more of [[], ['--give-up']]) {
        const r = await run(['resume', path, ...node, '--yes', ...more]);
        expect([what, more, r.code, r.err.includes(`The list ${list} was changed after this tool wrote it`) || r.all]).toEqual([what, more, 1, true]);
      }
      expect([what, await chain.pool(), await holds(w.address), readFileSync(list).equals(was)]).toEqual([what, [], had, true]);
      if (right) writeFileSync(list, right); else rmSync(list);
    }
    const { item } = new Folder(path).read()!, text = ends(await chain.mining(run(['resume', path, ...node, '--yes']))).all;
    ends(await judge(idIn(text), NODE, place.at('back')));
    expect(place.bytes('back')).toEqual(data);
    expect(await holds(thief)).toBe(0n);
    expect([...(await records(from, item)).values()].every((n) => n === 1)).toBe(true);
  }, 120_000);

  test('an older copy of the notes that is put back costs nothing twice', async () => {
    for (const [i, when] of ['after the yes', 'set aside', 'sent', 'sent, and the save was finished'].entries()) {
      using place = new Place();
      const w = await wallet(place), data = noise(900_000, 67 + i), path = place.put('thing.bin', data), notes = `${path}.tarfun`, older = place.at('older'), log = `${notes}/bitcoin/bitcoin-local-${w.address}.jsonl`, from = await chain.call<number>('getblockcount');
      const has = (path: string, what: string): boolean => existsSync(path) && readFileSync(path, 'utf8').includes(what), going = start(['save', path, '--on', 'bitcoin-local', ...node, '--wallet', `bitcoin-local=${w.path}`, '--yes']);
      await chain.mining((async () => {
        await going.until(() => (when === 'after the yes' ? has(`${notes}/save.json`, '"agreed": true') : when === 'set aside' ? has(log, '"kind":2') : has(log, '"t":"write"')));
        going.child.kill('SIGSTOP');
        cpSync(notes, older, { recursive: true });
        going.child.kill('SIGCONT');
        if (!when.endsWith('finished')) { await going.until(() => has(`${notes}/bitcoin-local.log`, '"kind":2')); going.child.kill('SIGKILL'); }
        await going.done;
      })());
      rmSync(notes, { recursive: true, force: true });
      cpSync(older, notes, { recursive: true });
      const { item } = new Folder(path).read()!, text = ends(await chain.mining(run(['resume', path, ...node, '--yes']))).all;
      await chain.mine(7);
      ends(await judge(idIn(text), NODE, place.at('back')));
      expect(place.bytes('back')).toEqual(data);
      const seen = await records(from, item), gone = 1_000_000n - await holds(w.address), paid = satoshi(text, 'Paid');
      expect([when, [...seen].filter(([, n]) => n > 1)]).toEqual([when, []]);
      // What the older copy does not know is looked up, and its price is in what is said.
      expect([when, gone - paid < 2_000n && paid - gone < 2_000n ? '' : `${gone} ${paid}`]).toEqual([when, '']);
    }
  }, 240_000);

  test('one of three servers invents a payment of the wallet, in any place: a save goes on, and its money comes back', async () => {
    for (const place3 of [0, 1, 2]) for (const giveUp of [false, true]) {
      using place = new Place();
      let told: unknown = null;
      const w = await wallet(place), data = noise(300_000, 70 + place3), path = place.put('thing.bin', data), height = async (at: string) => (at === '/blocks/tip/height' ? new Response(String(await chain.call('getblockcount'))) : null);
      const servers = [0, 1, 2].map((i) => chain.esplora(async (at, _r, real) => (i === place3 && told && at === `/address/${w.address}/txs/mempool` ? Response.json([told, ...await (await real()).json() as unknown[]]) : height(at))) as { url: string }), at = servers.flatMap((x) => ['--node', `bitcoin-local=${x.url}`]);
      await cut(path, w, at);
      await chain.mine(8);
      // It names another owner for a coin of the wallet, with a signature that belongs to nobody.
      const [coin] = (await chain.call('scantxoutset', ['start', [`addr(${w.address})`]])).unspents, other = keysFrom('bitcoin-local', noise(32, 990)).script, sig = noise(64, 991), value = BigInt(Math.round(coin.amount * 1e8));
      const tx = { version: 2, lockTime: 0, ins: [{ tx: coin.txid, vout: coin.vout, sequence: 0xfffffffd, scriptSig: new Uint8Array(), witness: [sig], value, script: other }], outs: [{ value: value - 500n, script: other }] } as unknown as Tx;
      expect(encodeTx(tx).length).toBeGreaterThan(100);
      told = { txid: idOf(tx), version: 2, locktime: 0, status: { confirmed: false }, vin: [{ txid: coin.txid, vout: coin.vout, sequence: 0xfffffffd, scriptsig: '', witness: [hex.encode(sig)], prevout: { value: Number(value), scriptpubkey: hex.encode(other) } }], vout: [{ value: Number(value - 500n), scriptpubkey: hex.encode(other) }] };
      const r = ends(await chain.mining(run(['resume', path, ...at, '--yes', ...(giveUp ? ['--give-up'] : [])])));
      if (giveUp) { await chain.mine(); expect(1_000_000n - await holds(w.address)).toBeLessThan(5_000n); } else {
        ends(await judge(idIn(r.out), NODE, place.at('back')));
        expect(place.bytes('back')).toEqual(data);
      }
    }
  }, 400_000);

  test('a wallet that another program signed with as well', async () => {
    using place = new Place();
    const w = await wallet(place), wif = new TextDecoder().decode(place.bytes(w.path.slice(place.path.length + 1))), { checksum } = await chain.call('getdescriptorinfo', [`tr(${wif})`]), [coin] = (await chain.call('scantxoutset', ['start', [`addr(${w.address})`]])).unspents;
    // Bitcoin Core names what the signature covers, so it has 65 bytes.
    const psbt = await chain.call('converttopsbt', [await chain.call('createrawtransaction', [[{ txid: coin.txid, vout: coin.vout }], [{ [w.address]: 0.0099 }]])]), signed = await chain.call('descriptorprocesspsbt', [psbt, [`tr(${wif})#${checksum}`], 'ALL']);
    await chain.call('sendrawtransaction', [(await chain.call('finalizepsbt', [signed.psbt])).hex]);
    await chain.mine(6);
    const data = noise(3_000, 80), path = place.put('thing.bin', data), r = ends(await chain.mining(run(['save', path, '--on', 'bitcoin-local', ...node, '--wallet', `bitcoin-local=${w.path}`, '--yes'])));
    ends(await judge(idIn(r.out), NODE, place.at('back')));
    expect(place.bytes('back')).toEqual(data);
  }, 90_000);

  test('too little money, and a wallet in the wrong form', async () => {
    using place = new Place();
    const w = await wallet(place, 5_000n), path = place.put('thing.bin', noise(500_000, 50)), base = ['save', path, '--on', 'bitcoin-local', ...node, '--yes'];
    expect(ends(await run([...base, '--wallet', `bitcoin-local=${w.path}`]), 1).err).toContain('Nothing was paid. The wallet bcrt1p');
    expect(ends(await run([...base, '--wallet', `bitcoin-local=${place.put('hex', 'ab'.repeat(32))}`]), 1).err).toContain('a private key in WIF form');
    expect(await holds(w.address)).toBe(5_000n);
  }, 60_000);
});
