// What a person can give wrongly, and what a server can answer at a bad moment.
import { afterAll, expect, test } from 'bun:test';
import { base58 } from '@scure/base';
import { readdirSync } from 'node:fs';
import { keyFrom } from '../src/chains/solana/codec';
import { bytesSource, concat, lock, makeFolder, pathSource, prepare, toHex, toUtf8 } from '../src/format';
import { connect, network, networks, nodesOf } from '../src/tool/networks';
import { fault } from '../src/tool/save';
import { readSecret, readWallet } from '../src/tool/wallets';
import { noise } from './evm-chain';
import { EvmMock, saveOn, sha } from './format-mock';
import { endAll, ends, judge, MAIN, Place, run } from './tool';

afterAll(endAll);
const said = (p: Promise<unknown>): Promise<string> => p.then(() => 'nothing was wrong', (e: Error) => e.message);

test('the address of a Solana wallet is not taken for its key', async () => {
  using place = new Place();
  const key = keyFrom(noise(32, 3)), solana = network('solana'), list = (b: Uint8Array) => JSON.stringify([...b]);
  expect(await readWallet(solana, place.put('list', list(key.secret)))).toEqual(key.secret);
  expect(await readWallet(solana, place.put('letters', base58.encode(key.secret)))).toEqual(key.secret);
  // Everybody knows the address, so as a key it would open a wallet that everybody can empty.
  for (const [name, text] of [['address', key.address], ['address-list', list(key.publicKey)], ['half', list(key.secret.subarray(0, 32))]] as const) expect(await said(readWallet(solana, place.put(name, text)))).toContain('It must be a list of 64 numbers');
});

test('a key that is typed into the command is refused with the right advice', async () => {
  const hex = 'ab'.repeat(32), locked = await said(readSecret(hex, 'locked')), wallet = await said(readSecret(hex, 'wallet'));
  expect(locked).toContain('The key of locked data does not belong in the command');
  expect(locked).not.toContain('wallet');
  expect(wallet).toContain('Move the money to a new wallet');
  using place = new Place();
  for (const words of [12, 24]) {
    const phrase = Array.from({ length: words }, (_, i) => ['plate', 'sun', 'absorber'][i % 3]).join(' '), all = (await said(readSecret(phrase, 'wallet'))) + ends(await run(['save', place.put('a', 'a'), '--on', 'solana', '--wallet', `solana=${phrase}`]), 1).all;
    expect(all.split('Move the money to a new wallet').length).toBe(3);
    expect(all).not.toContain('plate');
  }
});

test('a list of nodes can lie in the home folder', async () => {
  using place = new Place();
  place.put('nodes.txt', '# my node\nftp://wrong.example\n');
  const r = ends(await run(['price', place.put('a', 'a'), '--on', 'solana', '--node', 'solana=@~/nodes.txt'], { env: { HOME: place.path } }), 1);
  expect(r.err).toContain('A node of solana has no usable address');
});

test('a full disk is named as that, and a fault of a node as one of a node', () => {
  const full = Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
  for (const e of [full, new Error(full.message)]) expect(fault(e, 'bnb')).toBe('The disk beside the data is full. Make room on it first.');
  expect(fault(new Error('The node does not answer'), 'bnb')).toBe('The node does not answer. If a node is at fault, name others with --node bnb=<address>.');
});

test('the address of a node is named in the form that is taken', async () => {
  using place = new Place();
  const r = ends(await run(['price', place.put('a', 'a'), '--on', 'solana', '--node', 'solana=ftp://secret.example']), 1);
  expect(r.err).toContain('It begins with https:// or http://');
  expect(r.err).not.toContain('secret');
});

test('a path that begins with ~ is one in the home folder', async () => {
  using place = new Place();
  const data = place.put('a', 'a'), r = ends(await run(['save', data, '--on', 'evm-local', '--node', 'evm-local=http://127.0.0.1:9', '--wallet', 'evm-local=~/me.txt'], { env: { HOME: place.path } }), 1);
  expect(r.err).toContain(`There is nothing at ${place.at('me.txt')}`);
});

test('a wrong option is named in one line', async () => {
  for (const args of [['--most', '-1'], ['--most'], ['--nothing'], ['--yes=1']]) expect(ends(await run(['save', 'a', ...args]), 1).err).toMatch(/^[^\n]{20,140}[^.]\. See {2}tarfun --help\n$/);
});

test('a server that is no Solana node is named as that', async () => {
  using place = new Place();
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: async (r) => { const asked = await r.json() as any, one = (q: any) => ({ jsonrpc: '2.0', id: q.id, result: '0x1' }); return Response.json(Array.isArray(asked) ? asked.map(one) : one(asked)); } }), node = `http://127.0.0.1:${server.port}`;
  const price = ends(await run(['price', place.put('a', 'a'), '--on', 'solana-local', '--node', `solana-local=${node}`]), 1);
  expect(price.err).toContain('Solana on this computer cannot be used now. The Solana node gave no list of prices, so look whether its address is right.');
  for (const r of [await run(['read', `solana-local:${'2'.repeat(88)}:5`, '--node', `solana-local=${node}`, '--to', place.at('to')]), await judge(`solana-local:${'2'.repeat(88)}:5`, node, place.at('back'))]) {
    expect(r.code).toBe(3);
    expect(r.err).toContain('The node gave an answer that this program cannot read');
    expect(r.err).not.toMatch(/undefined|not an object|is not a function/);
  }
  server.stop(true);
}, 60_000);

test('an old version of the program that runs the tool is named', async () => {
  const { tooOld } = await import('../src/tool/say');
  expect(tooOld('1.3.9')).toContain('This needs Bun 1.4.4 or newer, and this is Bun 1.3.9');
  for (const version of ['1.4.4', '1.4.10', '1.5.0', '2.0.0']) expect(tooOld(version)).toBeNull();
});

