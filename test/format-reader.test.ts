import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as f from '../src/format';
import { bothReaders, EvmMock, MockNode, runReader, saveOn, sha, SolanaMock, type SaveOptions } from './format-mock';

setDefaultTimeout(120_000);

let dir = '', n = 0;
beforeAll(async () => { dir = await mkdtemp(join(tmpdir(), 'format-reader-')); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });
const fresh = () => join(dir, `out-${n++}`);
const random = (size: number) => new Uint8Array(randomBytes(size));
const chains: [string, () => MockNode, number][] = [['Solana', () => new SolanaMock(), 3881], ['EVM', () => new EvmMock(), 125_000]];

/** The library and the stand-alone reader must always give the same answer. */
const both = (node: MockNode, id: string, key?: Uint8Array) => bothReaders(dir, node, id, key);

for (const [name, make, piece] of chains) describe(`a stranger rebuilds from ${name}`, () => {
  const save = async (original: Uint8Array, options: Partial<SaveOptions> = {}) => { const node = make(); return { node, saved: await saveOn(node, original, { piece, ...options }) }; };
  const good = async (original: Uint8Array, options: Partial<SaveOptions> = {}) => {
    const { node, saved } = await save(original, options), r = await both(node, saved.id);
    expect(r.why).not.toContain('Stopped');
    expect(r.library).toBeNull();
    expect(sha(r.data!)).toBe(sha(original));
    return { node, saved, ...r };
  };
  type Why = [reader: RegExp, library?: RegExp, answer?: string];
  const bad = async (options: Partial<SaveOptions>, reader: RegExp, library = reader, answer = 'not valid', original = random(20_000)) => {
    const { node, saved } = await save(original, options), r = await both(node, saved.id);
    expect(r.data).toBeNull();
    expect(r.answer).toBe(answer);
    expect(r.why).toMatch(reader);
    expect(r.library).toMatch(library);
  };

  test('with and without someone who watches the progress', async () => {
    const { node, saved } = await save(random(20_000)), seen: number[] = [], total = f.pieceCount(saved.opening);
    await f.rebuild(node.connector(), saved.id, fresh());
    await f.rebuild(node.connector(), saved.id, fresh(), { onProgress: (done, all) => { expect(all).toBe(total); seen.push(done); } });
    expect(seen).toEqual(Array.from({ length: total }, (_, i) => i + 1));
  });
  test('1 byte', () => good(random(1)));
  test('1 block', () => good(random(1_000_000)));
  test('blocks plus one byte', () => good(random(2_000_001)));
  test('packed data', async () => { const r = await good(f.toUtf8('row,column,color\n'.repeat(200_000))); expect(r.saved.opening.pack).toBe('zstd'); });
  if (name === 'Solana') test('many pieces in one slot are read as whole blocks', async () => { const { node } = await good(random(600_000), { perBlock: 40 }); expect(node.questions.getBlock).toBeGreaterThan(2); expect(node.questions.getTransaction).toBeLessThan(20); });
  if (name === 'Solana') test('a node that lacks something, and there is another way', async () => {
    const original = random(200_000), no = (): never => { throw { code: -32601, message: 'Method not found' }; }, empty = (): never => { throw { code: -32009, message: 'Slot was skipped, or missing in long-term storage' }; };
    for (const perBlock of [undefined, 40]) for (const [what, other] of Object.entries<Record<string, () => unknown>>({
      'no transaction by its ID': { getTransaction: () => null }, 'no whole blocks': { getBlock: empty }, 'no history for wallets': { getSignaturesForAddress: no }, 'an empty history': { getSignaturesForAddress: () => [] },
      'neither IDs nor a history': { getTransaction: () => null, getSignaturesForAddress: no },
    })) {
      const { node, saved } = await save(original, { perBlock }), usual = node.answer.bind(node);
      node.answer = (method, p) => (other[method] ? other[method]!() : usual(method, p));
      const r = await both(node, saved.id);
      expect(r.data && sha(r.data), `${what}, ${perBlock} | ${r.why}`).toBe(sha(original));
    }
  });
  if (name === 'Solana') test('a node that gives the first page of a history for ever is not asked for ever', async () => {
    // The opening shares its slot with pieces, so the reader has to ask for one more page to be sure.
    const { node, saved } = await save(random(200_000), { perBlock: 40 }), usual = node.answer.bind(node);
    node.answer = (method, p) => usual(method, method === 'getSignaturesForAddress' ? [p[0], { ...p[1], before: undefined }] : p);
    const r = await runReader(saved.id, node.start(), fresh());
    node.stop();
    expect(r.code).toBe(3);
    expect(r.stderr).toMatch(/list of transactions that this program cannot read/);
  });
  if (name === 'EVM') test('several writers, and a node that forgot transaction IDs', async () => {
    const node = new EvmMock();
    node.forgetful = true;
    const original = random(700_000), saved = await saveOn(node, original, { piece, writers: [node.signer(), node.signer(), node.signer()] }), r = await both(node, saved.id);
    expect(sha(r.data!)).toBe(sha(original));
  });

  test('locked data, and a wrong key', async () => {
    const original = random(1_200_000), l = await f.lock({ data: f.bytesSource(original), type: 'video/mp4', desc: 'private words' });
    const parts: Uint8Array[] = [];
    for await (const c of l.chunks()) parts.push(c);
    const { node, saved } = await save(f.concat(...parts), { locked: true, opening: { type: 'locked', lock: l.lock } });
    const right = await both(node, saved.id, l.key), wrong = await both(node, saved.id, new Uint8Array(32));
    expect(sha(right.data!)).toBe(sha(original));
    expect(right.stdout).toContain('private words');
    expect(wrong.data).toBeNull();
    expect(wrong.why).toMatch(/does not open/);
    const all = JSON.stringify(node.entries.map((e) => Buffer.from(e.raw).toString('latin1')));
    expect(all).not.toContain('private words');
    expect(all).not.toContain(sha(original));
  });

  test('junk from strangers and failed transactions change nothing', () => {
    return good(random(30_000), {
      async between({ node, item, opening, writers }) {
        const stranger = node.signer(), wrong = new Uint8Array(Math.min(piece, opening.size)).fill(7), last = opening.size - (f.pieceCount(opening) - 1) * piece;
        const mentions = [writers[0]!.address];
        await node.land(stranger, f.encodeRecord(2, item, 0, wrong).bytes, { mentions });
        await node.land(stranger, f.encodeRecord(1, item, 0, f.encodeJson({ ...opening, name: 'fake' })).bytes, { mentions });
        await node.land(stranger, f.encodeRecord(3, item, 0, wrong).bytes, { mentions });
        await node.land(stranger, f.toUtf8('TAR'), { mentions });
        await node.land(writers[0]!, f.encodeRecord(2, item, 0, wrong).bytes, { err: true });
        // From the real writer, but not a piece that fits, a piece of another item, and a late double.
        await node.land(writers[0]!, f.encodeRecord(2, item, 4_000_000, wrong).bytes);
        await node.land(writers[0]!, f.encodeRecord(2, item, f.pieceCount(opening) - 1, new Uint8Array(last - 1)).bytes);
        await node.land(writers[0]!, f.encodeRecord(2, f.newItemNumber(), 0, wrong).bytes);
        await node.land(writers[0]!, f.encodeRecord(2, item, 0, wrong).bytes);
      },
    });
  });
  test('a closing that points to the opening of someone else', async () => {
    const node = make(), victim = await saveOn(node, random(9000), { piece }), thief = node.signer();
    const landed = await node.land(thief, f.closingRecord(victim.item, victim.closing).bytes), r = await both(node, f.formatId({ network: node.network, tx: landed.tx, block: landed.block }));
    expect(r.data).toBeNull();
    expect(r.why).toMatch(/closing was not signed by the first writer/);
    expect(r.library).toMatch(/closing was not signed by the first writer/);
  });
  test('an opening that its first writer did not sign', async () => {
    const node = make(), victim = node.signer(), thief = node.signer();
    // The thief names the victim as main wallet, so the closing cannot be the thief's either.
    const saved = await saveOn(node, random(9000), { piece, writers: [thief], opening: { writers: [victim.address, thief.address] } }), r = await both(node, saved.id);
    expect(r.data).toBeNull();
    expect(r.why).toMatch(/opening was not signed by its first writer/);
    expect(r.library).toMatch(/opening was not signed by its first writer/);
  });
  test('a closing that points to another item of the same writer', async () => {
    const node = make(), writer = node.signer(), one = await saveOn(node, random(9000), { piece, writers: [writer] });
    const landed = await node.land(writer, f.closingRecord(f.newItemNumber(), one.closing).bytes), r = await both(node, f.formatId({ network: node.network, tx: landed.tx, block: landed.block }));
    expect(r.why).toMatch(/opening of another item/);
    expect(r.library).toMatch(/opening of another item/);
  });
  test('two openings and two closings: the ID decides', async () => {
    const node = make(), writer = node.signer(), item = f.newItemNumber(), a = random(9000), b = random(12_000);
    const one = await saveOn(node, a, { piece, writers: [writer], item }), two = await saveOn(node, b, { piece, writers: [writer], item });
    const again = await node.land(writer, f.closingRecord(item, one.closing).bytes);
    const ids = [[one.id, a], [two.id, b], [f.formatId({ network: node.network, tx: again.tx, block: again.block }), a]] as const;
    for (const [id, original] of ids) { const r = await both(node, id); expect(r.library).toBeNull(); expect(sha(r.data!)).toBe(sha(original)); }
  });

  const reopen = (edit: (v: any) => unknown, kind: number): Partial<SaveOptions> => ({
    change: (r) => (r.kind === kind ? f.encodeRecord(kind as f.Kind, f.decodeRecord(r.bytes)!.item, r.order, (() => { const v = edit(JSON.parse(f.fromUtf8(r.bytes.subarray(25)))); return typeof v === 'string' ? f.toUtf8(v) : f.encodeJson(v); })()) : r),
  });
  test('an opening that lies about its size', () => bad(reopen((o) => ({ ...o, size: 2 ** 40, orig: 2 ** 40 }), 1), /do not agree/));
  test('a closing that lies about the pieces', () => bad(reopen((c) => ({ ...c, pieces: c.pieces + 1 }), 4), /do not agree|wrong number/));
  test('a closing that lies about the index', () => bad(reopen((c) => ({ ...c, index: { ...c.index, hash: '0'.repeat(64) } }), 4), ...((name === 'Solana' ? [/right hash/, /right hash/, 'not found'] : [/hash of the index/]) as Why)));
  test('packed data that is not smaller', () => bad(reopen((o) => ({ ...o, pack: 'zstd' }), 1), /wrong "orig"/, /smaller/));
  test('locked without a lock', () => bad(reopen((o) => ({ ...o, type: 'locked' }), 1), /wrong "lock"/, /go together/));
  test('a piece size of one byte', () => bad(reopen((o) => ({ ...o, piece: 1 }), 1), /wrong "piece"/, /out of range/));
  test('numbers that are not whole', () => bad(reopen((o) => ({ ...o, size: 20000.5, orig: 20000.5 }), 1), /not whole/));
  test('a key given twice', () => bad(reopen((o) => JSON.stringify(o).replace('{', '{"name":"other",'), 1), /one allowed form/));
  test('spaces in the JSON', () => bad(reopen((o) => JSON.stringify(o, null, 1), 1), /one allowed form/));
  test('a changed byte in a piece', () => bad({ change: (r) => (r.kind === 2 && r.order === 0 ? { ...r, bytes: r.bytes.map((x, i) => (i === 30 ? x ^ 1 : x)) } : r) }, ...((name === 'Solana' ? [/right hash/, /Block 0 is wrong/, 'not found'] : [/Block 0 is wrong/]) as Why)));
  test('another version of the format', () => bad({ change: (r) => (r.kind === 1 ? { ...r, bytes: r.bytes.map((x, i) => (i === 3 ? 2 : x)) } : r) }, /holds no record/, undefined, 'not found'));
  test('packed data that grows past what the opening says', async () => {
    const node = make(), saved = await saveOn(node, new Uint8Array(50_000_000), { piece, level: 3, ...reopen((o) => ({ ...o, orig: 200_000 }), 1) }), r = await both(node, saved.id);
    expect(r.data).toBeNull();
    expect(r.why).toMatch(/another size/);
  });
  test('an ID with the wrong block', async () => {
    const { node, saved } = await save(random(100)), id = saved.id.replace(/\d+$/, (b) => String(Number(b) + 1)), r = await both(node, id);
    expect(r.answer).toBe('not found');
    expect(r.why).toMatch(/is in block/);
    expect(r.library).toMatch(/is not in block/);
  });
});

