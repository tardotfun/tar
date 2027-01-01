import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { base58 } from '@scure/base';
import type { Landed, NetworkId, RecordBytes } from '../src/connector';
import * as f from '../src/format';

setDefaultTimeout(120_000);

let dir = '';
beforeAll(async () => { dir = await mkdtemp(join(tmpdir(), 'format-')); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

const hash = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const MAIN: Record<string, string> = { solana: 'So11111111111111111111111111111111111111112', evm: '0x' + '11'.repeat(20), bitcoin: 'bc1p' + 'q'.repeat(58) };
let seq = 0;
const fakeTx = (network: NetworkId) => {
  const h = createHash('sha256').update(`tx ${seq++}`).digest('hex');
  return f.family(network) === 'solana' ? base58.encode(new Uint8Array(Buffer.from(h + h, 'hex'))) : (f.family(network) === 'evm' ? '0x' : '') + h;
};

async function save(network: NetworkId, original: Uint8Array, piece: number, extra: Partial<f.Opening> = {}, locked = false) {
  const path = join(dir, `in-${seq++}`);
  await writeFile(path, original);
  const p = await f.prepare(path, path + '.packed', { locked });
  const opening: f.Opening = { writers: [MAIN[f.family(network)]!], size: p.size, hash: p.hash, ...(locked ? {} : { orig: p.orig }), pack: p.pack, piece, type: 'application/octet-stream', name: 'example', payer: MAIN[f.family(network)]!, ...extra };
  const item = f.newItemNumber(), copy = new f.CopyIndex(network, item, opening, p.blocks), data = await f.pathSource(p.path);
  const chain = new Map<string, { record: RecordBytes; landed: Landed }>();
  let block = 1000;
  const send = async (records: AsyncIterable<RecordBytes> | Iterable<RecordBytes>) => {
    for await (const record of records) {
      if (record.bytes.length - f.HEADER > piece) throw new Error('A record is too large');
      const landed: Landed = { kind: record.kind, order: record.order, tx: fakeTx(network), block: block++, fee: 1n };
      chain.set(landed.tx, { record, landed });
      copy.add(landed);
    }
  };
  try { await send(f.dataRecords({ item, opening, data, blocks: p.blocks })); } finally { await data.close(); }
  await send(copy.indexRecords());
  await send([copy.closingRecord()]);
  return { p, opening, item, copy, chain, id: copy.id() };
}

/** Follows the steps of the format from the ID alone. */
function rebuild(id: string, chain: Map<string, { record: RecordBytes; landed: Landed }>) {
  const { network, tx } = f.parseId(id);
  const get = (t: string, kind: number) => { const r = f.decodeRecord(chain.get(t)!.record.bytes)!; expect(r.kind).toBe(kind as f.Kind); return r; };
  const last = get(tx, 4), closing = f.decodeClosing(last.content, network), first = get(closing.opening.tx, 1), opening = f.decodeOpening(first.content), signer = opening.writers[0]!;
  f.checkPair({ item: first.item, signer, content: opening }, { item: last.item, signer, content: closing });
  const all = [...chain.values()], pieces = all.filter((x) => x.record.kind === 2).sort((a, b) => a.record.order - b.record.order);
  const indexParts = 'txs' in closing.index ? closing.index.txs.map((p) => get(p.tx, 3).content) : all.filter((x) => x.record.kind === 3).sort((a, b) => a.record.order - b.record.order).map((x) => x.record.bytes.subarray(25));
  const bytes = f.concat(...indexParts);
  expect(hash(bytes)).toBe(closing.index.hash);
  const index = f.decodeIndex(bytes, network, opening), stored = new Uint8Array(opening.size);
  for (let n = 0; n < closing.pieces; n++) {
    const r = index.piece ? get(index.piece(n).tx, 2) : f.decodeRecord(pieces[n]!.record.bytes)!;
    expect(r.order).toBe(n);
    stored.set(r.content, n * opening.piece);
  }
  for (let b = 0; b * f.BLOCK < stored.length; b++) expect(hash(stored.subarray(b * f.BLOCK, (b + 1) * f.BLOCK))).toBe(f.toHex(index.blocks.subarray(32 * b, 32 * b + 32)));
  return { opening, closing, stored, index };
}

describe('round trips', () => {
  const sizes = { '1 byte': 1, '1 block': f.BLOCK, 'blocks plus one byte': 3 * f.BLOCK + 1, '50 MB': 50_000_000 };
  for (const [name, size] of Object.entries(sizes)) for (const [network, piece] of [['solana', 3881], ['ethereum', 125_000], ["bitcoin", 389_975]] as const) {
    test(`${name} on ${network}`, async () => {
      const original = new Uint8Array(randomBytes(size)), s = await save(network, original, piece);
      const r = rebuild(s.id, s.chain);
      expect(r.opening.pack).toBe('none');
      expect(hash(r.stored)).toBe(hash(original));
    }, 60_000);
  }
  test('packed when it saves 5%, and the original comes back', async () => {
    const original = f.toUtf8('columns, colors and vector data. '.repeat(100_000)), s = await save('xlayer', original, 125_000);
    expect(s.opening.pack).toBe('zstd');
    const r = rebuild(s.id, s.chain), at = join(dir, 'packed'), out = join(dir, 'unpacked');
    await writeFile(at, r.stored);
    await f.unpackTo(at, out, r.opening.orig!, r.opening.hash);
    expect(hash(new Uint8Array(await readFile(out)))).toBe(hash(original));
  });
});

describe('records', () => {
  const item = f.newItemNumber(), base: f.Opening = { writers: [MAIN.solana!], size: 10, hash: 'ab'.repeat(32), piece: 3881, orig: 10, pack: 'none', type: 'text/plain', name: 'n', payer: MAIN.solana! };
  const refuses = (change: object, why: RegExp) => expect(() => f.openingRecord(item, { ...base, ...change } as f.Opening)).toThrow(why);

  test('the header is 25 bytes, little-endian', () => {
    const r = f.encodeRecord(2, f.fromHex('000102030405060708090a0b0c0d0e0f'), 0x01020304, f.toUtf8('x'));
    expect(f.toHex(r.bytes)).toBe('544152' + '01' + '02' + '000102030405060708090a0b0c0d0e0f' + '04030201' + '78');
    expect(f.decodeRecord(r.bytes)).toMatchObject({ kind: 2, order: 0x01020304 });
  });
  test('what is not a record gives null', () => {
    const good = f.encodeRecord(2, item, 0, f.toUtf8('x')).bytes, with_ = (at: number, v: number) => { const b = good.slice(); b[at] = v; return b; };
    for (const b of [new Uint8Array(0), good.subarray(0, 24), with_(0, 0), with_(3, 0), with_(3, 2), with_(4, 0), with_(4, 5), with_(4, 6)]) expect(f.decodeRecord(b)).toBeNull();
    expect(() => f.encodeRecord(2, item, 2 ** 32, good)).toThrow();
    expect(() => f.encodeRecord(2, item, -1, good)).toThrow();
  });
  test('an opening comes back the same, and unknown fields are ignored', () => {
    const o = { ...base, desc: 'words\nmore', tags: ['a', 'b'], by: 'someone', links: [{ rel: 'version-of' as const, id: `solana:${'2'.repeat(88)}:7` }], paid: `solana:${'3'.repeat(88)}:9` };
    expect(f.decodeOpening(f.openingRecord(item, o).bytes.subarray(25))).toEqual(o);
    expect(f.decodeOpening(f.encodeJson({ ...base, later: 1 }))).toEqual(base);
  });
  test('wrong openings are refused', () => {
    refuses({ size: 0, orig: 0 }, /size/); refuses({ size: -1 }, /size/); refuses({ size: 1.5 }, /size/); refuses({ size: 2 ** 53 }, /size/);
    refuses({ hash: 'AB'.repeat(32) }, /hash/); refuses({ writers: [] }, /writers/); refuses({ writers: [MAIN.solana, MAIN.solana] }, /twice/); refuses({ writers: [MAIN.evm, MAIN.evm!.replace('0x11', '0x11')] }, /twice/);
    refuses({ piece: 10 }, /piece/); refuses({ pack: 'gzip' }, /pack/); refuses({ orig: 11 }, /same/); refuses({ pack: 'zstd' }, /smaller/);
    refuses({ type: 'locked' }, /lock/); refuses({ type: 'video' }, /type/); refuses({ name: 'x'.repeat(201) }, /name/); refuses({ name: '\ud800' }, /text/); refuses({ name: 'é'.repeat(101) }, /name/);
    refuses({ desc: 'x'.repeat(1501) }, /desc/); refuses({ tags: Array(9).fill('a') }, /tags/); refuses({ tags: [''] }, /tag/); refuses({ links: [{ rel: 'other', id: '' }] }, /link/); refuses({ links: [{ rel: 'copy-of', id: 'solana:x:1' }] }, /item ID/);
    refuses({ type: 'locked', lock: { c: 'A256GCM', v: 1, n: '0'.repeat(14) } }, /only its name/);
  });
  test('an opening that grows past its limit when written is refused before anyone pays', () => {
    expect(f.openingRecord(item, { ...base, desc: 'x'.repeat(1500) }).bytes.length).toBeLessThan(3525);
    refuses({ desc: '\u0001'.repeat(1500) }, /may be 3500/);
    refuses({ desc: 'x'.repeat(1500), piece: 1000 }, /one transaction/);
  });
  test('item IDs', () => {
    for (const id of [`solana:${'5'.repeat(88)}:488313328`, `xlayer:0x${'ab'.repeat(32)}:0`, `bitcoin:${'ab'.repeat(32)}:900000`]) expect(f.formatId(f.parseId(id))).toBe(id);
    for (const id of ['', 'solana', `other:0x${'ab'.repeat(32)}:1`, `bnb:0x${'AB'.repeat(32)}:1`, `bnb:0x${'ab'.repeat(32)}:01`, `bnb:0x${'ab'.repeat(32)}:-1`, `bnb:0x${'ab'.repeat(32)}:1:2`, `bitcoin:0x${'ab'.repeat(32)}:1`, `toString:0x${'ab'.repeat(32)}:1`]) expect(() => f.parseId(id)).toThrow();
  });
});

describe('after a restart', () => {
  const setup = async (network: NetworkId = 'bnb', size = 2_500_000, piece = 125_000) => {
    const bytes = new Uint8Array(randomBytes(size)), m = await f.measure(f.bytesSource(bytes)), main = MAIN[f.family(network)]!;
    const opening: f.Opening = { writers: [main], size, hash: m.hash, piece, orig: size, pack: 'none', type: 'text/plain', name: 'n', payer: main };
    return { bytes, blocks: m.blocks, opening, item: f.newItemNumber(), data: f.bytesSource(bytes) };
  };
  const collect = async (r: AsyncIterable<RecordBytes>) => { const out: RecordBytes[] = []; for await (const x of r) out.push(x); return out; };

  test('records from any place are the same bytes', async () => {
    const s = await setup(), all = await collect(f.dataRecords(s));
    expect(all.length).toBe(21);
    for (const from of [0, 1, 7, 8, 20, 21, 30]) expect((await collect(f.dataRecords({ ...s, from }))).map((r) => hash(r.bytes))).toEqual(all.slice(from).map((r) => hash(r.bytes)));
    const some = await collect(f.dataRecords({ ...s, skip: (k, n) => k === 1 || n % 3 > 0 }));
    expect(some.map((r) => r.order)).toEqual([0, 3, 6, 9, 12, 15, 18]);
  });
  test('each record keeps its own bytes', async () => {
    const s = await setup(), all = await collect(f.dataRecords(s)), before = all.map((r) => hash(r.bytes));
    for (const r of all) r.bytes.fill(0);
    expect((await collect(f.dataRecords(s))).map((r) => hash(r.bytes))).toEqual(before);
    expect(new Set(all.map((r) => r.bytes.buffer)).size).toBe(all.length);
  });
  test('data that changed on disk is never sent', async () => {
    const s = await setup(), out: number[] = [];
    s.bytes[2_100_000]! ^= 1;
    await expect((async () => { for await (const r of f.dataRecords(s)) out.push(r.order); })()).rejects.toThrow(/Block 2 changed/);
    expect(out.length).toBe(17);
  });
  test('the index waits for every piece, and the order of arrival does not matter', async () => {
    for (const network of ['bnb', 'solana', 'bitcoin'] as const) {
      const s = await setup(network, 1_000_000, 100_000), landed: Landed[] = Array.from({ length: 10 }, (_, order) => ({ kind: 2, order, tx: fakeTx(network), block: 100 + order, fee: 1n }));
      const make = (list: Landed[]) => { const c = new f.CopyIndex(network, s.item, s.opening, s.blocks); for (const l of list) c.add(l); return c; };
      expect(() => make(landed.slice(1)).index()).toThrow(/1 pieces have not landed/);
      expect(make(landed.slice(0, 4)).firstMissing()).toBe(4);
      const late = { ...landed[3]!, tx: fakeTx(network), block: 900 }, one = make([...landed, late]), two = make([late, ...landed.toReversed(), ...landed]);
      expect(f.toHex(one.index())).toBe(f.toHex(two.index()));
      expect(() => one.closing()).toThrow(/Index record 0/);
      one.add({ kind: 3, order: 0, tx: fakeTx(network), block: 200, fee: 1n });
      expect(() => one.closing()).toThrow(/opening/);
      expect(() => one.add({ ...landed[0]!, block: 5, tx: fakeTx(network) })).toThrow(/earlier/);
      expect(() => one.add({ ...landed[0]!, order: 10 })).toThrow(/No such piece/);
      expect(() => one.add({ ...landed[0]!, tx: 'x' })).toThrow();
    }
  });
});

describe('small things that other parts trust', () => {
  test('wallets are the same in any letter case only on EVM networks', () => {
    const evm = '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd', other = MAIN.solana!;
    expect(f.sameWallet(evm, '0x' + evm.slice(2).toUpperCase())).toBe(true);
    expect(f.sameWallet(evm, evm.replace('a', 'b'))).toBe(false);
    expect(f.sameWallet(other, other)).toBe(true);
    expect(f.sameWallet(other, other.toLowerCase())).toBe(false);
  });
  test('what landed twice counts where it landed first', () => {
    const s = { opening: { writers: [MAIN.evm!], size: 10, hash: '0'.repeat(64), orig: 10, pack: 'none', piece: 1000, type: 'text/plain', name: 'x', payer: MAIN.solana! } as f.Opening }, [low, high] = ['0x' + '1'.repeat(64), '0x' + '2'.repeat(64)];
    const places = [[7, low], [7, high], [9, low], [9, high]] as const, first = (kind: number, list: readonly (readonly [number, string])[]) => { const c = new f.CopyIndex('bnb', f.newItemNumber(), s.opening, new Uint8Array(32)); for (const [block, tx] of list) c.add({ kind, order: 0, tx, block, fee: 1n } as Landed); return kind === 1 ? c.openingAt : c.closingAt; };
    for (const kind of [1, 4]) for (const a of places) for (const b of places) { const [block, tx] = a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]) ? a : b; expect(first(kind, [a, b])).toEqual({ block, tx }); }
  });
  test('hex, positions and lengths that do not fit are refused', async () => {
    for (const bad of ['0', 'AB', 'zz', '0x12']) expect(() => f.fromHex(bad)).toThrow(/hex/);
    expect(f.sameBytes(new Uint8Array(2), new Uint8Array(3))).toBe(false);
    expect(f.sameBytes(new Uint8Array(3), new Uint8Array(2))).toBe(false);
    for (const source of [f.bytesSource(new Uint8Array(10)), f.blobSource(new Blob([new Uint8Array(10)]))]) {
      expect((await source.read(2, 8)).length).toBe(8);
      await expect(source.read(3, 8)).rejects.toThrow(/past the end/);
    }
    await expect(f.bytesSource(new Uint8Array(10)).read(-1, 2)).rejects.toThrow(/past the end/);
    expect(f.badPath('a\ud800')).toMatch(/valid text/);
  });
  test('the smallest piece has room for the closing', () => {
    expect(f.closingFits('solana', { size: 10, piece: 500 })).toBe(true);
    expect(f.closingFits('solana', { size: 10, piece: 499 })).toBe(false);
  });
});

