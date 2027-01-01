// The stand-alone reader against real nodes on this computer. Parts whose node is missing are left out.
//   Solana   a validator with version 1 transactions on 18899, or SOLANA_LOCAL_RPC
//   EVM      anvil in ~/.foundry/bin, started here on 18645
//   Bitcoin  BITCOIND=<path of bitcoind>, started here on 18543
import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { createHash, createPrivateKey, randomBytes, sign } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { base58 } from '@scure/base';
import { toHex as hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { entryFor, reveal } from '../src/chains/bitcoin/entry';
import { encodeTx, idOf, keysFrom, signAll, spend, type Coin, type Tx } from '../src/chains/bitcoin/tx';
import { createSolana } from '../src/chains/solana';
import type { Landed, Wallet } from '../src/connector';
import * as f from '../src/format';
import { MockNode, runReader, saveOn, sha, type Saved, type Signer } from './format-mock';

setDefaultTimeout(300_000);

const dir = await mkdtemp(join(tmpdir(), 'format-chain-'));
let n = 0;
const fresh = () => join(dir, `out-${n++}`);
const random = (size: number) => new Uint8Array(randomBytes(size));
const stops: (() => unknown)[] = [];
afterAll(async () => { for (const stop of stops) await stop(); await rm(dir, { recursive: true, force: true }); });

const ask = async (url: string, method: string, params: unknown[] = [], auth?: string): Promise<any> => {
  const answer = (await (await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...(auth ? { authorization: auth } : {}) }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json()) as any;
  if (answer.error) throw new Error(`${method}: ${answer.error.message}`);
  return answer.result;
};
const until = async (ready: () => Promise<unknown>) => { for (let i = 0; ; i++) { try { return await ready(); } catch (e) { if (i > 600) throw e; await Bun.sleep(100); } } };
async function readBack(id: string, node: string, original: Uint8Array, options: { key?: Uint8Array; more?: string[] } = {}) {
  const out = fresh(), r = await runReader(id, node, out, options);
  expect(r.stderr).not.toContain('Stopped');
  expect(sha(new Uint8Array(await readFile(out)))).toBe(sha(original));
  return r.stdout;
}

// ---------------------------------------------------------------- EVM
const ANVIL = `${process.env.HOME}/.foundry/bin/anvil`;
class Anvil extends MockNode {
  readonly network = 'evm-local' as const;
  readonly url = 'http://127.0.0.1:18645';
  signer(legacy = false): Signer {
    const account = privateKeyToAccount(generatePrivateKey());
    let nonce = 0;
    return {
      address: account.address,
      land: async (record) => {
        if (!nonce) await ask(this.url, 'anvil_setBalance', [account.address, hex(10n ** 20n)]);
        const common = { chainId: 31337, nonce: nonce++, gas: 7_000_000n, to: account.address, value: 0n, data: hex(record) };
        const raw = await account.signTransaction(legacy ? { ...common, type: 'legacy', gasPrice: 3_000_000_000n } : { ...common, type: 'eip1559', maxFeePerGas: 3_000_000_000n, maxPriorityFeePerGas: 1n });
        return { tx: await ask(this.url, 'eth_sendRawTransaction', [raw]), raw: new Uint8Array(0) };
      },
    };
  }
  answer(): unknown { return null; }
  override async land(signer: Signer, record: Uint8Array): Promise<Landed> {
    const { tx } = await signer.land(record), r: any = await until(async () => (await ask(this.url, 'eth_getTransactionReceipt', [tx])) ?? Promise.reject(new Error('waiting')));
    return { kind: 0, order: 0, tx, block: Number(r.blockNumber), fee: 1n };
  }
}
describe.skipIf(!existsSync(ANVIL))('EVM, a real local node', () => {
  test('several writers, both kinds of transaction, plain, packed and locked', async () => {
    const program = Bun.spawn([ANVIL, '--port', '18645', '--chain-id', '31337', '--gas-limit', '100000000', '--quiet'], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });
    stops.push(() => program.kill());
    const node = new Anvil();
    await until(() => ask(node.url, 'eth_chainId'));
    const plain = random(1_300_000), one = await saveOn(node, plain, { piece: 125_000, writers: [node.signer(), node.signer(true), node.signer()] });
    expect(await readBack(one.id, node.url, plain)).toContain('not proven, no payment is named');
    const words = f.toUtf8('columns of data\n'.repeat(60_000)), two = await saveOn(node, words, { piece: 125_000, writers: [node.signer(true)] });
    expect(two.opening.pack).toBe('zstd');
    await readBack(two.id, node.url, words);
    const secret = random(1_100_000), l = await f.lock({ data: f.bytesSource(secret), type: 'video/mp4', hideSize: true }), parts: Uint8Array[] = [];
    for await (const c of l.chunks()) parts.push(c);
    const three = await saveOn(node, f.concat(...parts), { piece: 125_000, locked: true, opening: { type: 'locked', lock: l.lock } });
    expect(await readBack(three.id, node.url, secret, { key: l.key })).toContain('video/mp4');
    program.kill();
    await program.exited;
  }, 120_000);
});

