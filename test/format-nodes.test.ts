// What a node can do to the stand-alone reader: say its own address, answer without an end, be busy for a moment. And what the reader does with a secret.
import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as f from '../src/format';
import { EvmMock, READER, runReader, saveOn } from './format-mock';

setDefaultTimeout(150_000);
let dir = '', n = 0;
beforeAll(async () => { dir = await mkdtemp(join(tmpdir(), 'format-nodes-')); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });
const servers: ReturnType<typeof Bun.serve>[] = [];
afterEach(() => { for (const s of servers.splice(0)) s.stop(true); });
const serve = (answer: (r: Request) => Response | Promise<Response>): string => { const s = Bun.serve({ port: 0, fetch: answer }); servers.push(s); return `http://127.0.0.1:${s.port}`; };
/** The reader as if it was just started, and what it says about an item on each of these nodes, one after the other. */
async function why(id: string, ...nodes: string[]): Promise<string> {
  const { readItem } = await import(`../src/format/reader/tar-read.mjs?${n++}`);
  let text = '';
  for (const node of nodes) text = await readItem(id, node, 2).then(() => 'it was read', (e: Error) => e.message);
  return text;
}
const evm = `evm-local:0x${'ab'.repeat(32)}:5`, bitcoin = `bitcoin-local:${'ab'.repeat(32)}:5`;

describe('a message never shows the address of the node', () => {
  const key = 'SECRET123', words = (url: string) => `no method at ${url} for the key ${key}`;
  const node = Bun.which('node'), says: [string, string, (r: Request) => Response][] = [
    ['an error that stays', evm, (r) => Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32601, message: words(r.url) } })],
    ['a path without the name of the server', evm, (r) => Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32601, message: words(new URL(r.url).pathname + new URL(r.url).search) } })],
    ['something that is no transaction', evm, (r) => Response.json({ jsonrpc: '2.0', id: 1, result: { blockNumber: '0x5', type: '0x2', gas: words(r.url), nonce: words(r.url), chainId: words(r.url) } })],
    ['a page that is no JSON', bitcoin, (r) => new Response(new URL(r.url).pathname.endsWith('/block-height/0') ? '0'.repeat(64) : new URL(r.url).pathname)],
  ];
  for (const [what, id, answer] of says) for (const path of [`/v2/${key}`, `/rpc?apikey=${key}`]) if (id === evm || !path.includes('?')) test(`${what}, ${path.split(/[/?]/)[1]}`, async () => {
    // Node repeats what it cannot read in its own errors, and Bun does not.
    const at = serve(answer) + path, text = node ? (await runReader(id, at, join(dir, `says-${n++}`), { runtime: node })).stderr : await why(id, at);
    expect(text).not.toContain(key);
    expect(text).not.toMatch(/127\.0\.0\.1/);
    expect(text).toMatch(/\(hidden\)|not JSON/);
  });
  test('also not when it never answers, and for a name and a password in the address', async () => {
    const node = serve((r) => Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32601, message: `${r.headers.get('authorization')} ${words(r.url)}` } })).replace('//', '//somebody:secret@');
    const text = await why(evm, node);
    expect(text).not.toMatch(/secret|somebody|127\.0\.0\.1/);
    expect(text).not.toContain(btoa('somebody:secret'));
  });
});

test('an answer without an end is given up', async () => {
  let ended = false;
  const part = new Uint8Array(1 << 20).fill(32), node = serve(() => new Response(new ReadableStream({ async pull(c) { await Bun.sleep(1); c.enqueue(part); }, cancel() { ended = true; } })));
  expect(await why(evm, node)).toMatch(/far too long/);
  for (let i = 0; !ended && i < 100; i++) await Bun.sleep(50);
  expect(ended).toBe(true);
});

describe('a Bitcoin server of the Esplora kind', () => {
  const page = (r: Request): Response => (r.method === 'GET' && new URL(r.url).pathname === '/api/block-height/0' ? new Response('0'.repeat(64)) : new Response('Not found', { status: 404 }));
  const right = /does not have transaction/;
  test('after one that is down', async () => {
    expect(await why(bitcoin, 'http://127.0.0.1:9/api')).toMatch(/does not answer/);
    expect(await why(bitcoin, 'http://127.0.0.1:9/api', `${serve(page)}/api`)).toMatch(right);
  });
  for (const [what, busy] of Object.entries<() => Response>({ 'that is busy for a moment': () => new Response('Too many requests', { status: 429 }), 'that fails one single time': () => new Response('', { status: 503 }), 'that shuts one out for a moment': () => new Response('Forbidden', { status: 403 }) }))
    test(what, async () => { let first = 0; expect(await why(bitcoin, `${serve((r) => (first++ < 2 ? busy() : page(r)))}/api`)).toMatch(right); });
  test('and a Bitcoin node that answers JSON-RPC and nothing else', async () => {
    const asked: string[] = [], node = serve(async (r) => { if (r.method !== 'POST') return new Response('', { status: 500 }); const { method } = (await r.json()) as { method: string }; asked.push(method); return Response.json({ id: 1, result: null, error: { code: -5, message: 'No such transaction' } }); });
    expect(await why(bitcoin, node)).toMatch(right);
    expect(asked).toContain('getblockhash');
  });
});

describe('locked data', () => {
  const save = async () => {
    const node = new EvmMock(), l = await f.lock({ data: f.bytesSource(new Uint8Array(randomBytes(5_000))), type: 'text/plain' }), parts: Uint8Array[] = [];
    for await (const p of l.chunks()) parts.push(p);
    return { node, key: l.key, saved: await saveOn(node, f.concat(...parts), { piece: 1_000, locked: true, opening: { type: 'locked', lock: l.lock } }) };
  };
  test('without a key it ends with an error and leaves nothing behind', async () => {
    const { node, saved } = await save(), out = join(dir, `none-${n++}`);
    for (const runtime of new Set([process.execPath, Bun.which('node') ?? process.execPath])) {
      const r = await runReader(saved.id, node.start(), out, { runtime });
      node.stop();
      expect(r.code).toBe(1);
      expect(r.stderr).toMatch(/needs its key/);
    }
    expect((await readdir(dir)).filter((x) => x.startsWith('none-'))).toEqual([]);
  });
  test('a typed key opens it, and nobody else on this computer can read what comes out', async () => {
    const { node, key, saved } = await save(), out = join(dir, `open-${n++}`);
    const run = Bun.spawn([process.execPath, READER, saved.id, '--node', node.start(), '--out', out], { stdin: Buffer.from(`${f.toHex(key)}\n`), stdout: 'pipe', stderr: 'pipe', env: { PATH: process.env.PATH } });
    expect(await run.exited).toBe(0);
    node.stop();
    expect((await stat(out)).mode & 0o777).toBe(0o600);
  });
});