describe('Solana, what only happens there', () => {
  const junk = (node: MockNode, wallet: string, block: number, raw: Uint8Array) => node.entries.push({ tx: `${'J'.repeat(80)}${String(node.entries.length).replaceAll('0', 'z')}`, raw, block, err: false, signer: 'x', mentions: [wallet], record: new Uint8Array(0) });
  test('transactions that nobody can read, in the middle of the pieces', async () => {
    for (const perBlock of [undefined, 40]) for (const version of [130, 7]) {
      const node = new SolanaMock(), original = random(400_000), saved = await saveOn(node, original, { piece: 3881, perBlock });
      for (let block = 5000; block < node.block; block++) junk(node, saved.opening.writers[0]!, block, f.concat(new Uint8Array([version]), random(300)));
      const r = await both(node, saved.id);
      expect(r.why).not.toContain('Stopped');
      expect(sha(r.data!)).toBe(sha(original));
    }
  });
  test('a node that asks for patience with the number of another error', async () => {
    const node = new SolanaMock(), original = random(200_000), saved = await saveOn(node, original, { piece: 3881, perBlock: 20 }), answer = node.answer.bind(node);
    let n = 0;
    node.answer = (method, p) => { if (n++ % 3 === 1) throw { code: -32007, message: '50/second request limit reached' }; return answer(method, p); };
    const address = node.start(), out = fresh(), r = await runReader(saved.id, address, out);
    node.stop();
    expect(r.stderr).not.toContain('Stopped');
    expect(sha(new Uint8Array(await readFile(out)))).toBe(sha(original));
  }, 60_000);
  for (const blocks of [true, false]) test(`one number twice in one slot: the hash of the block picks${blocks ? '' : ', also on a node that gives no whole blocks'}`, async () => {
    const original = random(10_000), node = new SolanaMock(), a = node.signer(), b = node.signer(), wrong = new Uint8Array(3881).fill(7), item = f.newItemNumber();
    // Piece 0 is written by the first wallet. The second wallet is earlier in the same block, and a later double comes from the first.
    const land = node.land.bind(node);
    node.land = async (who, record, options = {}) => {
      const r = f.decodeRecord(record);
      if (r?.kind !== 2 || r.order !== 0) return land(who, record, options);
      const block = node.block++;
      await land(b, f.encodeRecord(2, item, 0, wrong).bytes, { block });
      const good = await land(who, record, { block });
      await land(who, f.encodeRecord(2, item, 0, wrong).bytes, { block });
      return good;
    };
    const saved = await saveOn(node, original, { piece: 3881, writers: [a, b], item }), usual = node.answer.bind(node);
    if (!blocks) node.answer = (method, p) => { if (method === 'getBlock') throw { code: -32009, message: 'Slot was skipped, or missing in long-term storage' }; return usual(method, p); };
    const r = await both(node, saved.id);
    expect(r.library).toBeNull();
    expect(sha(r.data!)).toBe(sha(original));
  });
  test('an index part that landed twice', async () => {
    const node = new SolanaMock(), original = random(10_000), land = node.land.bind(node);
    node.land = async (who, record, options = {}) => {
      if (f.decodeRecord(record)?.kind !== 3) return land(who, record, options);
      const block = node.block++, good = await land(who, record, { block });
      await land(who, f.concat(record.subarray(0, 25), new Uint8Array(record.length - 25)), { block });
      return good;
    };
    const saved = await saveOn(node, original, { piece: 3881 }), r = await both(node, saved.id);
    expect(r.library).toBeNull();
    expect(sha(r.data!)).toBe(sha(original));
  });
});
test('the library refuses an item of another network and one above its limit, and leaves nothing behind', async () => {
  const node = new EvmMock(), saved = await saveOn(node, random(2_000), { piece: 1_000 }), to = fresh(), library = (id: string, options = {}) => f.rebuild(node.connector(), id, to, options).catch((e) => e);
  expect(await library(saved.id.replace('evm-local', 'bnb-testnet'))).toBeInstanceOf(f.NotFound);
  const large = await library(saved.id, { maxSize: 1_999 });
  expect(large).toBeInstanceOf(f.NotFound); expect(large.message).toMatch(/the limit here is 1999/);
  expect(await readFile(to).catch(() => null)).toBeNull();
  const piece = node.entries.find((e) => f.decodeRecord(e.record)?.kind === 2)!, right = piece.record;
  piece.record = right.map((x, i) => (i === 30 ? x ^ 1 : x));
  expect((await library(saved.id)).message).toMatch(/Block 0 is wrong/);
  expect(await readFile(to).catch(() => null)).toBeNull();
  piece.record = right;
  expect((await library(saved.id, { maxSize: 2_000 })).opening.size).toBe(2_000);
});