describe('packing', () => {
  const at = async (b: Uint8Array) => { const p = join(dir, `pack-${seq++}`); await writeFile(p, b); return p; };
  test('only when it saves 5%', async () => {
    const noise = await at(new Uint8Array(randomBytes(200_000))), p = await f.prepare(noise, noise + '.p');
    expect(p).toMatchObject({ pack: 'none', size: 200_000, path: noise });
    expect(await Bun.file(noise + '.p').exists()).toBe(false);
    const almost = await at(f.concat(new Uint8Array(randomBytes(96_000)), new Uint8Array(4_000))), enough = await at(f.concat(new Uint8Array(randomBytes(90_000)), new Uint8Array(10_000)));
    expect((await f.prepare(almost, almost + '.p')).pack).toBe('none');
    expect((await f.prepare(enough, enough + '.p')).pack).toBe('zstd');
    await expect(f.prepare(await at(new Uint8Array(0)), 'x')).rejects.toThrow(/no data/);
  });
  test('packed data that lies is stopped', async () => {
    const zeros = await at(new Uint8Array(100_000_000)), p = await f.prepare(zeros, zeros + '.p', { level: 3 }), out = join(dir, 'zeros');
    expect(p.size).toBeLessThan(20_000);
    expect((await readFile(p.path))[4]! & 31).toBe(0);
    await expect(f.unpackTo(p.path, out, 1_000_000, p.hash)).rejects.toThrow(/another size/);
    // 100 MB again, in a frame that does not say how much comes out.
    const bomb = await at(f.concat(f.fromHex('28b52ffd0068'), ...Array.from({ length: 763 }, (_, n) => f.fromHex(n < 762 ? '02001000' : '03001000'))));
    await expect(f.unpackTo(bomb, out, 1_000_000, p.hash)).rejects.toBeInstanceOf(f.NotFound);
    await expect(f.unpackTo(p.path, out, 100_000_001, p.hash)).rejects.toThrow(/another size/);
    await expect(f.unpackTo(p.path, out, 100_000_000, '0'.repeat(64))).rejects.toThrow(/hash/);
    expect(await Bun.file(out).exists()).toBe(false);
    const cut = await at(new Uint8Array(await readFile(p.path)).subarray(0, p.size - 5));
    await expect(f.unpackTo(cut, out, 100_000_000, p.hash)).rejects.toThrow();
  }, 60_000);
  test('a window that needs too much memory is refused', async () => {
    if (!Bun.which('zstd')) return;
    const data = await at(f.concat(new Uint8Array(randomBytes(20_000_000)))), wide = data + '.wide';
    await Bun.$`zstd -q --no-check --ultra --long=27 -o ${wide} ${data}`;
    await expect(f.unpackTo(wide, join(dir, 'wide'), 20_000_000, hash(new Uint8Array(await readFile(data))))).rejects.toThrow(/too much memory/);
  });
  test('the ordinary zstd program opens it', async () => {
    if (!Bun.which('zstd')) return;
    const text = await at(f.toUtf8('plain words '.repeat(3_000_000))), p = await f.prepare(text, text + '.p', { level: 3 });
    expect(p.pack).toBe('zstd');
    await Bun.$`zstd -q -d --long=23 -f -o ${text + '.back'} ${p.path}`.quiet().catch(async () => { await Bun.write(p.path + '.zst', Bun.file(p.path)); await Bun.$`zstd -q -d --long=23 -f -o ${text + '.back'} ${p.path + '.zst'}`.quiet(); });
    expect(hash(new Uint8Array(await readFile(text + '.back')))).toBe(p.hash);
  });
  test('the writer sets none of the five lowest bits of the descriptor, and gives the size', async () => {
    for (const [size, level] of [[100, 19], [300, 3], [70_000, 9], [9_000_000, 3], [20_000_000, 9]] as const) {
      const text = await at(new Uint8Array(size).map((_, i) => (i >> 5) & 15)), p = await f.prepare(text, text + '.p', { level }), mark = (await readFile(p.path))[4]!;
      expect(p.pack).toBe('zstd');
      expect(mark & 31).toBe(0);
      expect(mark >> 5).toBeGreaterThan(0);
      await f.unpackTo(p.path, text + '.back', size, p.hash);
    }
  }, 60_000);
  test('exactly one frame: nothing in front, nothing after, whole', async () => {
    const plain = new Uint8Array(randomBytes(300_000)), frame = new Uint8Array(Bun.zstdCompressSync(plain)), junk = f.concat(f.fromHex('502a4d1804000000'), f.toUtf8('junk')), h = hash(plain);
    const run = async (b: Uint8Array) => f.unpackTo(await at(b), join(dir, 'frame'), plain.length, h);
    await run(frame);
    await expect(run(f.concat(junk, frame))).rejects.toThrow(/begin with a zstd frame/);
    for (const after of [junk, frame, f.fromHex('00')]) await expect(run(f.concat(frame, after))).rejects.toThrow(/after its frame/);
    for (const cut of [1, 4, 5, 200_000, frame.length - 3]) await expect(run(frame.subarray(0, -cut))).rejects.toThrow(/cut off/);
  });
  test('a block whose first bytes lie in two readings from the disk, and a disk that says no', async () => {
    const block = (size: number, last = 0) => { const b = new Uint8Array(3 + size).fill(7), head = last | (size << 3); b.set([head & 255, (head >> 8) & 255, head >> 16]); return b; };
    const frame = f.concat(f.fromHex('28b52ffd0068'), ...Array.from({ length: 7 }, () => block(131_072)), block(131_041), block(10, 1)), orig = 7 * 131_072 + 131_041 + 10, h = hash(new Uint8Array(orig).fill(7)), from = await at(frame), to = join(dir, 'across');
    expect(frame.length - 13).toBe(2 ** 20 - 1);
    await f.unpackTo(from, to, orig, h);
    expect(hash(new Uint8Array(await readFile(to)))).toBe(h);
    await expect(f.unpackTo(from, to, orig, '0'.repeat(64))).rejects.toBeInstanceOf(f.NotFound);
    expect(await Bun.file(to).exists()).toBe(false);
    const no = await f.unpackTo(from, join(dir, 'nowhere', 'x'), orig, h).catch((e) => e);
    expect(no.code).toBe('ENOENT');
    expect(no).not.toBeInstanceOf(f.FormatError);
  });
  test('the frame is followed however the parts fall', async () => {
    for (const size of [1, 100, 5000, 70_000, 200_000]) for (const level of [1, 19]) {
      const plain = new Uint8Array(size).map((_, i) => (i * i) >> 7), frame = new Uint8Array(Bun.zstdCompressSync(plain, { level }));
      for (const step of [1, 3, 7, frame.length]) {
        const parts = async function* () { for (let i = 0; i < frame.length; i += step) yield frame.subarray(i, i + step); }, out: Uint8Array[] = [];
        for await (const p of f.oneFrame(parts(), plain.length)) out.push(p);
        expect(f.sameBytes(f.concat(...out), frame)).toBe(true);
      }
    }
  });
});
