// Items made to split two honest readers. Every one must get the same answer from both readers, and the answer the format gives.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { createHash, generateKeyPairSync, randomBytes, sign, verify, type KeyObject } from 'node:crypto';
import { ed25519 } from '@noble/curves/ed25519.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as f from '../src/format';
import { signWith } from './format-made';
import { base58, bothReaders, EvmMock, MockNode, runReader, saveOn, sha, SolanaMock, type Entry, type SaveOptions } from './format-mock';

setDefaultTimeout(120_000);
let dir = '';
beforeAll(async () => { dir = await mkdtemp(join(tmpdir(), 'format-attack-')); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });
let outs = 0;
const fresh = () => join(dir, `alone-${outs++}`);
const random = (n: number) => new Uint8Array(randomBytes(n));
type Answer = 'valid' | 'not valid' | 'not found';

/** Rewrites the content of every record of one kind. */
const edit = (kind: number, work: (content: Uint8Array, order: number) => Uint8Array): Partial<SaveOptions> => ({ change: (r) => (r.kind === kind ? { ...r, bytes: f.concat(r.bytes.subarray(0, 25), work(r.bytes.slice(25), r.order)) } : r) });
const json = (kind: number, work: (v: any) => unknown) => edit(kind, (c) => { const v = work(JSON.parse(f.fromUtf8(c))); return typeof v === 'string' ? f.toUtf8(v) : f.encodeJson(v); });
/** Rewrites the index and puts its new hash into the closing. */
const index = (work: (whole: Uint8Array) => void): Partial<SaveOptions> => {
  let hash = '';
  return { change: (r) => {
    if (r.kind === 3) { const c = r.bytes.slice(25); work(c); hash = sha(c); return { ...r, bytes: f.concat(r.bytes.subarray(0, 25), c) }; }
    if (r.kind === 4) { const c = JSON.parse(f.fromUtf8(r.bytes.subarray(25))); c.index.hash = hash; return { ...r, bytes: f.concat(r.bytes.subarray(0, 25), f.encodeJson(c)) }; }
    return r;
  } };
};
const chains: [string, () => MockNode, number][] = [['Solana', () => new SolanaMock(), 3881], ['EVM', () => new EvmMock(), 125_000]];