// ---------------------------------------------------------------- Bitcoin
const BITCOIND = process.env.BITCOIND ?? '';
class Regtest extends MockNode {
  readonly network = 'bitcoin-local' as const;
  readonly plain = 'http://127.0.0.1:18543';
  readonly url = 'http://tester:p%40ss@127.0.0.1:18543';
  rpc = (method: string, params: unknown[] = []) => ask(this.plain, method, params, 'Basic ' + Buffer.from('tester:p@ss').toString('base64'));
  signer(): Signer {
    const keys = keysFrom('bitcoin-local', random(32));
    let coins: Coin[] = [];
    const send = async (tx: Tx) => { await this.rpc('sendrawtransaction', [Buffer.from(encodeTx(tx)).toString('hex'), 0]); return idOf(tx); };
    return {
      address: keys.address,
      land: async (record) => {
        if (!coins.length) {
          const [hash] = await this.rpc('generatetoaddress', [1, keys.address]), block = await this.rpc('getblock', [hash, 2]), out = block.tx[0].vout[0];
          coins = [{ tx: block.tx[0].txid, vout: 0, value: BigInt(Math.round(out.value * 1e8)) }];
          await this.rpc('generatetoaddress', [100, keys.address]);
        }
        const entry = entryFor(keys, record), coin = coins[0]!, value = 500_000n;
        const before: Tx = { version: 2, lockTime: 0, ins: [spend(coin, keys.script)], outs: [{ value, script: entry.pay }, { value: 100_000n, script: keys.script }, { value: coin.value - value - 101_000n, script: keys.script }] };
        signAll(before, [{ secret: keys.secret }]);
        const id = await send(before);
        // A second coin goes in next to the record, so the signature has to cover more than one input.
        const after = reveal(keys, entry, { tx: id, vout: 0, value }, [{ tx: id, vout: 1, value: 100_000n }], 330n);
        const tx = await send(after);
        coins = [{ tx: id, vout: 2, value: coin.value - value - 101_000n }];
        return { tx, raw: encodeTx(after) };
      },
    };
  }
  answer(): unknown { return null; }
  override async land(signer: Signer, record: Uint8Array): Promise<Landed> {
    const { tx } = await signer.land(record);
    await this.rpc('generatetoaddress', [1, signer.address]);
    return { kind: 0, order: 0, tx, block: await this.rpc('getblockcount'), fee: 1n };
  }
}
/** The simple addresses of an Esplora API, answered by the same node. */
function esplora(node: Regtest, change = (path: string, body: Buffer) => body) {
  const server = Bun.serve({
    port: 0,
    fetch: async (request) => {
      const path = new URL(request.url).pathname.slice(4);
      try {
        if (path === '/block-height/0') return new Response(await node.rpc('getblockhash', [0]));
        const [, , tx, what] = path.split('/'), t = await node.rpc('getrawtransaction', [tx, 1]);
        if (what === 'status') return Response.json({ confirmed: true, block_height: (await node.rpc('getblockheader', [t.blockhash])).height });
        if (what === 'raw') return new Response(new Uint8Array(change(path, Buffer.from(t.hex, 'hex'))));
      } catch { /* not there */ }
      return new Response('Not found', { status: 404 });
    },
  });
  stops.push(() => server.stop(true));
  return `http://127.0.0.1:${server.port}/api`;
}
describe.skipIf(!BITCOIND)('Bitcoin, a real local node', () => {
  test('through the node itself and through an Esplora API', async () => {
    const program = Bun.spawn([BITCOIND, '-regtest', `-datadir=${dir}`, '-rpcport=18543', '-port=18544', '-rpcuser=tester', '-rpcpassword=p@ss', '-txindex=1', '-fallbackfee=0.0001', '-listen=0', '-connect=0', '-minrelaytxfee=0', '-printtoconsole=0'], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });
    stops.push(() => program.kill());
    const node = new Regtest();
    await until(() => node.rpc('getblockcount'));
    const plain = random(1_000_001), saved = await saveOn(node, plain, { piece: 389_975, writers: [node.signer(), node.signer()] });
    await readBack(saved.id, node.url, plain);
    const web = esplora(node);
    await readBack(saved.id, web, plain);
    await readBack(saved.id, web + '/', plain, { more: ['--at-once', '1'] });

    const { tx } = f.parseId(saved.id), wrong = async (address: string, id = saved.id) => { const r = await runReader(id, address, fresh()); expect(r.code).toBe(3); return r.stderr; };
    // The witness is not part of a Bitcoin transaction ID. A node that changes the record or the signature in it must still be found out.
    for (const at of [500, 90]) expect(await wrong(esplora(node, (path, body) => { if (path.includes(tx) && path.endsWith('raw')) { const w = body.indexOf(Buffer.from('TAR\x01\x04', 'latin1')); body[at === 500 ? w + 60 : w - 100]! ^= 1; } return body; }))).toMatch(/was changed|holds no record/);
    expect(await wrong(node.url, saved.id.replace(/\d+$/, (b) => String(Number(b) - 1)))).toMatch(/does not have transaction/);
    expect(await wrong(web, saved.id.replace(/\d+$/, (b) => String(Number(b) - 1)))).toMatch(/does not have transaction/);
    program.kill();
    await program.exited;
  }, 180_000);
});