test('an index that names the wrong block', async () => {
  for (const [, make, piece] of chains) {
    const node = make(), saved = await saveOn(node, random(piece * 2), {
      piece, change: (r) => {
        if (r.kind !== 3 && r.kind !== 4) return r;
        const head = r.bytes.subarray(0, 25), body = r.bytes.slice(25);
        if (r.kind === 3) { body[body.length - (piece === 3881 ? 12 : 8)]! ^= 1; index = sha(body); return { ...r, bytes: f.concat(head, body) }; }
        const c = JSON.parse(f.fromUtf8(body));
        c.index.hash = index;
        return { ...r, bytes: f.concat(head, f.encodeJson(c)) };
      },
    }), r = await both(node, saved.id);
    // Which block a transaction is in is only known from a node, never from a record. So this is not "not valid".
    expect(r.data).toBeNull();
    expect(r.answer).toBe('not found');
  }
});
test('an opening or closing with an order number, a key that looks like a number', async () => {
  for (const [, make, piece] of chains) for (const kind of [1, 4]) {
    const node = make(), saved = await saveOn(node, random(100), { piece, change: (r) => (r.kind === kind ? { ...r, bytes: r.bytes.map((x, i) => (i === 21 ? 1 : x)) } : r) }), r = await both(node, saved.id);
    expect(r.why).toMatch(/does not hold/);
    expect(r.library).toMatch(/does not hold/);
    const node2 = make(), two = await saveOn(node2, random(100), { piece, change: (r) => (r.kind === kind ? { ...r, bytes: f.concat(r.bytes.subarray(0, 25), f.toUtf8('{"1":2,' + f.fromUtf8(r.bytes.subarray(26)))) } : r) }), q = await both(node2, two.id);
    expect(q.why).toMatch(/looks like a number/);
    expect(q.library).toMatch(/looks like a number/);
  }
});
let index = '';