for (const [name, make, piece] of chains) describe(name, () => {
  const run = async (options: Partial<SaveOptions>, answer: Answer, original = random(9000), after?: (node: MockNode) => void) => {
    const node = make(), saved = await saveOn(node, original, { piece, ...options });
    after?.(node);
    const r = await bothReaders(dir, node, saved.id);
    expect(r.answer, `${r.why} | ${r.library}`).toBe(answer);
    if (r.data) expect(sha(r.data)).toBe(sha(original));
    return r;
  };

  test('a known field with a wrong type, form or length', async () => {
    const wrong: Record<string, unknown>[] = [{ by: 'x'.repeat(61) }, { by: null }, { desc: null }, { desc: 'x'.repeat(1501) }, { tags: Array(9).fill('a') }, { tags: [''] }, { tags: 'a' }, { links: 'x' }, { links: [null] }, { links: [{ rel: 'version-of' }] }, { links: [{ rel: 'Version', id: 'solana:x:1' }] },
      { links: [{ rel: 'version-of', id: 'solana:x:01' }] }, { links: [{ rel: 'version-of', id: 'solana:x:9007199254740992' }] }, { payer: 'x' }, { payer: 'x'.repeat(19) + ' ' }, { type: 'video' }, { type: 'Video/mp4' }, { type: 'video/mp4\u00e9' }, { name: 5 }, { name: 'é'.repeat(101) }, { paid: 5 }, { paid: 'solana:x:1' }, { paid: `bnb:0x${'ab'.repeat(32)}:1` },
      { lock: null }, { lock: {} }, { type: 'locked', lock: null }, { pack: 'gzip' }, { orig: null }, { hash: 'x' }, { size: 9001 }, { piece: 4_000_001 }, { piece: 499 }];
    for (const w of wrong) await run(json(1, (o) => ({ ...o, ...w })), 'not valid');
    for (const field of ['name', 'payer', 'type', 'orig', 'pack', 'hash', 'piece', 'writers']) await run(json(1, ({ [field]: _, ...o }) => o), 'not valid');
    for (const extra of ['x', 'bc1pqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq', '0x' + '1'.repeat(39), '1'.repeat(31), null]) await run(json(1, (o) => ({ ...o, writers: [...o.writers, extra] })), 'not valid');
    await run(json(1, (o) => ({ ...o, writers: [...o.writers, o.writers[0]] })), 'not valid');
  });
  test('what is allowed', async () => {
    for (const w of [{ name: '' }, { by: '' }, { desc: '' }, { tags: [] }, { links: [] }, { later: true }, { later: null }, { later: { a: [[[[[0]]]]] } }, { '': 1 }, { type: 'text/plain;charset=UTF-8' }, { payer: 'a1'.repeat(10) },
      { links: [{ rel: 'reply-to', id: 'later-network:abc:7' }, { rel: 'copy-of', id: 'solana:x:1', more: 1 }] }]) await run(json(1, (o) => ({ ...o, ...w })), 'valid');
    await run(json(4, (c) => ({ ...c, txs: 5, index: { ...c.index, ...(name === 'Solana' ? { txs: 5 } : { from: 'x', to: null }) } })), 'valid');
  });
  test('JSON that programs read differently, also in fields nobody knows', async () => {
    for (const kind of [1, 4]) for (const bad of ['1.5', '-1', '-0', '1e+21', '9007199254740992', '9007199254740993', '1.0', '01', '"\\ud800"', '{"\\udc00":1}', '"\\u007f"', '"\\/"', '{"1":1}', '{"a":1,"a":1}', '[1, 2]', '[[[[[[[[1]]]]]]]]', '[[[[[[[{}]]]]]]]'])
      await run(json(kind, (o) => JSON.stringify(o).replace('{', `{"later":${bad},`)), 'not valid');
    // The outermost object is level 1, so seven more fit.
    for (const kind of [1, 4]) await run(json(kind, (o) => JSON.stringify(o).replace('{', '{"later":[[[[[[["[{[{"]]]]]]],')), 'valid');
    for (const front of [[0xef, 0xbb, 0xbf], [0x20], [0xff]]) await run(edit(1, (c) => f.concat(new Uint8Array(front), c)), 'not valid');
    await run(edit(1, (c) => f.concat(c, new Uint8Array([10]))), 'not valid');
    await run(edit(4, () => f.toUtf8('[1]')), 'not valid');
    await run(edit(4, () => f.toUtf8('null')), 'not valid');
    await run(edit(4, () => new Uint8Array(0)), 'not valid');
  });
  test('a closing that is not complete, or says something else', async () => {
    for (const w of [{ pieces: 0 }, { pieces: '3' }, { size: 1 }, { hash: null }, { opening: null }, { opening: [] }, { opening: { tx: 'x', block: 1 } }, { index: null }, { index: [] }]) await run(json(4, (c) => ({ ...c, ...w })), 'not valid');
    for (const w of name === 'Solana' ? [{ from: null }, { to: 0 }, { count: 0 }, { count: 2 }, { hash: 5 }] : [{ txs: [] }, { txs: null }, { txs: [null] }, { count: 2 }, { count: 0 }]) await run(json(4, (c) => ({ ...c, index: { ...c.index, ...w } })), 'not valid');
    await run(json(4, (c) => (name === 'Solana' ? c : { ...c, index: { ...c.index, count: 2, txs: [...c.index.txs, c.index.txs[0]] } })), name === 'Solana' ? 'valid' : 'not valid');
  });
  test('the order on the chain', async () => {
    // The same block is allowed everywhere.
    await run({ perBlock: 1000, between: async ({ node }) => { node.block--; }, change: (r) => r }, 'valid');
    // The closing is not above the opening or the index, a piece is above the index. The blocks are what the closing and the index say.
    await run(json(4, (c) => ({ ...c, opening: { ...c.opening, block: 999_999 } })), 'not valid');
    await run(json(4, (c) => (name === 'Solana' ? { ...c, index: { ...c.index, to: 999_999 } } : { ...c, index: { ...c.index, txs: [{ ...c.index.txs[0], block: 999_999 }] } })), 'not valid');
    await run(index((w) => { const v = f.view(w); if (name === 'Solana') v.setUint32(w.length - 12, 500_000, true); else v.setUint32(w.length - 8, 500_000, true); }), 'not valid');
    await run(index((w) => { const v = f.view(w); v.setUint32(name === 'Solana' ? 45 : w.length - 4, 0xffffffff, true); }), 'not valid');
  });
  test('locked data with 1 to 16 bytes left over', async () => {
    const lock = { c: 'A256GCM' as const, v: 1 as const, n: '0'.repeat(14) }, as = (o: any) => { const { orig: _, ...rest } = o; return { ...rest, type: 'locked', lock }; };
    for (const [size, answer] of [[1, 'not valid'], [16, 'not valid'], [17, 'valid'], [1_000_001, 'not valid'], [1_000_016, 'not valid'], [1_000_017, 'valid'], [1_000_000, 'valid']] as const) {
      const node = make(), saved = await saveOn(node, random(size), { piece, ...json(1, as) }), r = await bothReaders(dir, node, saved.id, new Uint8Array(32));
      expect(r.answer, `${size}`).toBe(answer);
      if (answer === 'valid') expect(r.why).toMatch(/The item is VALID, but it does not open/);
    }
    for (const w of [{ orig: 9000 }, { desc: '' }, { tags: [] }, { pack: 'zstd' }, { lock: { ...lock, v: 2 } }, { lock: { ...lock, n: 'A'.repeat(14) } }]) await run(json(1, (o) => ({ ...as(o), ...w })), 'not valid');
  });
  test('what the ID leads to is no record, or another one', async () => {
    const node = make(), saved = await saveOn(node, random(9000), { piece }), w = saved.writers[0]!, item = saved.item;
    const look = async (bytes: Uint8Array, options = {}) => { const l = await node.land(w, bytes, options); return (await bothReaders(dir, node, f.formatId({ network: node.network, tx: l.tx, block: l.block }))).answer; };
    const five = f.concat(f.encodeRecord(4, item, 0, f.encodeJson(saved.closing)).bytes);
    expect(await look(five)).toBe('valid');
    five[4] = 5;
    expect(await look(five)).toBe('not found');
    expect(await look(f.toUtf8('hello'))).toBe('not found');
    expect(await look(f.encodeRecord(4, item, 0, new Uint8Array(0)).bytes.subarray(0, 24))).toBe('not found');
    expect(await look(f.encodeRecord(2, item, 0, new Uint8Array(5)).bytes)).toBe('not valid');
    if (name === 'Solana') expect(await look(f.encodeRecord(4, item, 0, f.encodeJson(saved.closing)).bytes, { err: true })).toBe('not found');
    // Every record that the item needs, taken away one by one.
    for (const e of node.entries.slice(0, 3 + f.pieceCount(saved.opening))) { const all = node.entries; node.entries = all.filter((x) => x !== e); expect((await bothReaders(dir, node, saved.id)).answer).toBe('not found'); node.entries = all; }
  });
});