// ---------------------------------------------------------------- Solana
const SOLANA = process.env.SOLANA_LOCAL_RPC ?? 'http://127.0.0.1:18899';
const up = await ask(SOLANA, 'getVersion').then((v) => Number(v['solana-core'].split('.').slice(0, 2).join('.')) >= 4.4, () => false);
async function* list<T>(items: Iterable<T>) { yield* items; }
/** A payment the way a wallet makes it: an ordinary transaction with one transfer and one memo. */
async function pay(from: Wallet, to: string, memo: string): Promise<{ tx: string; slot: number }> {
  const { blockhash } = (await ask(SOLANA, 'getLatestBlockhash', [{ commitment: 'finalized' }])).value, amount = Buffer.alloc(12), text = Buffer.from(memo);
  amount.writeUInt32LE(2); amount.writeBigUInt64LE(1_000_000n, 4);
  const short = (n: number) => Buffer.from(n < 128 ? [n] : [(n & 127) | 128, n >> 7]);
  const message = Buffer.concat([Buffer.from([1, 0, 2, 4]), base58.decode(from.address), base58.decode(to), new Uint8Array(32), base58.decode(f.MEMO_PROGRAM), base58.decode(blockhash),
    Buffer.from([2, 2, 2, 0, 1]), short(12), amount, Buffer.from([3, 1, 0]), short(text.length), text]);
  const key = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), from.secret.subarray(0, 32)]), format: 'der', type: 'pkcs8' });
  const signature = sign(null, message, key), tx = await ask(SOLANA, 'sendTransaction', [Buffer.concat([Buffer.from([1]), signature, message]).toString('base64'), { encoding: 'base64' }]);
  const slot = await until(async () => { const s = (await ask(SOLANA, 'getSignatureStatuses', [[tx]])).value[0]; return s?.confirmationStatus === 'finalized' ? s.slot : Promise.reject(new Error('waiting')); });
  return { tx, slot: slot as number };
}
describe.skipIf(!up)('Solana, a real local node', () => {
  test('two writers, a proven payer, junk from a stranger, and a node without history', async () => {
    const c = createSolana({ network: 'solana-local', rpc: [SOLANA], piecesPerSecond: 200 });
    stops.push(() => c.close());
    const funded = async () => { const w = await c.newWallet(); await ask(SOLANA, 'requestAirdrop', [w.address, 100_000_000]); await until(async () => ((await c.balance(w.address)).final ? 1 : Promise.reject(new Error('waiting')))); return w; };
    const [payer, stranger, one, two] = await Promise.all([funded(), funded(), funded(), funded()]) as [Wallet, Wallet, Wallet, Wallet];
    const original = random(400_000), path = fresh();
    await writeFile(path, original);
    const p = await f.prepare(path, path + '.packed'), item = f.newItemNumber(), maxContent = (await c.rates()).maxContent;
    const draft: f.Draft = { size: p.size, hash: p.hash, orig: p.orig, pack: p.pack, type: 'video/mp4', name: 'a "name"', desc: 'line\nline', tags: ['one', 'two'], payer: payer.address, by: 'someone' };
    f.checkDraft('solana-local', draft, { maxContent, writers: 2 });
    const other = 'ab'.repeat(32), payment = await pay(payer, one.address, f.payMemo([other, f.orderHash(item, draft)]));
    const save = async (d: f.Draft, wallets: Wallet[]) => {
      const opening: f.Opening = { ...d, writers: wallets.map((w) => w.address), piece: maxContent, paid: `solana-local:${payment.tx}:${payment.slot}` };
      const copy = new f.CopyIndex('solana-local', item, opening, p.blocks), data = await f.pathSource(p.path), options = { wallets, budget: () => 50_000_000n, onLanded: (l: Landed) => copy.add(l) };
      try { await c.send(f.dataRecords({ item, opening, data, blocks: p.blocks }), options); } finally { await data.close(); }
      await pay(stranger, wallets[0]!.address, 'TAR junk');
      await c.send(list(copy.indexRecords()), options);
      await c.send(list([copy.closingRecord()]), options);
      return copy.id();
    };
    const id = await save(draft, [one, two]);
    expect(await readBack(id, SOLANA, original)).toMatch(/^Payer +proven$/m);

    // The same payment under other words must not count.
    const fake = await save({ ...draft, name: 'other name', links: [{ rel: 'version-of', id }] }, [one]);
    expect(await readBack(fake, SOLANA, original)).toMatch(/^Payer +NOT PROVEN/m);

    // Only getTransaction is taken away in one, and the history of wallets in the other.
    for (const gone of ['getTransaction', 'getSignaturesForAddress']) {
      const poor = Bun.serve({ port: 0, idleTimeout: 60, fetch: async (request) => { const body = (await request.json()) as any; return body.method === gone ? Response.json({ jsonrpc: '2.0', id: 1, ...(gone === 'getTransaction' ? { result: null } : { error: { code: -32601, message: 'Method not found' } }) }) : fetch(SOLANA, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); } });
      expect(await readBack(id, `http://127.0.0.1:${poor.port}`, original)).toMatch(/^Payer +proven$/m);
      poor.stop(true);
    }
    // About 140 seconds of waiting for final blocks. A busy computer makes blocks at half the speed.
  }, 900_000);
});
