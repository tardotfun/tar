import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as f from '../src/format';

setDefaultTimeout(120_000);

let dir = '';
beforeAll(async () => { dir = await mkdtemp(join(tmpdir(), 'format-folder-')); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });
const all = async (t: f.FolderTar) => { const out: Uint8Array[] = []; for await (const p of t.bytes()) out.push(p); return f.concat(...out); };
const text = (s: string) => f.bytesSource(f.toUtf8(s));
const { badFolder } = (await import('../src/format/reader/tar-read.mjs' as string)) as { badFolder(path: string): Promise<string | null> };
let tars = 0;
/** The library and the stand-alone reader must agree about every folder. */
const check = async (b: Uint8Array) => {
  const at = join(dir, `tar-${tars++}`);
  await writeFile(at, b);
  const alone = await badFolder(at), mine = await f.checkFolder(f.bytesSource(b)).then((r) => ({ r, e: null }), (e: Error) => ({ r: null, e }));
  if ((alone === null) !== (mine.e === null)) throw new Error(`The readers disagree about a folder. Library: ${mine.e?.message}. Reader: ${alone}`);
  if (mine.e) throw mine.e;
  return mine.r;
};
const long = `${'deep/'.repeat(60)}end.txt`, half = `${'a'.repeat(90)}/${'b'.repeat(90)}`;

/** A header by hand, so it can be wrong. */
function raw(name: string, { type = '0', size = 0, link = '', owner = '', body = new Uint8Array(0) as Uint8Array } = {}) {
  const h = Buffer.alloc(512);
  h.write(name, 0); h.write('0000644', 100); h.write('0000000', 108); h.write('0000000', 116); h.write((size || body.length).toString(8).padStart(11, '0'), 124); h.write('00000000000', 136); h.write('        ', 148);
  h.write(type, 156); h.write(link, 157); h.write('ustar', 257); h.write('00', 263); h.write(owner, 265);
  h.write(h.reduce((a, b) => a + b, 0).toString(8).padStart(6, '0') + '\0 ', 148);
  return f.concat(h, body, new Uint8Array((512 - (body.length % 512)) % 512));
}
const pax = (body: string) => raw('pax', { type: 'x', body: f.toUtf8(body) });
const tar = (...parts: Uint8Array[]) => f.concat(...parts, new Uint8Array(1024));