describe('Solana, several records for one place', () => {
  /** A second record that the chain could hold in the same slot under an ID that begins the same. Only a writer can make one, by choosing the first half of the signature. */
  class Twins extends SolanaMock {
    private chosen = new Map<string, bigint>();
    protected override sign(key: KeyObject, message: Uint8Array): Buffer { return this.choose(key, message, BigInt(1000 + this.chosen.size)); }
    private choose(key: KeyObject, message: Uint8Array, nonce: bigint): Buffer { const s = signWith(Buffer.from(key.export({ format: 'jwk' }).d!, 'base64url'), message, nonce); this.chosen.set(base58(s), nonce); return s; }
    /** With `forged` the last bit of the signature is another one. */
    twin(of: Entry, content: Uint8Array, signer = of.signer, forged = false): Entry {
      const r = f.decodeRecord(of.record)!, raw = Uint8Array.from(of.raw), at = raw.length - 64;
      if (content.length !== r.content.length) throw new Error('Only the same length');
      raw.set(content, at - content.length); raw.set(f.base58Bytes(signer, 32)!, 42);
      const nonce = this.chosen.get(of.tx)!, id = this.choose(this.keys.get(signer)!, raw.subarray(0, at), nonce);
      if (forged) { id[40]! ^= 1; this.chosen.set(base58(id), nonce); }
      raw.set(id, at);
      const e = { ...of, tx: base58(id), signer, record: f.encodeRecord(r.kind, r.item, r.order, content).bytes, raw };
      this.entries.splice(this.entries.indexOf(of), 0, e);
      return e;
    }
    of(kind: number, order: number): Entry { return this.entries.find((e) => { const r = f.decodeRecord(e.record); return r?.kind === kind && r.order === order; })!; }
  }
  const setup = async (size: number, options: Partial<SaveOptions> = {}) => { const node = new Twins(), original = random(size), saved = await saveOn(node, original, { piece: 3881, ...options }); return { node, original, saved, look: async () => { const r = await bothReaders(dir, node, saved.id); if (r.data) expect(sha(r.data)).toBe(sha(original)); return r.answer; } }; };

  test('the hash of the block picks, whichever comes first', async () => {
    const { node, look } = await setup(20_000);
    node.twin(node.of(2, 0), random(3881));
    expect(await look()).toBe('valid');
    node.twin(node.of(2, 3), random(3881));
    expect(await look()).toBe('valid');
    // Without the right one the answer is "not found", never "not valid".
    const right = node.entries.filter((e) => f.decodeRecord(e.record)?.kind === 2 && f.decodeRecord(e.record)?.order === 0).at(-1)!;
    node.entries.splice(node.entries.indexOf(right), 1);
    expect(await look()).toBe('not found');
  });
  test('a piece that reaches into two blocks: each block picks by itself', async () => {
    const { node, look } = await setup(1_500_000, { perBlock: 60 }), n = Math.floor(1_000_000 / 3881), split = 1_000_000 - n * 3881, right = f.decodeRecord(node.of(2, n).record)!.content.slice();
    const a = right.slice(), b = right.slice();
    a.fill(1, split); b.fill(2, 0, split);
    const twin = node.twin(node.of(2, n), a);
    node.twin(twin, b);
    expect(await look()).toBe('valid');
    node.entries = node.entries.filter((e) => !(f.decodeRecord(e.record)?.kind === 2 && f.decodeRecord(e.record)?.order === n && f.sameBytes(f.decodeRecord(e.record)!.content, right)));
    expect(await look()).toBe('valid');
  });
  test('64 choices for a block are tried, 65 are not, and the same bytes count once', async () => {
    const { node, look } = await setup(20_000);
    for (let n = 0; n < 5; n++) node.twin(node.of(2, n), random(3881));
    for (let i = 0; i < 3; i++) node.twin(node.of(2, 4), f.decodeRecord(node.of(2, 4).record)!.content.slice());
    expect(await look()).toBe('valid');
    node.twin(node.of(2, 0), random(3881)); node.twin(node.of(2, 0), random(3881));
    expect(await look()).toBe('valid');
    node.twin(node.of(2, 0), random(3881));
    expect(await look()).toBe('not found');
  });
  test('records that break another rule are no choice', async () => {
    const { node, saved, look } = await setup(20_000), stranger = node.signer(), one = node.of(2, 1);
    for (let i = 0; i < 70; i++) { node.twin(one, random(3881), stranger.address); }
    for (let i = 0; i < 70; i++) node.twin(one, random(3881)).block++;
    for (let i = 0; i < 70; i++) node.twin(one, random(3881)).err = true;
    for (let i = 0; i < 70; i++) await node.land(saved.writers[0]!, f.encodeRecord(2, saved.item, 1, random(3881)).bytes, { block: one.block });
    expect(await look()).toBe('valid');
  });
  test('a record that its wallet did not sign is no choice, not even when it is the only one', async () => {
    const { node, saved } = await setup(20_000), address = node.start(), look = async () => (await runReader(saved.id, address, fresh())).code;
    for (let i = 0; i < 70; i++) node.twin(node.of(2, 1), random(3881), undefined, true);
    expect(await look()).toBe(0);
    const right = node.entries.filter((e) => f.decodeRecord(e.record)?.kind === 2 && f.decodeRecord(e.record)?.order === 2), only = node.twin(right[0]!, f.decodeRecord(right[0]!.record)!.content.slice(), undefined, true);
    node.entries = node.entries.filter((e) => e !== right[0]);
    expect(node.entries).toContain(only);
    expect(await look()).toBe(3);
    node.stop();
  });
  test('index parts: the hash in the closing picks, and only between from and to', async () => {
    const { node, saved, look } = await setup(5_000_000, { perBlock: 200 }), main = saved.writers[0]!;
    if (!('from' in saved.closing.index)) throw new Error('Solana');
    const { count, from, to } = saved.closing.index, piece = saved.opening.piece;
    expect(count).toBe(5);
    const add = (n: number, block: number, content = random(f.decodeRecord(node.of(3, n).record)!.content.length)) => node.land(main, f.encodeRecord(3, saved.item, n, content).bytes, { block });
    for (let n = 0; n < 5; n++) await add(n, from);
    expect(await look()).toBe('valid');
    for (let i = 0; i < 70; i++) { await add(0, from - 1); await add(0, to + 1); await add(count + i, from, random(piece)); }
    expect(await look()).toBe('valid');
    // The length of a part is no condition. Only the hash decides.
    await add(1, to, random(3)); await add(1, to);
    expect(await look()).toBe('valid');
    await add(1, to, random(4));
    expect(await look()).toBe('not found');
  });
  test('the first slot must be the lowest one', async () => {
    const of = async (options: Partial<SaveOptions>) => { const node = new SolanaMock(), saved = await saveOn(node, random(9000), { piece: 3881, ...options }); return (await bothReaders(dir, node, saved.id)).answer; };
    const move = (by: number) => index((w) => { const v = f.view(w), at = 41; v.setBigUint64(at, v.getBigUint64(at, true) - BigInt(by), true); for (let p = at + 8; p < w.length; p += 12) v.setUint32(p, v.getUint32(p, true) + by, true); });
    expect(await of(move(0))).toBe('valid');
    expect(await of(move(1))).toBe('not valid');
  });
  test('an instruction in front that begins like a record decides', async () => {
    for (const [front, answer] of [[[0x54, 0x41, 0x52, 1, 5], 'not found'], [[0x54, 0x41, 0x52, 1], 'not found'], [[0x54, 0x41, 0x52, 2], 'valid'], [[0x54, 0x41, 0x52], 'valid']] as const) {
      const node = new SolanaMock();
      node.front = new Uint8Array(front);
      const saved = await saveOn(node, random(9000), { piece: 3800 });
      expect((await bothReaders(dir, node, saved.id)).answer).toBe(answer);
    }
  });
});