test('a node that changes a transaction is found out', async () => {
  for (const [, make, piece] of chains) {
    const node = make(), saved = await saveOn(node, random(5000), { piece }), { tx } = f.parseId(saved.id), address = node.start(), answer = node.answer.bind(node);
    node.answer = (method, p) => {
      const text = JSON.stringify(answer(method, p) ?? null);
      if (p[0] !== tx) return JSON.parse(text);
      const v = JSON.parse(text);
      if (v.input) v.input = v.input.slice(0, -2) + '20';
      else { const raw = Buffer.from(v.transaction[0], 'base64'); raw[raw.length - 70]! ^= 1; v.transaction[0] = raw.toString('base64'); }
      return v;
    };
    const r = await runReader(saved.id, address, fresh());
    node.stop();
    expect(r.code).toBe(3);
    expect(r.stderr).toMatch(/NOT FOUND.*was changed/);
  }
});
test('the reader never writes over something that is there', async () => {
  const node = new EvmMock(), saved = await saveOn(node, random(100), { piece: 125_000 }), address = node.start(), out = fresh();
  await Bun.write(out, 'mine');
  const r = await runReader(saved.id, address, out);
  node.stop();
  expect(r.code).toBe(1);
  expect(await Bun.file(out).text()).toBe('mine');
});
test('a name cannot steer the terminal', async () => {
  const node = new EvmMock(), saved = await saveOn(node, random(100), { piece: 125_000, opening: { name: 'a\u001b[2Jb\u202Ec' } }), address = node.start(), r = await runReader(saved.id, address, fresh());
  node.stop();
  expect(r.stdout).toContain('a [2Jb c');
});

test.skipIf(!Bun.which('node'))('the reader also runs on Node, and says what to do when Node is too old for zstd', async () => {
  for (const [, make, piece] of chains) {
    const node = make(), plain = random(300_000), packed = f.toUtf8('row,column,color\n'.repeat(90_000)), one = await saveOn(node, plain, { piece }), two = await saveOn(node, packed, { piece }), address = node.start(), a = fresh(), b = fresh();
    const first = await runReader(one.id, address, a, { runtime: 'node' }), second = await runReader(two.id, address, b, { runtime: 'node' });
    node.stop();
    expect(first.code).toBe(0);
    expect(sha(new Uint8Array(await readFile(a)))).toBe(sha(plain));
    // It hands over the packed data and says that it could not get the original.
    expect(second.code).toBe(second.stdout.includes('zstd -d') ? 3 : 0);
    if (second.stdout.includes('zstd -d')) { await f.unpackTo(b, b + '.open', packed.length, two.opening.hash); expect(sha(new Uint8Array(await readFile(b + '.open')))).toBe(sha(packed)); }
    else expect(sha(new Uint8Array(await readFile(b)))).toBe(sha(packed));
  }
}, 20_000);
