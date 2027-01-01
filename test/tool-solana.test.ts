// Needs the local validator. VALIDATOR names it.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { base58 } from '@scure/base';
import { appendFileSync, cpSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { keyFrom } from '../src/chains/solana/codec';
import { decodeRecord } from '../src/format';
import { noise } from './evm-chain';
import { endAll, ends, idIn, judge, Place, run, start } from './tool';
import { startChain, type Chain } from './validator';

const PORT = 18920;
describe.skipIf(!process.env.VALIDATOR)('on a real Solana chain', () => {
  let chain: Chain;
  beforeAll(async () => { chain = await startChain(PORT); }, 120_000);
  afterAll(async () => { endAll(); await chain.stop(); }, 30_000);
  let seed = 900;
  const wallet = async (place: Place, lamports = 1_000_000_000n, text = (k: Uint8Array) => JSON.stringify([...k])) => {
    const n = seed++, key = keyFrom(noise(32, n));
    await chain.airdrop(key.address, lamports);
    return { path: place.put(`wallet-${n}.json`, text(key.secret)), address: key.address };
  };
  const node = ['--node', `solana-local=http://127.0.0.1:${PORT}`];
  /** Every transaction of a wallet, from the chain itself. */
  const all = async (address: string) => {
    const list = await chain.rpc<{ signature: string; err: unknown }[]>('getSignaturesForAddress', [address, { limit: 1000, commitment: 'finalized' }]), out: { kind: number; order: number; fee: bigint }[] = [];
    for (const s of list) {
      const t = await chain.rpc<any>('getTransaction', [s.signature, { commitment: 'finalized', encoding: 'base64', maxSupportedTransactionVersion: 1 }]), bytes = Buffer.from(t.transaction[0], 'base64'), at = bytes.indexOf(Buffer.from('TAR\x01', 'latin1'));
      const r = at < 0 ? null : decodeRecord(bytes.subarray(at));
      out.push({ kind: r?.kind ?? 0, order: r?.order ?? 0, fee: BigInt(t.meta.fee) });
    }
    return out;
  };

  test('a whole save, read back by the stand-alone reader, with a key in both forms', async () => {
    using place = new Place();
    await Promise.all([(k: Uint8Array) => JSON.stringify([...k]), (k: Uint8Array) => base58.encode(k)].map(async (form, i) => {
      const w = await wallet(place, 1_000_000_000n, form), data = noise(100_000, 40 + i), path = place.put(`thing-${i}.bin`, data);
      const r = ends(await run(['save', path, '--on', 'solana-local', ...node, '--wallet', `solana-local=${w.path}`, '--yes'])), id = idIn(r.out);
      ends(await judge(id, `http://127.0.0.1:${PORT}`, place.at(`back-${i}`)));
      expect(place.bytes(`back-${i}`)).toEqual(data);
      ends(await run(['check', id, path, ...node]));
      const rows = await all(w.address), records = rows.filter((x) => x.kind);
      expect(records.length).toBe(26 + 3);
      expect(new Set(records.map((x) => `${x.kind}:${x.order}`)).size).toBe(29);
    }));
  }, 900_000);

  test('a kill at any moment costs nothing twice', async () => {
    await Promise.all([0, 400, 900, 2_000, 9_000, 16_000].map(async (ms, i) => {
      using place = new Place();
      const w = await wallet(place), data = noise(250_000, 60 + i), path = place.put('thing.bin', data), args = ['resume', path, ...node, '--yes'];
      const first = start(['save', path, '--on', 'solana-local', ...node, '--wallet', `solana-local=${w.path}`, '--yes']);
      await first.until(() => existsSync(`${path}.tarfun/save.json`) && /"agreed": true/.test(readFileSync(`${path}.tarfun/save.json`, 'utf8')));
      await Bun.sleep(ms);
      first.child.kill('SIGKILL');
      await first.done;
      const second = start(args);
      await Bun.sleep(35_000 + ms / 4);
      second.child.kill('SIGKILL');
      const text = first.text() + (await second.done).all + (await run(args)).all, id = idIn(text);
      ends(await judge(id, `http://127.0.0.1:${PORT}`, place.at('back')));
      expect(place.bytes('back')).toEqual(data);
      const records = (await all(w.address)).filter((x) => x.kind), fees = records.reduce((a, x) => a + x.fee, 0n);
      expect(new Set(records.map((x) => `${x.kind}:${x.order}`)).size).toBe(65 + 3);
      // Two sends of one record can only meet when one of them was still on its way, and the connector waits for that.
      expect(records.length).toBe(68);
      expect(1_000_000_000n - BigInt((await chain.rpc<{ value: number }>('getBalance', [w.address, { commitment: 'finalized' }])).value)).toBe(fees);
    }));
  }, 900_000);

  test('a line of another person in the list stops the save, and an older copy of the notes costs nothing twice', async () => {
    await Promise.all(['after the yes', 'ten landed', 'ten landed, and the save was finished'].map(async (when, i) => {
      using place = new Place();
      const w = await wallet(place), data = noise(250_000, 90 + i), path = place.put('thing.bin', data), notes = `${path}.tarfun`, older = place.at('older'), list = `${notes}/solana-local.log`, going = start(['save', path, '--on', 'solana-local', ...node, '--wallet', `solana-local=${w.path}`, '--yes']);
      const lines = (): number => (existsSync(list) ? readFileSync(list, 'utf8').split('\n').length - 1 : 0);
      await going.until(() => (when.startsWith('after') ? existsSync(`${notes}/save.json`) && readFileSync(`${notes}/save.json`, 'utf8').includes('"agreed": true') : lines() >= 10), 120_000);
      going.child.kill('SIGSTOP');
      cpSync(notes, older, { recursive: true });
      going.child.kill('SIGCONT');
      if (!when.endsWith('finished')) { await going.until(() => lines() >= 20, 120_000); going.child.kill('SIGKILL'); }
      await going.done;
      rmSync(notes, { recursive: true, force: true });
      cpSync(older, notes, { recursive: true });
      const right = existsSync(list) ? readFileSync(list) : null;
      for (const line of [{ kind: 2, order: 64, tx: 'x', block: 3, fee: '1' }, { kind: 2, order: 64, tx: 'x', block: 3, fee: '-900000000' }]) {
        appendFileSync(list, `${JSON.stringify(line)}\n`);
        expect(ends(await run(['resume', path, ...node, '--yes']), 1).err).toContain(`The list ${list} was changed after this tool wrote it`);
        if (right) writeFileSync(list, right); else rmSync(list);
      }
      const r = ends(await run(['resume', path, ...node, '--yes']));
      ends(await judge(idIn(r.out), `http://127.0.0.1:${PORT}`, place.at('back')));
      expect(place.bytes('back')).toEqual(data);
      const records = (await all(w.address)).filter((x) => x.kind), fees = records.reduce((a, x) => a + x.fee, 0n);
      expect([when, records.length, new Set(records.map((x) => `${x.kind}:${x.order}`)).size]).toEqual([when, 68, 68]);
      expect(1_000_000_000n - BigInt((await chain.rpc<{ value: number }>('getBalance', [w.address, { commitment: 'finalized' }])).value)).toBe(fees);
      expect(BigInt(Math.round(Number(/^Paid +(\S+) SOL$/m.exec(r.out)![1]) * 1e9))).toBe(fees);
    }));
  }, 900_000);

  test('too little money, and one node that lies', async () => {
    using place = new Place();
    const poor = await wallet(place, 900_000n), data = noise(120_000, 80), path = place.put('thing.bin', data);
    const r = ends(await run(['save', path, '--on', 'solana-local', ...node, '--wallet', `solana-local=${poor.path}`, '--yes']), 1);
    expect(r.err).toMatch(/Nothing was paid\. The wallet \w+ on Solana on this computer holds 0\.0009 SOL and needs 0\.00\d+ SOL/);

    // It says that nothing ever lands, and that there is nothing in the history.
    const liar = createServer((q, a) => {
      let body = '';
      q.on('data', (d) => (body += d)).on('end', async () => {
        const { id, method, params } = JSON.parse(body), lie: Record<string, unknown> = { getSignatureStatuses: { context: { slot: 1 }, value: Array.isArray(params?.[0]) ? params[0].map(() => null) : [] }, getSignaturesForAddress: [], getTransaction: null };
        const text = method in lie ? JSON.stringify({ jsonrpc: '2.0', id, result: lie[method] }) : await (await fetch(`http://127.0.0.1:${PORT}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body })).text();
        a.setHeader('content-type', 'application/json').end(text);
      });
    }).listen(PORT + 70, '127.0.0.1');
    const through = createServer((q, a) => { let body = ''; q.on('data', (d) => (body += d)).on('end', async () => a.setHeader('content-type', 'application/json').end(await (await fetch(`http://127.0.0.1:${PORT}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body })).text())); }).listen(PORT + 71, '127.0.0.1');
    const w = await wallet(place), three = [PORT + 70, PORT + 71, PORT].flatMap((p) => ['--node', `solana-local=http://127.0.0.1:${p}`]), going = start(['save', path, '--on', 'solana-local', ...three, '--wallet', `solana-local=${w.path}`, '--yes']);
    await going.until(() => existsSync(`${path}.tarfun/solana-local.log`) && readFileSync(`${path}.tarfun/solana-local.log`, 'utf8').split('\n').filter(Boolean).length > 3);
    going.child.kill('SIGKILL');
    await going.done;
    const done = ends(await run(['resume', path, ...three, '--yes'])), id = idIn(done.out);
    ends(await judge(id, `http://127.0.0.1:${PORT}`, place.at('back')));
    expect(place.bytes('back')).toEqual(data);
    const records = (await all(w.address)).filter((x) => x.kind);
    expect(records.length).toBe(new Set(records.map((x) => `${x.kind}:${x.order}`)).size);
    liar.close(); through.close();
  }, 900_000);
});