const reader = (await import('../src/format/reader/tar-read.mjs' as string)) as {
  signedBy(key: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean; readItem(id: string, node: string, atOnce: number): Promise<unknown>;
  whoPaid(item: { id: string; network: string; node: string; opening: object }, solana?: string): Promise<string>; NotFound: new () => Error; NotValid: new () => Error;
};
describe('a node that lies can only cause "not found"', () => {
  const lie = async (kinds: string, change: (t: any) => void) => {
    const node = new EvmMock(), saved = await saveOn(node, random(300_000), { piece: 125_000 }), answer = node.answer.bind(node);
    node.answer = (method, p) => { const t = JSON.parse(JSON.stringify(answer(method, p) ?? null)); if (t?.input && kinds.includes(String(Number('0x' + t.input.slice(10, 12))))) change(t); return t; };
    const url = node.start(), { runReader } = await import('./format-mock'), r = await runReader(saved.id, url, join(dir, `lie-${randomBytes(4).toString('hex')}`));
    node.stop();
    return r;
  };
  test('about any record, on an EVM network', async () => {
    for (const kind of ['1', '2', '3', '4']) for (const change of [(t: any) => { t.input = t.input.slice(0, -2) + (t.input.endsWith('00') ? '01' : '00'); }, (t: any) => { t.input = '0x5441520105' + t.input.slice(12); }, (t: any) => { t.type = '0x3'; }, (t: any) => { t.blockNumber = '0x1'; }, (t: any) => { t.input = '0x'; }]) {
      const r = await lie(kind, change);
      expect(r.stderr, `kind ${kind}, ${change}`).toMatch(/Stopped: NOT FOUND/);
      expect(r.code).toBe(3);
    }
  });
});
describe('the signature of a Solana transaction', () => {
  const { Point } = ed25519, L = Point.Fn.ORDER, little = (n: bigint) => { const b = Buffer.alloc(32); for (let i = 0; i < 32; i++) { b[i] = Number(n & 255n); n >>= 8n; } return b; };
  const m = f.toUtf8('message'), hash = (r: Uint8Array, a: Uint8Array) => BigInt('0x' + createHash('sha512').update(r).update(a).update(m).digest().reverse().toString('hex')) % L;
  const T = Point.fromHex('26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05'), a = 12345n, r = 6789n;
  const make = (A: InstanceType<typeof Point>, R: InstanceType<typeof Point>) => { const k = A.toBytes(), q = R.toBytes(), s = (r + hash(q, k) * a) % L; return [k, Buffer.concat([q, little(s)])] as const; };
  test('normal keys, and what the runtime itself says', () => {
    for (let i = 0; i < 20; i++) {
      const { privateKey, publicKey } = generateKeyPairSync('ed25519'), key = Buffer.from(publicKey.export({ format: 'jwk' }).x!, 'base64url'), text = randomBytes(i * 30), good = sign(null, text, privateKey);
      expect(reader.signedBy(key, text, good)).toBe(true);
      for (const at of [0, 31, 32, 63]) { const bad = Buffer.from(good); bad[at]! ^= 1; expect(reader.signedBy(key, text, bad)).toBe(verify(null, text, publicKey, bad)); }
      const more = Buffer.concat([good.subarray(0, 32), little(BigInt('0x' + Buffer.from(good.subarray(32)).reverse().toString('hex')) + L)]);
      expect(reader.signedBy(key, text, more)).toBe(false);
    }
  });
  test('a part of small order next to a normal key is allowed, small order alone is not', () => {
    const A = Point.BASE.multiply(a), R = Point.BASE.multiply(r);
    for (const [x, y] of [[A, R], [A.add(T), R], [A, R.add(T)], [A.add(T), R.add(T)]] as const) { const [k, s] = make(x, y); expect(reader.signedBy(k, m, s)).toBe(true); }
    // All eight points of small order, as the key and as R, and the ways to write them that are not canonical.
    for (let i = 0, p = Point.ZERO; i < 8; i++, p = p.add(T)) {
      const R0 = R.toBytes(), k = p.toBytes();
      expect(reader.signedBy(k, m, Buffer.concat([R0, little(r)]))).toBe(false);
      const [key] = make(A, R), s = (hash(p.toBytes(), key) * a) % L;
      expect(reader.signedBy(key, m, Buffer.concat([p.toBytes(), little(s)]))).toBe(false);
    }
    const P = 2n ** 255n - 19n;
    for (const y of [P, P + 1n, P + 3n, 2n ** 255n - 1n, 1n + 2n ** 255n, P - 1n + 2n ** 255n]) expect(reader.signedBy(little(y), m, Buffer.concat([R.toBytes(), little(1n)]))).toBe(false);
  });
});
test('a payment for an item on a main network must be on the main network of Solana', async () => {
  const at = (network: string, paid?: string) => reader.whoPaid({ id: '00'.repeat(16), network, node: 'http://127.0.0.1:1/', opening: { paid } }), tx = '5'.repeat(88);
  for (const network of ['solana', 'ethereum', 'bnb', 'xlayer', 'robinhood', 'bitcoin']) for (const from of ['solana-devnet', 'solana-testnet', 'solana-local']) expect(await at(network, `${from}:${tx}:1`)).toMatch(/^NOT PROVEN/);
  for (const network of ['bnb-testnet', 'solana-devnet', 'bitcoin-testnet4', 'evm-local']) expect(await at(network, `solana:${tx}:1`)).toMatch(/^not checked/);
  expect(await at('solana')).toMatch(/^not proven, no payment/);
});
test('what is wrong inside a lock does not change the answer', async () => {
  const data = random(3000), key = new Uint8Array(32).fill(6), l = await f.lockWith({ data: f.bytesSource(data), type: 'video/mp4' }, key, new Uint8Array(7)), parts: Uint8Array[] = [];
  for await (const c of l.chunks()) parts.push(c);
  const node = new SolanaMock(), saved = await saveOn(node, f.concat(...parts), { piece: 3881, locked: true, opening: { type: 'locked', lock: l.lock } });
  expect((await bothReaders(dir, node, saved.id, key)).data).toEqual(data);
  const other = await bothReaders(dir, node, saved.id, new Uint8Array(32));
  expect(other.answer).toBe('valid');
  expect(other.why).toMatch(/The item is VALID, but it does not open/);
});