test('a server of Bitcoin that is busy for a moment is still asked in its own language', async () => {
  using place = new Place();
  for (const [failures, path] of [[2, ''], [99, '/api']] as const) {
    let asked = 0;
    const posts: string[] = [], server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (r) => {
      if (r.method === 'POST') { posts.push(new URL(r.url).pathname); return new Response('', { status: 404 }); }
      return asked++ < failures ? new Response('busy', { status: asked % 2 ? 429 : 503 }) : new Response('123');
    } });
    const n = network('bitcoin-local'), c = await connect(n, nodesOf(n, [`http://127.0.0.1:${server.port}${path}`], false), { folder: place.path });
    await said(c.height());
    expect(asked).toBeGreaterThan(2);
    // Bitcoin Core is asked with POST, and this one is no Bitcoin Core.
    expect(posts).toEqual([]);
    await c.close?.();
    server.stop(true);
  }
}, 60_000);

test('a folder that is not safe to unpack is called valid, and nothing is written', async () => {
  using place = new Place();
  const tar: Uint8Array[] = [], node = new EvmMock();
  for await (const p of makeFolder([{ path: 'aa/evil', data: bytesSource(toUtf8('out')) }]).bytes()) tar.push(p.slice());
  // The same archive with a path that leads out of the folder, and with the sum that belongs to it.
  const bytes = Buffer.concat(tar);
  bytes.write('..', 0, 'latin1');
  bytes.fill(' ', 148, 156);
  bytes.write(`${bytes.subarray(0, 512).reduce((a, b) => a + b, 0).toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
  const { id } = await saveOn(node, new Uint8Array(bytes), { piece: 125_000, opening: { type: 'folder', name: 'site' } }), url = node.start();
  try {
    const r = ends(await run(['read', id, '--node', `evm-local=${url}`, '--to', place.at('to')]), 1);
    expect(r.err).toContain('The item is VALID, and its folder is not safe to unpack, so nothing was written: a path is not safe');
    expect(r.err).not.toContain('NOT VALID');
    expect(readdirSync(place.at('to'))).toEqual([]);
  } finally { node.stop(); }
}, 60_000);

test('data that is larger than the disk is refused before it is unpacked, also when only the inside of the lock says so', async () => {
  using place = new Place();
  const node = new EvmMock(), zeros = new Uint8Array(20_000_000), at = place.put('zeros', zeros), p = await prepare(at, place.at('packed')), source = await pathSource(p.path), parts: Uint8Array[] = [], tar: Uint8Array[] = [];
  const locked = await lock({ data: source, type: 'application/octet-stream', packed: { orig: p.orig, hash: sha(zeros) } });
  for await (const part of locked.chunks()) parts.push(part);
  await source.close();
  for await (const part of makeFolder([{ path: 'a.bin', data: bytesSource(noise(3_000_000, 21)) }]).bytes()) tar.push(part.slice());
  const inLock = await saveOn(node, concat(...parts), { piece: 125_000, locked: true, opening: { type: 'locked', lock: locked.lock } }), open = await saveOn(node, zeros, { piece: 125_000 }), folder = await saveOn(node, concat(...tar), { piece: 125_000, opening: { type: 'folder', name: 'site' } });
  const url = node.start(), key = place.put('key', toHex(locked.key)), small = new URL('./tool-small-disk.ts', import.meta.url).pathname;
  let n = 0;
  const read = (id: string, disk: number, more: string[] = []) => run(['read', id, '--node', `evm-local=${url}`, '--to', place.at(`to-${++n}`), ...more], { program: [process.execPath, '--preload', small, MAIN], env: { SMALL_DISK: `${disk}` } });
  try {
    expect(inLock.opening.size).toBeLessThan(10_000);
    for (const [id, more] of [[inLock.id, ['--key', key]], [open.id, []]] as const) {
      expect(ends(await read(id, 19_000_000, [...more]), 1).err).toContain('This needs 20,000,000 bytes on the disk beside the data, and ');
      expect(readdirSync(place.at(`to-${n}`))).toEqual([]);
      ends(await read(id, 21_000_000, [...more]));
    }
    // A folder is there twice for a moment: as one tar, and unpacked.
    expect(ends(await read(folder.id, 8_000_000), 1).err).toMatch(/This needs 3,00\d,\d{3} bytes on the disk beside the data, and 1,\d{3},\d{3} are free/);
    expect(readdirSync(place.at(`to-${n}`))).toEqual([]);
    ends(await read(folder.id, 10_000_000));
  } finally { node.stop(); }
}, 120_000);

test('every main network can be used with the nodes that are built in, and beside one of your own', async () => {
  using place = new Place();
  const main = [...networks.values()].filter((n) => n.main), before = globalThis.fetch;
  let asked = 0;
  // Nothing is asked here. Only the settings are looked at.
  globalThis.fetch = (async () => { asked++; throw new Error('no network in this test'); }) as unknown as typeof fetch;
  try {
    expect(main.length).toBe(6);
    for (const n of main) for (const given of [[], ['https://node.example.com/x'], [n.nodes[0]!]]) {
      const nodes = nodesOf(n, given, true);
      expect([n.id, given.length, nodes.companies >= 2]).toEqual([n.id, given.length, true]);
      if (n.family !== 'bitcoin') await (await connect(n, nodes, { folder: place.at(`${n.id}-${given[0] ?? ''}`.replace(/\W/g, '_')) })).close?.();
    }
  } finally { globalThis.fetch = before; }
  expect(asked).toBe(0);
});