describe('folders', () => {
  const entries = [{ path: 'b/two.txt', data: text('two') }, { path: 'a.txt', data: text('one') }, { path: long, data: text('deep') }, { path: half, data: text('half') }, { path: 'ünï/日本.txt', data: text('names') }, { path: 'empty', data: text('') }];
  test('the same folder gives the same bytes, and the check accepts it', async () => {
    const one = await all(f.makeFolder(entries)), two = await all(f.makeFolder(entries.toReversed()));
    expect(f.sameBytes(one, two)).toBe(true);
    expect(one.length).toBe(f.makeFolder(entries).size);
    expect(await check(one)).toEqual({ entries: 6 });
    const seen: Record<string, string> = {};
    for await (const p of f.readFolder(f.bytesSource(one))) seen[p.path] = f.fromUtf8(one.subarray(p.at, p.at + p.size));
    expect(seen).toEqual({ 'a.txt': 'one', 'b/two.txt': 'two', [long]: 'deep', [half]: 'half', 'ünï/日本.txt': 'names', empty: '' });
  });
  test('an ordinary tar program opens it', async () => {
    const at = join(dir, 'x.tar'), to = join(dir, 'x');
    await writeFile(at, await all(f.makeFolder(entries)));
    await mkdir(to);
    await Bun.$`tar -xf ${at} -C ${to}`.quiet();
    for (const [p, words] of [['a.txt', 'one'], [long, 'deep'], [half, 'half'], ['ünï/日本.txt', 'names']] as const) expect(await readFile(join(to, p), 'utf8')).toBe(words);
  });
  test('paths that do not fit where short ones go', async () => {
    const paths = [`${'é'.repeat(80)}/${'é'.repeat(70)}`, `a/${'n'.repeat(150)}`, 'n'.repeat(100), 'n'.repeat(101), `${'p'.repeat(155)}/${'n'.repeat(100)}`, `${'p'.repeat(156)}/n`, `${'p'.repeat(155)}/${'n'.repeat(101)}`, `${'x/'.repeat(50)}${'n'.repeat(99)}`, 'é'.repeat(50), 'é'.repeat(51)];
    const one = await all(f.makeFolder(paths.map((path, n) => ({ path, data: text(`data ${n}`) }))));
    expect(await check(one)).toEqual({ entries: paths.length });
    const seen: Record<string, string> = {};
    for await (const p of f.readFolder(f.bytesSource(one))) seen[p.path] = f.fromUtf8(one.subarray(p.at, p.at + p.size));
    expect(seen).toEqual(Object.fromEntries(paths.map((path, n) => [path, `data ${n}`])));
  });
  test('sizes from 8 GiB', async () => {
    // One byte less still fits into the header itself.
    for (const size of [2 ** 33 - 1, 2 ** 33]) {
      const t = f.makeFolder([{ path: 'a', data: { size, read: async (_: number, n: number) => new Uint8Array(n) } }]);
      let front = new Uint8Array(0) as Uint8Array;
      for await (const p of t.bytes()) { front = p; break; }
      expect(front[156] === 'x'.charCodeAt(0)).toBe(size === 2 ** 33);
      const whole: f.Source = { size: t.size, read: async (at, n) => { const out = new Uint8Array(n); if (at < front.length) out.set(front.subarray(at, at + n)); return out; } };
      for await (const p of f.readFolder(whole)) { expect(p).toMatchObject({ path: 'a', size }); break; }
    }
  });
  test('sizes above 8 GiB', async () => {
    const huge: f.Source = { size: 9 * 2 ** 30, read: async (_, n) => new Uint8Array(n) }, parts: Uint8Array[] = [], t = f.makeFolder([{ path: 'model.bin', data: huge }]);
    for await (const p of t.bytes()) { parts.push(p); break; }
    const front = parts[0]!, whole: f.Source = { size: t.size, read: async (at, n) => { const out = new Uint8Array(n); if (at < front.length) out.set(front.subarray(at, at + n)); return out; } };
    const seen: f.FolderPart[] = [];
    // Only the headers are read, so 9 GB takes no time. The check for an empty end is the slow part and is not needed here.
    for await (const p of f.readFolder(whole)) { seen.push(p); break; }
    expect(seen[0]).toMatchObject({ path: 'model.bin', size: 9 * 2 ** 30 });
  });
  test('nothing about the computer goes in', async () => {
    const h = (await all(f.makeFolder([{ path: 'a', data: text('x') }]))).subarray(0, 512);
    expect(f.fromUtf8(h.subarray(108, 124))).toBe('0000000\0'.repeat(2));
    expect(f.fromUtf8(h.subarray(136, 147))).toBe('0'.repeat(11));
    expect(h.subarray(265, 329).every((b) => b === 0)).toBe(true);
  });
  test('paths that leave the folder are refused', async () => {
    for (const p of ['../x', 'a/../../x', '/etc/x', 'a//b', './a', 'a/.', '..', 'C:/x', 'a\\..\\x', 'a\nb', '']) {
      expect(f.badPath(p)).not.toBeNull();
      expect(() => f.makeFolder([{ path: p, data: text('') }])).toThrow();
      if (p) await expect(check(tar(raw(p)))).rejects.toThrow();
    }
    await expect(check(tar(pax('18 path=../../x.sh\n'), raw('safe')))).rejects.toThrow(/inside the folder|extra header/);
    await expect(check(tar(pax('13 path=../x\n'), raw('safe')))).rejects.toThrow(/inside the folder/);
  });
  test('at most 64 levels, and names of at most 765 bytes', async () => {
    const deep = (n: number) => Array(n).fill('a').join('/'), name = 'あ'.repeat(255);
    for (const good of [deep(64), name, `a/${name}/b`, '😀'.repeat(191)]) { expect(f.badPath(good)).toBeNull(); expect(await check(await all(f.makeFolder([{ path: good, data: text('x') }])))).toEqual({ entries: 1 }); }
    for (const bad of [deep(65), name + 'a', `a/${name}a/b`, 'x'.repeat(766)]) { expect(f.badPath(bad)).not.toBeNull(); expect(() => f.makeFolder([{ path: bad, data: text('x') }])).toThrow(/64 levels|longer than/); }
  });
  test('the work grows evenly with the size, also for archives that were made to be slow', async () => {
    const long = (path: string) => { const rest = ` path=${path}\n`, n = f.toUtf8(rest).length; let whole = n + 1; while (String(whole).length + n !== whole) whole = String(whole).length + n; return [pax(whole + rest), raw('long')]; };
    const shapes: Record<string, (i: number) => string> = { 'many levels': (i) => i + '/a'.repeat(2000), '64 levels, all new': (i) => i + ('/' + 'n'.repeat(62)).repeat(63), 'accents on one letter': (i) => 'a' + '\u0301\u0316'.repeat(1000) + i, 'accents on five letters': (i) => ('a' + '\u0301\u0316'.repeat(191) + '/').repeat(5) + i };
    for (const [name, path] of Object.entries(shapes)) {
      const bytes = tar(...Array.from({ length: 450 }, (_, i) => long(path(i))).flat()), start = performance.now();
      await check(bytes).catch(() => {});
      // It was 4 to 14 seconds without the limits, and is far below one with them.
      expect(performance.now() - start, name).toBeLessThan(3000);
    }
  });
  test('links, devices, owners, doubles, foreign headers and lies are refused', async () => {
    for (const type of ['1', '2', '3', '4', '6', '7', 'g', 'L', 'K', 'S']) await expect(check(tar(raw('a', { type, link: '/etc' })))).rejects.toThrow(/other than/);
    await expect(check(tar(raw('a', { owner: 'someone' })))).rejects.toThrow(/owner/);
    await expect(check(tar(raw('a'), raw('a')))).rejects.toThrow(/same/);
    await expect(check(tar(raw('Read'), raw('READ')))).rejects.toThrow(/same/);
    await expect(check(tar(raw('a'), raw('a/b')))).rejects.toThrow(/not a folder/);
    await expect(check(tar(raw('a/b'), raw('a')))).rejects.toThrow(/same/);
    await expect(check(tar(raw('a', { size: 1_000_000 })))).rejects.toThrow(/size/);
    await expect(check(tar(pax('16 linkpath=/etc\n'), raw('a')))).rejects.toThrow(/extra header/);
    await expect(check(tar(pax('11 size=-1\n'), raw('a')))).rejects.toThrow(/extra header/);
    await expect(check(tar(pax('99999 path=a\n'), raw('a')))).rejects.toThrow(/extra header/);
    await expect(check(raw('a'))).rejects.toThrow(/no end/);
    await expect(check(f.concat(tar(raw('a')), raw('b')))).rejects.toThrow(/after the end/);
    await expect(check(tar())).rejects.toThrow(/empty/);
    const broken = tar(raw('a'));
    broken[0]! ^= 1;
    await expect(check(broken)).rejects.toThrow(/damaged/);
  });
  test('a tar made by a system tool with a link in it is refused', async () => {
    const from = join(dir, 'made');
    await mkdir(from);
    await symlink('/etc', join(from, 'out'));
    await Bun.$`tar --format ustar -cf ${join(dir, 'made.tar')} -C ${from} out`.quiet();
    expect((await stat(join(dir, 'made.tar'))).size).toBeGreaterThan(0);
    await expect(check(new Uint8Array(await readFile(join(dir, 'made.tar'))))).rejects.toThrow();
  });
  test('no path twice, and a folder that only a longer path names is no second one', async () => {
    const d = (name: string) => raw(name, { type: '5' });
    for (const good of [[d('a/'), raw('a/b')], [raw('a/b'), d('a/')], [d('a/'), d('a/b/'), raw('a/b/c')], [raw('a/b/c'), d('a/')], [d('a/')]]) expect(await check(tar(...good))).toEqual({ entries: good.length });
    for (const bad of [[d('a/'), d('a/')], [raw('a/b'), d('a/'), d('a/')], [d('a/'), raw('a')], [raw('a'), d('a/')], [d('A/'), raw('a/b'), d('a/')], [raw('stra\u00dfe'), raw('STRASSE')], [raw('stra\u00dfe'), raw('stra\u1e9ee')], [raw('\u03c3'), raw('\u03c2')], [raw('e\u0301'), raw('\u00e9')], [raw('\u212a'), raw('k')], [raw('\u017f'), raw('s')]]) await expect(check(tar(...bad))).rejects.toThrow(/same|not a folder/);
  });
  test('a pax value wins over the header, and its form is exact', async () => {
    const two = f.toUtf8('ab');
    expect(await check(tar(pax('10 path=b\n'), raw('../a')))).toEqual({ entries: 1 });
    await expect(check(tar(pax('10 path=b\n'), raw('a'), raw('b')))).rejects.toThrow(/same/);
    expect(await check(tar(pax('9 size=2\n'), f.concat(raw('a'), two, new Uint8Array(510))))).toEqual({ entries: 1 });
    await expect(check(tar(pax('9 size=0\n'), raw('a')))).rejects.toThrow(/extra header/);
    for (const bad of ['010 path=b\n', ' 10 path=b\n', '+10 path=b\n', '10 path=b\n10 path=b\n', '8 path=\n', '12 mtime=1\n', '10 path=b\n\0', '1e1 path=b\n']) await expect(check(tar(pax(bad), raw('a')))).rejects.toThrow(/extra header/);
    await expect(check(tar(pax('10 path=b\n')))).rejects.toThrow(/extra header/);
    await expect(check(tar(pax('10 path=b\n'), pax('10 path=c\n'), raw('a')))).rejects.toThrow(/extra header/);
  });
  test('the end', async () => {
    const one = raw('a');
    expect(await check(f.concat(one, new Uint8Array(512)))).toEqual({ entries: 1 });
    await expect(check(one)).rejects.toThrow(/no end/);
    await expect(check(tar())).rejects.toThrow(/empty/);
    await expect(check(f.concat(tar(one), one))).rejects.toThrow(/after the end/);
    await expect(check(f.concat(tar(one), new Uint8Array(1)))).rejects.toThrow(/whole tar/);
  });
});
