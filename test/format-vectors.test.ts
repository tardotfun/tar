// The published examples in src/format/reader/vectors.txt. They are made here from fixed keys, so they can never drift from the code.
// WRITE_VECTORS=1 writes the text again. The text belongs to version 1 and must never change.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { createCipheriv, createDecipheriv, createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ed25519 } from '@noble/curves/ed25519.js';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak256, parseTransaction, recoverTransactionAddress } from 'viem';
import { openCarrier, readEntry } from '../src/chains/bitcoin/entry';
import { addressOf, decodeTx, idOf, type BitcoinNetwork } from '../src/chains/bitcoin/tx';
import { inspect, signedByPayer } from '../src/chains/solana/codec';
import type { NetworkId, RecordBytes } from '../src/connector';
import * as f from '../src/format';
import { begin, big, BitcoinLedger, EvmLedger, finish, indexOf, itemNumber, key, Ledger, ORDER, little, openingFor, sha, SolanaLedger, u32, type BeginOptions, type FinishOptions, type Half } from './format-made';
import { base58, EvmMock, MockNode, runReader, SolanaMock } from './format-mock';

setDefaultTimeout(120_000);
const FILE = new URL('../src/format/reader/vectors.txt', import.meta.url).pathname;
const counting = (n: number) => new Uint8Array(n).map((_, i) => i % 251), data = counting(1500), item = f.fromHex('000102030405060708090a0b0c0d0e0f'), PIECE = 700;
const PACKED = f.fromHex('28b52ffd04685501001402636f6c756d6e732c20636f6c6f727320616e6420766563746f7220646174612e20010081432af504'.replace('28b52ffd04', '28b52ffd00')), WORDS = f.toUtf8('columns, colors and vector data. '.repeat(20));

interface Case { id: string; answer: 'VALID' | 'NOT VALID' | 'NOT FOUND'; why: string; without?: string; final?: number; key?: string; sha256?: string; opens?: 'yes' | 'no'; payer?: 'PROVEN' | 'NOT PROVEN' | 'NOT FOUND'; link?: 'proven' | 'not proven'; folder?: 'good' | 'broken' }

// ---------------------------------------------------------------- tar archives, written by hand
interface Head { size?: number; type?: string; prefix?: string; body?: Uint8Array; fill?: number; set?: [number, string][]; sum?: string }
const SECTOR = 512;
function entry(name: string, { body = new Uint8Array(0), size = body.length, type = '0', prefix = '', fill = 0, set = [], sum }: Head = {}): Uint8Array {
  const h = Buffer.alloc(SECTOR), put = (at: number, text: string) => h.write(text, at, 'utf8'), octal = (n: number, width: number) => n.toString(8).padStart(width - 1, '0');
  put(0, name); put(100, '0000644'); put(108, '0000000'); put(116, '0000000'); put(124, octal(size, 12)); put(136, octal(0, 12)); put(148, '        '); put(156, type); put(257, 'ustar'); put(263, '00'); put(345, prefix);
  for (const [at, text] of set) put(at, text);
  put(148, sum ?? octal(h.reduce((a, b) => a + b, 0), 7) + '\0 ');
  return f.concat(h, body, new Uint8Array((SECTOR - (body.length % SECTOR)) % SECTOR).fill(fill));
}
const pax = (...lines: [string, string][]) => entry('x', { type: 'x', body: f.toUtf8(lines.map(([k, v]) => { const rest = ` ${k}=${v}\n`, n = Buffer.byteLength(rest); let all = n + 1; while (String(all).length + n !== all) all = String(all).length + n; return all + rest; }).join('')) });
const text = (t: string) => ({ body: f.toUtf8(t) }), END = new Uint8Array(1024), tar = (...parts: Uint8Array[]) => f.concat(...parts, END);
/** Puts a byte that is never in UTF-8 into a header, with the right sum. */
const spoil = (e: Uint8Array, at: number) => { const h = Buffer.from(e); h[at] = 0xff; h.write(h.subarray(0, SECTOR).reduce((a, b, i) => a + (i >= 148 && i < 156 ? 32 : b), 0).toString(8).padStart(6, '0') + '\0 ', 148); return new Uint8Array(h); };
const LONGEST = `${'n'.repeat(765)}/`.repeat(5) + 'n'.repeat(266);
const FOLDERS: [string, boolean | null, Uint8Array][] = [
  ['data and folders', true, tar(entry('a/', { type: '5' }), entry('a/b.txt', text('hello')), entry('c.txt', text('')))],
  ['a folder after what is in it', true, tar(entry('a/b', text('hello')), entry('a/', { type: '5' }))],
  ['a path in two parts, prefix and name', true, tar(entry('b.txt', { prefix: 'some/folder', ...text('hello') }))],
  ['a name of 100 bytes without a zero byte after it', true, tar(entry('n'.repeat(100), text('hello')))],
  ['the path in an extra header wins', true, tar(pax(['path', 'é/ü.txt']), entry('../x', text('hello')))],
  ['the size in an extra header wins', true, tar(pax(['size', '5']), entry('a', { size: 0, body: f.toUtf8('hello') }))],
  ['an extra header of 0 bytes', true, tar(entry('x', { type: 'x' }), entry('a', text('hello')))],
  ['spaces around a number, a time, and bytes other than zero after the data', true, tar(entry('a', { ...text('hello'), fill: 7, set: [[124, ' 5         \0'], [136, '14723467012']] }))],
  ['one sector of zero bytes at the end', true, f.concat(entry('a', text('hello')), new Uint8Array(SECTOR))],
  ['names that only look alike', true, tar(entry('a', text('1')), entry('а', text('2')))],
  ['a name with letters above 127, the bytes of the header added as 0 to 255', true, tar(entry('é', text('hello')))],
  ['data with 64 levels', true, tar(pax(['path', 'a/'.repeat(63) + 'b']), entry('x', text('hello')))],
  ['a folder with 64 levels. The slash at its end does not begin another one', true, tar(pax(['path', 'a/'.repeat(64)]), entry('x', { type: '5' }))],
  ['names that are not UTF-8 in an extra header itself and in the header whose path it gives', true, tar(spoil(pax(['path', 'a']), 0), spoil(entry('x', text('hello')), 0))],
  ['a folder whose path has 4096 bytes without the slash at its end', true, tar(pax(['path', `${LONGEST}/`]), entry('x', { type: '5' }))],
  ['a name of 765 bytes, 255 letters', true, tar(pax(['path', 'あ'.repeat(255)]), entry('x', text('hello')))],
  ['no entry', false, END],
  ['no zero bytes at the end', false, entry('a', text('hello'))],
  ['something after the end', false, f.concat(tar(entry('a', text('hello'))), new Uint8Array(511), new Uint8Array([1]))],
  ['not a multiple of 512 bytes', false, f.concat(tar(entry('a', text('hello'))), new Uint8Array([0]))],
  ['a path out of the folder', false, tar(entry('a/../../b', text('hello')))],
  ['a path that begins with a slash', false, tar(entry('/a', text('hello')))],
  ['two slashes in a row', false, tar(entry('a//b', text('hello')))],
  ['a part that is only a point', false, tar(entry('a/./b', text('hello')))],
  ['data with 65 levels', false, tar(pax(['path', 'a/'.repeat(64) + 'b']), entry('x', text('hello')))],
  ['a name of 766 bytes', false, tar(pax(['path', 'あ'.repeat(255) + 'a']), entry('x', text('hello')))],
  ['data whose path has 4097 bytes', false, tar(pax(['path', `${LONGEST}n`]), entry('x', text('hello')))],
  ['a backslash', false, tar(entry('a\\b', text('hello')))],
  ['a drive letter', false, tar(entry('C:a', text('hello')))],
  ['a line feed in a name', false, tar(entry('a\nb', text('hello')))],
  ['a name that is not UTF-8', false, tar(spoil(entry('a?', text('hello')), 1))],
  ['the same path twice', false, tar(entry('a', text('1')), entry('a', text('2')))],
  ['the same folder twice', false, tar(entry('a/', { type: '5' }), entry('a/', { type: '5' }))],
  ['two paths that differ only in upper and lower case', false, tar(entry('Read', text('1')), entry('READ', text('2')))],
  ['two paths that differ only in how an accent is written', false, tar(entry('\u00e9', text('1')), entry('e\u0301', text('2')))],
  ['a letter whose upper case is two letters', false, tar(entry('stra\u00dfe', text('1')), entry('STRASSE', text('2')))],
  ['a letter whose lower case is two letters', false, tar(entry('\u0130', text('1')), entry('i\u0307', text('2')))],
  ['two paths that are the same only by the tables of Unicode 16.0 or newer', null, tar(entry('\u019b', text('1')), entry('\ua7dc', text('2')))],
  ['a path as data and as a folder', false, tar(entry('a', text('1')), entry('a/', { type: '5' }))],
  ['a path through data', false, tar(entry('a', text('1')), entry('a/b', text('2')))],
  ['a path through data that comes later', false, tar(entry('a/b', text('1')), entry('a', text('2')))],
  ['a link', false, tar(entry('a', { type: '2', set: [[157, '/etc']] }))],
  ['a type that is a zero byte', false, tar(entry('a', { type: '\0', ...text('hello') }))],
  ['an owner with a number', false, tar(entry('a', { ...text('hello'), set: [[108, '0000001']] }))],
  ['an owner with a name', false, tar(entry('a', { ...text('hello'), set: [[265, 'someone']] }))],
  ['a wrong checksum', false, tar(entry('a', { ...text('hello'), sum: '000001\0 ' }))],
  ['another kind of tar', false, tar(entry('a', { ...text('hello'), set: [[257, 'ustar  \0']] }))],
  ['a folder without a slash at the end of its path', false, tar(entry('ab', { type: '5' }))],
  ['data with a slash at the end of its path', false, tar(entry('a/', text('hello')))],
  ['a folder with a size', false, tar(entry('a/', { type: '5', ...text('hello') }))],
  ['a size that is larger than the archive', false, tar(entry('a', { size: 9000 }))],
  ['another key in an extra header', false, tar(pax(['mtime', '1']), entry('a', text('hello')))],
  ['a key twice in an extra header', false, tar(pax(['path', 'a'], ['path', 'b']), entry('a', text('hello')))],
  ['a size in an extra header with a zero in front', false, tar(pax(['size', '05']), entry('a', text('hello')))],
  ['the bytes of the header added as -128 to 127', false, tar((() => { const h = entry('é', text('hello')), sum = h.subarray(0, 512).reduce((a, b, i) => a + (i >= 148 && i < 156 ? 32 : b > 127 ? b - 256 : b), 0); return entry('é', { ...text('hello'), sum: sum.toString(8).padStart(6, '0') + '\0 ' }); })())],
  ['a size with a sign', false, tar(entry('a', { ...text('hello'), set: [[124, '+0000000005']] }))],
  ['a size in base 256', false, tar((() => { const h = Buffer.from(entry('a', text('hello'))); h.fill(0, 124, 136); h[124] = 128; h[135] = 5; const sum = h.subarray(0, 512).reduce((a, b, i) => a + (i >= 148 && i < 156 ? 32 : b), 0); h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148); return new Uint8Array(h); })())],
  ['a size that is empty', false, tar(entry('a', { size: 0, set: [[124, '\0'.repeat(12)]] }))],
  ['a size in an extra header, and none that can be read in the header itself', false, tar(pax(['size', '5']), entry('a', { ...text('hello'), set: [[124, 'five'.padEnd(12, '\0')]] }))],
  ['a size twice in an extra header', false, tar(pax(['size', '5'], ['size', '5']), entry('a', text('hello')))],
  ['a size with a sign in an extra header', false, tar(pax(['size', '+5']), entry('a', text('hello')))],
  ['a size of 0 in an extra header', false, tar(pax(['size', '0']), entry('a', text('')))],
  ['a line in an extra header whose length has a zero in front', false, tar(entry('x', { type: 'x', body: f.toUtf8('011 path=b\n') }), entry('a', text('hello')))],
  ['a line in an extra header that is one byte longer than it says', false, tar(entry('x', { type: 'x', body: f.toUtf8('9 path=bc\n') }), entry('a', text('hello')))],
  ['two extra headers in a row', false, tar(pax(['path', 'a']), pax(['size', '5']), entry('b', text('hello')))],
  ['an extra header with nothing after it', false, tar(entry('a', text('hello')), pax(['path', 'b']))],
  ['an extra header that names an owner', false, tar(entry('x', { type: 'x', set: [[108, '0000001']], body: f.toUtf8('10 path=b\n') }), entry('a', text('hello')))],
  ['an extra header of another kind of tar', false, tar(entry('x', { type: 'x', set: [[257, 'ustar  \0']], body: f.toUtf8('10 path=b\n') }), entry('a', text('hello')))],
  ['a folder with a prefix and no name', false, tar(entry('', { type: '5', prefix: 'a' }))],
  ['no name, and the path in an extra header', true, tar(pax(['path', 'a']), entry('', text('hello')))],
  ['a prefix that ends with a slash', false, tar(entry('b', { prefix: 'a/', ...text('hello') }))],
  ['a field that is ignored, here the target of a link, and it is not UTF-8', true, tar(spoil(entry('a', text('hello')), 157))],
  ['two paths that are the same only when the lower case comes first', false, tar(entry('\u1e9e', text('1')), entry('ss', text('2')))],
  ['two paths that are the same only after the upper case, the i without a point and the i', false, tar(entry('\u0131', text('1')), entry('i', text('2')))],
  ['two paths that are the same only after the second NFC', false, tar(entry('\u0390', text('1')), entry('\u03aa\u0301', text('2')))],
  ['a header with USTAR in capital letters', false, tar(entry('a', { ...text('hello'), set: [[257, 'USTAR']] }))],
  ['a header with the version 01', false, tar(entry('a', { ...text('hello'), set: [[263, '01']] }))],
  ['a group with a number', false, tar(entry('a', { ...text('hello'), set: [[116, '0000001']] }))],
  ['a group with a name', false, tar(entry('a', { ...text('hello'), set: [[297, 'someone']] }))],
  ['an extra header that is larger than the archive', false, tar(entry('x', { type: 'x', size: 9000, body: f.toUtf8('10 path=b\n') }), entry('a', text('hello')))],
  ['a line in an extra header that has the right length and no line feed at its end', false, tar(entry('x', { type: 'x', body: f.toUtf8('9 path=bc') }), entry('a', text('hello')))],
];

// ---------------------------------------------------------------- zstd frames, written by hand
/** One frame of zero bytes. */
const zeros = (n: number, mark: number, head: Uint8Array) => { const parts: Uint8Array[] = [f.fromHex('28b52ffd'), new Uint8Array([mark]), head]; for (let left = n; left > 0; left -= 131072) { const m = Math.min(left, 131072), b = u32((left <= 131072 ? 1 : 0) | 2 | (m << 3)); parts.push(b.subarray(0, 3), new Uint8Array([0])); } return f.concat(...parts); };
const SKIP = f.fromHex('502a4d1803000000aabbcc'), flags = (n: number) => { const b = PACKED.slice(); b[4]! |= n; return b; }, inside = (back: number, to: number) => { const b = PACKED.slice(); b[b.length - back] = to; return b; };
/** One frame with one block. `head` is the descriptor and everything up to the first block. */
const single = (head: string, type: number, size: number, body: Uint8Array) => f.concat(f.fromHex('28b52ffd' + head), u32(1 | (type << 1) | (size << 3)).subarray(0, 3), body);
/** A packed block of Z bytes that holds nothing but Z - 3 or Z - 4 zeros as they are. */
const literal = (head: string, z: number) => { const wide = z > 4000, n = z - (wide ? 4 : 3); return single(head, 2, z, f.concat(u32((n << 4) | (wide ? 12 : 4)).subarray(0, wide ? 3 : 2), new Uint8Array(n), new Uint8Array(1))); };
const zero = (n: number) => [n, sha(new Uint8Array(n))] as const;
const ABCD = f.toUtf8('abcdddd'), none = sha(new Uint8Array(1000)), wide = new Uint8Array([13 << 3]), words = [WORDS.length, sha(WORDS)] as const;
type Frame = 'right' | 'NOT VALID' | 'NOT FOUND' | 'either';
const FRAMES: [Frame, string, number, string, Uint8Array][] = [
  ['right', 'one frame without a content size', ...words, PACKED],
  ['right', 'a content size that is "orig"', 1000, none, zeros(1000, 0x80, f.concat(wide, u32(1000)))],
  ['right', 'a window of exactly 8 MiB', 1000, none, zeros(1000, 0, wide)],
  ['right', 'a single segment of exactly 8 MiB', 2 ** 23, sha(new Uint8Array(2 ** 23)), zeros(2 ** 23, 0xa0, u32(2 ** 23))],
  ['right', 'an empty block at the end', 1000, none, f.concat(f.fromHex('28b52ffd0068'), f.fromHex('421f0000'), f.fromHex('010000'))],
  ['right', 'a block as long as the window of 1024 bytes', 1024, sha(new Uint8Array(1024)), zeros(1024, 0, new Uint8Array(1))],
  ['NOT VALID', 'a checksum, and it is right', ...words, f.concat(flags(4), f.fromHex('4b4b6496'))],
  ['NOT VALID', 'a checksum, and it is wrong', ...words, f.concat(flags(4), f.fromHex('4b4b6497'))],
  ['NOT VALID', 'the reserved bit of the descriptor (8)', 1000, none, zeros(1000, 8, wide)],
  ['NOT VALID', 'the unused bit of the descriptor (16)', 1000, none, zeros(1000, 16, wide)],
  ['NOT VALID', 'a field for a dictionary that holds 0', 1000, none, zeros(1000, 1, f.concat(wide, new Uint8Array(1)))],
  ['NOT VALID', 'a window above 8 MiB', 1000, none, zeros(1000, 0, new Uint8Array([(13 << 3) | 1]))],
  ['NOT VALID', 'a single segment above 8 MiB', 2 ** 23 + 1, sha(new Uint8Array(2 ** 23 + 1)), zeros(2 ** 23 + 1, 0xa0, u32(2 ** 23 + 1))],
  ['NOT VALID', 'a content size that is not "orig"', 1000, none, zeros(1000, 0xa0, u32(1001))],
  ['NOT VALID', 'a content size of 2^64 - 1, which some programs read as unknown', 1000, none, zeros(1000, 0xc0, f.concat(wide, new Uint8Array(8).fill(255)))],
  ['NOT VALID', 'one byte 200000 times in one block, above 131072', 200_000, sha(new Uint8Array(200_000)), f.concat(f.fromHex('28b52ffd0068'), u32(1 | 2 | (200_000 << 3)).subarray(0, 3), new Uint8Array(1))],
  ['NOT VALID', 'a block of 1025 bytes with a window of 1024', 1025, sha(new Uint8Array(1025)), zeros(1025, 0, new Uint8Array(1))],
  ['NOT VALID', 'a block of type 3', 1000, none, f.concat(f.fromHex('28b52ffd0068'), f.fromHex('471f0000'))],
  ['NOT VALID', 'a second frame', 2 * WORDS.length, sha(f.concat(WORDS, WORDS)), f.concat(PACKED, PACKED)],
  ['NOT VALID', 'a skippable frame in front', ...words, f.concat(SKIP, PACKED)],
  ['NOT VALID', 'a skippable frame at the end', ...words, f.concat(PACKED, SKIP)],
  ['NOT VALID', 'one byte after the frame', ...words, f.concat(PACKED, new Uint8Array(1))],
  ['NOT VALID', 'cut off', ...words, PACKED.subarray(0, -1)],
  ['NOT VALID', 'no last block', 1000, none, f.concat(f.fromHex('28b52ffd0068'), f.fromHex('421f0000'))],
  ['NOT VALID', 'a damaged inside, and one byte after the frame', ...words, f.concat(inside(1, 0), new Uint8Array(1))],
  ['NOT FOUND', 'one letter is another one, so other bytes come out', ...words, inside(20, 0x41)],
  ['NOT FOUND', 'less comes out than "orig" says', WORDS.length + 1, sha(WORDS), PACKED],
  ['NOT FOUND', 'more comes out than "orig" says', WORDS.length - 1, sha(WORDS), PACKED],
  ['NOT FOUND', 'a damaged inside that no program opens', ...words, inside(1, 0)],
  ['either', 'reserved bits in a list of sequences. zstd opens it up to version 1.5.5', ...words, inside(6, 1)],
  ['either', 'a table with one symbol in a list of sequences. zstd opens it up to version 1.6.0', ABCD.length, sha(ABCD), f.fromHex('28b52ffd000020000061626364450000000194f003020080')],
  ['right', 'a content size of 1 byte, in a single segment', ...zero(200), single('20c8', 1, 200, new Uint8Array(1))],
  ['right', 'a content size of 2 bytes. 744 is written there, and 256 is added', ...zero(1000), single('4068e802', 1, 1000, new Uint8Array(1))],
  ['right', 'a content size of 8 bytes', ...zero(1000), single('c068e803000000000000', 1, 1000, new Uint8Array(1))],
  ['NOT VALID', 'a content size of 2 bytes where 1000 is written, which means 1256', ...zero(1000), single('4068e803', 1, 1000, new Uint8Array(1))],
  ['NOT VALID', 'a block of 1025 bytes as they are, with a window of 1024', ...zero(1025), single('0000', 0, 1025, new Uint8Array(1025))],
  ['NOT VALID', 'a packed block of 1025 bytes with a window of 1024, though only 1022 come out', ...zero(1022), literal('0000', 1025)],
  ['NOT VALID', 'a block of 131073 bytes as they are', ...zero(131_073), single('0068', 0, 131_073, new Uint8Array(131_073))],
  ['NOT VALID', 'a packed block of 131073 bytes, though only 131069 come out', ...zero(131_069), literal('0068', 131_073)],
  ['NOT VALID', 'the first byte is 27, where 28 belongs, as in an older form of zstd', ...words, f.concat(new Uint8Array([0x27]), PACKED.subarray(1))],
  ['NOT VALID', 'a block of type 3 that has all the bytes it says', ...zero(1000), single('0068', 3, 1000, new Uint8Array(1000))],
];

// ---------------------------------------------------------------- Ed25519
function signatures(): [string, boolean, Uint8Array, Uint8Array, Uint8Array][] {
  const { Point } = ed25519, L = Point.Fn.ORDER, m = f.toUtf8('message'), a = 12345n, r = 6789n, T = Point.fromHex('26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05');
  const hash = (R: Uint8Array, A: Uint8Array, text = m) => big(createHash('sha512').update(R).update(A).update(text).digest()) % L, A = Point.BASE.multiply(a), R = Point.BASE.multiply(r);
  const make = (x: Uint8Array, y: Uint8Array) => f.concat(y, little((r + hash(y, x) * a) % L)), k = A.toBytes(), q = R.toBytes(), good = make(k, q), P = 2n ** 255n - 19n;
  const mixed = A.add(T).toBytes(), mixedR = R.add(T).toBytes(), other = good.slice();
  other[40]! ^= 1;
  return [
    ['an ordinary signature', true, k, m, good], ['of nothing', true, k, new Uint8Array(0), f.concat(q, little((r + hash(q, k, new Uint8Array(0)) * a) % L))],
    ['another message', false, k, f.toUtf8('Message'), good], ['a changed S', false, k, m, other], ['S plus L', false, k, m, f.concat(q, little(big(good.subarray(32)) + L))],
    ['a key with a part of small order, right only with the 8', true, mixed, m, make(mixed, q)], ['R with a part of small order, right only with the 8', true, k, m, make(k, mixedR)],
    ['a key of small order', false, T.toBytes(), m, f.concat(q, little(r))], ['a key that is the neutral point', false, Point.ZERO.toBytes(), m, f.concat(q, little(r))],
    ['R of small order', false, k, m, f.concat(T.toBytes(), little((hash(T.toBytes(), k) * a) % L))], ['R that is the neutral point', false, k, m, f.concat(Point.ZERO.toBytes(), little((hash(Point.ZERO.toBytes(), k) * a) % L))],
    ['a key whose y is 2^255 - 19 + 3', false, little(P + 3n), m, f.concat(q, little(r))], ['a key with x = 0 and the sign 1', false, little(1n + 2n ** 255n), m, f.concat(q, little(r))], ['a key that is not on the curve', false, little(2n), m, f.concat(q, little(r))],
  ];
}

// ---------------------------------------------------------------- the text
/** Bytes in hex, with {n} for n zero bytes when there are 8 or more. */
function brief(hex: string): string {
  let out = '';
  for (let i = 0, j = 0; i < hex.length; i = j) {
    while (hex.startsWith('00', j)) j += 2;
    if (j - i >= 16) out += `{${(j - i) / 2}}`; else out += hex.slice(i, j === i ? (j += 2) : j);
  }
  return out;
}
const full = (text: string) => text.replace(/\{(\d+)\}/g, (_, n) => '00'.repeat(Number(n)));
async function build(): Promise<string> {
  const out: string[] = [], say = (...lines: string[]) => out.push(...lines), hash = sha(data);
  const S = new SolanaLedger('solana-local'), E = new EvmLedger('evm-local', 31337), B = new BitcoinLedger('bitcoin-local'), T = new EvmLedger('bnb-testnet', 97), F = new BitcoinLedger('bitcoin-testnet4');
  say('TAR format, version 1. Examples',
    '', 'The companion text "The TAR format, version 1" explains the format and, in its section 20, how to read these examples.',
    'Bytes are written as lowercase hex, and {n} stands for n zero bytes. The keys behind these examples are public, so never use them for anything.',
    'Each part begins with a name in square brackets. Each line is a name, a colon, a space and the value. "-" stands for no bytes at all.',
    '', '[data]', 'rule: byte number i has the value i modulo 251', `size: ${data.length}`, `sha256: ${hash}`, `item number: ${f.toHex(item)}`);

  const draft: f.Draft = { size: data.length, hash, orig: data.length, pack: 'none', type: 'application/octet-stream', name: 'Example "1"\n', tags: ['a', 'é'], payer: S.address(4), by: 'someone' };
  const order = f.orderHash(item, draft), memo = f.payMemo(['ab'.repeat(32), order]), paid = S.pay(4, memo, 4000, { shown: true });
  say('', '[who paid]', `order text: ${f.orderText(item, draft)}`, `order hash: ${order}`, `memo: ${memo}`, 'slot: 4000', `transaction: ${paid.tx}`, `raw: ${brief(S.rows[0]!.raw)}`);

  // One small item on each kind of network, with everything in detail.
  const halves: Half[] = [], ids: string[] = [];
  for (const [l, n] of [[S, 1], [E, 2], [B, 3]] as const) {
    const opening: f.Opening = { ...draft, writers: [l.address(n)], piece: PIECE, paid: `solana-local:${paid.tx}:4000` }, blocks = Buffer.from(hash, 'hex'), copy = new f.CopyIndex(l.network, item, opening, blocks);
    let step = 0;
    const half: Half = { item, opening, openingAt: { tx: '', block: 0 }, stored: data, pieces: [], writer: n };
    say('', `[item on ${l.network}]`, `writer: ${l.address(n)}`);
    const send = async (records: AsyncIterable<RecordBytes> | Iterable<RecordBytes>) => {
      for await (const r of records) {
        const name = ['', 'opening', `piece ${r.order}`, 'index', 'closing'][r.kind]!, block = 5000 + 3 * step + (step > 2 ? 100 : 0), from = l.rows.length, at = await l.put(n, r.bytes, block, { shown: true });
        step++;
        copy.add({ kind: r.kind, order: r.order, ...at, fee: 0n });
        if (r.kind === 1) half.openingAt = at; else if (r.kind === 2) half.pieces.push(at); else if (r.kind === 3) half.index = { places: [at], hash: sha(r.bytes.subarray(25)) };
        if (r.kind !== 2) say(`${name} record: ${brief(f.toHex(r.bytes))}`);
        if (r.kind === 1 || r.kind === 4) say(`${name} JSON: ${f.fromUtf8(r.bytes.subarray(25))}`);
        for (const row of l.rows.slice(from)) say(...(row.spent ? [`${name} spends: ${row.tx}`, `${name} spends raw: ${brief(row.raw)}`] : [`${name} block: ${row.block}`, `${name} transaction: ${row.tx}`, `${name} raw: ${brief(row.raw)}`]));
      }
    };
    await send(f.dataRecords({ item, opening, data: f.bytesSource(data), blocks }));
    expect(f.toHex(copy.index())).toBe(f.toHex(indexOf(l.network, half)));
    await send(copy.indexRecords());
    await send([copy.closingRecord()]);
    say(`id: ${copy.id()}`);
    halves.push(half); ids.push(copy.id());
  }

  const cases: Case[] = [], add = (answer: Case['answer'], why: string, id: string, more: Partial<Case> = {}) => { cases.push({ id, answer, why, ...more }); return id; };
  const [a, e, b] = halves as [Half, Half, Half], good = { sha256: hash }, stranger = 99, up = (id: string) => id.replace(/\d+$/, (n) => String(Number(n) + 1));
  const change = (at: number, by = 1) => (w: Buffer) => { const x = Buffer.from(w); x[at]! ^= by; return x; };
  for (const [i, id] of ids.entries()) add('VALID', 'the small item from above, with a payment that proves the payer', id, { ...good, payer: 'PROVEN' });

  // What holds on every kind of network.
  for (const [l, h, id] of [[S, a, ids[0]!], [E, e, ids[1]!], [B, b, ids[2]!]] as const) {
    const solana = l === S, put = (o: FinishOptions) => finish(l, h, o), edit = (work: (c: any) => void): FinishOptions => ({ closing: (c) => { work(c); return c; } });
    add('VALID', 'a second closing of the same item. Every closing has its own ID', await put({}), good);
    add('NOT FOUND', 'the right closing, but the ID names the next block', up(id));
    add('NOT FOUND', 'the node does not have piece 1', id, { without: h.pieces[1]!.tx });
    add('NOT FOUND', 'the node does not have the index', id, { without: h.index!.places[0]!.tx });
    add('NOT FOUND', 'the node does not have the opening', id, { without: h.openingAt.tx });
    add('NOT VALID', 'the ID leads to a piece', `${l.network}:${h.pieces[0]!.tx}:${h.pieces[0]!.block}`);
    add('NOT FOUND', 'the ID leads to a transaction without a record', await (async () => { const at = await l.put(h.writer, f.toUtf8('hello, this is not a record of any kind'), l.next()); return `${l.network}:${at.tx}:${at.block}`; })());
    add('NOT FOUND', 'the closing has kind 5, so it is no record', await put({ kind: 5 }));
    add('NOT VALID', 'the closing has order number 1', await put({ order: 1 }));
    add('NOT VALID', 'the closing was signed by another wallet', await put({ by: stranger }));
    add('NOT VALID', 'the closing has another item number than the opening', await put({ item: itemNumber(0) }));
    add('NOT VALID', 'the closing has one piece too many', await put(edit((c) => { c.pieces++; })));
    add('NOT VALID', 'the closing has another size than the opening', await put(edit((c) => { c.size--; })));
    add('NOT VALID', 'the closing has another hash than the opening', await put(edit((c) => { c.hash = sha(WORDS); })));
    add('NOT VALID', 'the closing names a piece as its opening', await put(edit((c) => { c.opening = h.pieces[0]; })));
    add('NOT FOUND', 'the opening is in another block than the closing says, and that block is not above the closing', await put(edit((c) => { c.opening.block++; })));
    add('NOT VALID', 'the closing says that the opening is in a block above the closing', await put(edit((c) => { c.opening.block = 900_000; })));
    add('NOT VALID', 'the closing says that the index is in a block above the closing', await put(edit((c) => { if (solana) c.index.to = 900_000; else c.index.txs[0].block = 900_000; })));
    add('NOT VALID', 'the index has the wrong number of parts', await put(edit((c) => { c.index.count = 2; if (!solana) c.index.txs.push(c.index.txs[0]); })));
    add(solana ? 'NOT FOUND' : 'NOT VALID', `the hash of the index is wrong${solana ? '. On Solana another record could exist that this node does not have' : ''}`, await put(edit((c) => { c.index.hash = sha(WORDS); })));
    add(solana ? 'NOT FOUND' : 'NOT VALID', `the index has a wrong hash for the block of the data${solana ? '. On Solana another record could exist that this node does not have' : ''}`, await put({ index: change(4) }));
    add('NOT VALID', 'the index says 2 blocks instead of 1', await put({ index: change(0, 3) }));
    add('NOT VALID', 'the index has the form of the other networks', await put({ index: change(36) }));
    add('NOT VALID', 'the index says 2 pieces instead of 3', await put({ index: change(37) }));
    add('NOT VALID', `the index is one byte longer than it should be${solana ? ', and it has the hash that the closing gives for it' : ''}`, await put({ index: (w) => f.concat(w, new Uint8Array(1)) }));
    add('NOT VALID', 'the index says that piece 2 is in a block above the index', await put({ index: (w) => { const x = Buffer.from(w); if (solana) x.writeUInt32LE(500_000, 49 + 24); else x.writeBigUInt64LE(500_000n, 41 + 80 + 32); return x; } }));
    add('NOT FOUND', 'piece 1 is not in the block that the index says, one below', await put({ index: (w) => { const x = Buffer.from(w), at = solana ? 49 + 12 : 41 + 40 + 32; x[at]!--; return x; } }));
    add('NOT FOUND', 'the index names a transaction for piece 1 that does not exist', await put({ index: change(solana ? 49 + 12 + 5 : 41 + 40 + 5) }));
  }

  // Only on Solana.
  add('NOT FOUND', 'the closing failed', await finish(S, a, { shell: { failed: true } }));
  add('NOT FOUND', 'an instruction in front begins with 54 41 52 01 and is no record, so this transaction holds none', await finish(S, a, { shell: { front: f.fromHex('5441520105') } }));
  add('VALID', 'an instruction in front begins with 54 41 52 02, so the next one decides', await finish(S, a, { shell: { front: f.fromHex('5441520205') } }), good);
  add('VALID', 'a closing of more than 3,500 bytes, with fields that nobody knows', await finish(S, a, { closing: (c) => ({ ...c, txs: null, later: 'x'.repeat(3200), index: { ...c.index, txs: 5 } }) }), good);
  add('NOT FOUND', '"from" and "to" name slots where no part of the index is', await finish(S, a, { closing: (c) => ({ ...c, index: { ...c.index, from: 5113, to: 5114 } }) }));
  add('NOT VALID', 'a piece is above "from", though the index itself is not', await finish(S, a, { closing: (c) => ({ ...c, index: { ...c.index, from: 5108 } }) }));
  add('NOT VALID', 'the first slot in the index is one too low, and everything else fits to it', await finish(S, a, { index: (w) => { const x = Buffer.from(w); x.writeBigUInt64LE(x.readBigUInt64LE(41) - 1n, 41); for (let n = 0; n < 3; n++) x.writeUInt32LE(x.readUInt32LE(49 + 12 * n) + 1, 49 + 12 * n); return x; } }));
  const small = f.toUtf8('small data'), tiny = { sha256: sha(small) };
  const one = await begin(S, { item: 1, stored: small, block: 7000 });
  add('VALID', 'everything is in one slot', await finish(S, one, { indexBlock: 7000, block: 7000 }), tiny);
  const old = await begin(S, { item: 2, stored: small, shell: (kind) => ({ layout: kind === 1 ? 'legacy' : 'v0' }) });
  add('VALID', 'transactions in the older layouts, with a table of addresses in version 0', await finish(S, old, { indexShell: { layout: 'legacy' }, shell: { layout: 'v0' } }), tiny);
  add('NOT FOUND', 'the transaction of the closing writes its number of accounts as 82 00 instead of 02, which is longer than needed', await finish(S, a, { shell: { layout: 'legacy', accounts: new Uint8Array([0x82, 0]) } }));
  add('NOT FOUND', 'the transaction of the closing is in an older layout with the version byte 82', await finish(S, a, { shell: { layout: 'v0', version: 0x82 } }));
  add('NOT FOUND', 'the transaction of the opening has one byte left over, so it cannot be read', await finish(S, await begin(S, { item: 3, stored: small, shell: (kind) => (kind === 1 ? { layout: 'legacy', tail: new Uint8Array(1) } : undefined) })));

  const marks = (n: number, step: number) => { const x = new Uint8Array(n); for (let at = 0; at < n; at += step) x[at] = 1 + at / step; return x; }, many = marks(19_000, 500), team = await begin(S, { item: 4, stored: many, piece: 500, writers: [11, 12, 13] }), teamId = await finish(S, team), [p0, p1] = team.index!.places as [f.Place, f.Place], part = (n: number, content: Uint8Array) => f.encodeRecord(3, team.item, n, content).bytes, whole = indexOf('solana-local', team);
  await S.put(11, part(1, new Uint8Array(5).fill(7)), p1.block);
  await S.put(11, part(0, new Uint8Array(499)), p0.block);
  await S.put(11, part(2, new Uint8Array(500)), p0.block);
  await S.put(12, part(0, new Uint8Array(500)), p0.block);
  await S.put(11, part(0, new Uint8Array(500)), p1.block + 1);
  await S.put(11, part(0, new Uint8Array(500)), p0.block, { failed: true });
  add('VALID', 'three writers and an index in two parts. Each part has two candidates, and the hash picks. It does not matter that one of them has another length. The slots also hold a part numbered 2, a part by the second writer, a failed one, and one outside "from" and "to". They are nothing', teamId, { sha256: sha(many) });
  add('NOT FOUND', 'the same item, and the node does not have the right candidate for part 1', teamId, { without: p1.tx });
  add('NOT VALID', 'the closing was signed by the second writer', await finish(S, team, { by: 12 }));
  add('NOT VALID', 'the opening was signed by the second writer', await finish(S, await begin(S, { item: 5, stored: small, writers: [11, 12], openingBy: 12 })));

  const nonce = 424242n, twins = await begin(S, { item: 6, stored: counting(900), piece: 500, shell: (kind) => (kind === 2 ? { nonce } : undefined) }), twin = (n: number, content: Uint8Array, by = 11, shell = {}) => S.put(by, f.encodeRecord(2, twins.item, n, content).bytes, twins.pieces[n]!.block, { nonce, ...shell }), twinId = await finish(S, twins);
  await twin(0, new Uint8Array(500).fill(1)); await twin(0, counting(500)); await twin(0, new Uint8Array(499)); await twin(0, new Uint8Array(500).fill(2), 11, { failed: true }); await twin(0, new Uint8Array(500).fill(3), 11, { nonce: 5n });
  add('VALID', 'two different records for piece 0, in the same slot, and both IDs begin with the same 8 bytes. The hash of the block picks. A third one has the same content as the right one and counts with it. One is too short, one failed, one has another beginning of its ID', twinId, { sha256: sha(counting(900)) });
  const alone = await begin(S, { item: 7, stored: counting(900), piece: 500, shell: (kind) => (kind === 2 ? { nonce } : undefined) }), aloneId = await finish(S, alone);
  await S.put(11, f.encodeRecord(2, alone.item, 0, new Uint8Array(500).fill(1)).bytes, alone.pieces[0]!.block, { nonce });
  add('VALID', 'two different records for piece 0', aloneId, { sha256: sha(counting(900)) });
  add('NOT FOUND', 'the same item, and the node has only the wrong record for piece 0. It never says NOT VALID here', aloneId, { without: alone.pieces[0]!.tx });
  const pair = marks(510, 500), crowd = await begin(S, { item: 8, stored: pair, piece: 500, shell: (kind) => (kind === 2 ? { nonce } : undefined) }), crowdId = await finish(S, crowd);
  let last: f.Place | undefined;
  for (const [n, others] of [[1, 7], [0, 8]] as const) for (let k = 0; k < others; k++) { const other = pair.slice(500 * n, 500 * n + 500); other[1] = k + 1; last = await S.put(11, f.encodeRecord(2, crowd.item, n, other).bytes, crowd.pieces[n]!.block, { nonce }); }
  add('NOT FOUND', '9 different records for piece 0 and 8 for piece 1, both in one block. That makes 72 choices, more than 64, also when the right one is there', crowdId);
  add('VALID', 'the same item with 8 different records for each piece, so 64 choices', crowdId, { without: last!.tx, sha256: sha(pair) });

  // More than one block of 1,000,000 bytes, almost all zero.
  const wideData = new Uint8Array(1_040_000);
  for (let n = 0; n < 16; n++) wideData[65_000 * n] = n + 1;
  wideData[1_000_010] = 99;
  const broad = await begin(S, { item: 36, stored: wideData, piece: 65_000, block: 9000, shell: (kind, n) => (kind === 2 && n === 15 ? { nonce } : undefined) }), broadId = await finish(S, broad, { indexBlock: 9001, block: 9002 });
  for (const at of [0, 25_010]) { const half = wideData.slice(975_000); half[at] = 0; await S.put(11, f.encodeRecord(2, broad.item, 15, half).bytes, 9000, { nonce }); }
  add('VALID', 'two blocks and 16 pieces. Piece 15 reaches into both blocks and has three candidates: one is right, one is wrong only in the first block, one only in the second', broadId, { sha256: sha(wideData) });
  add('VALID', 'the same item, and the node does not have the right candidate for piece 15. Each block picks by itself, so the two others are enough', broadId, { without: broad.pieces[15]!.tx, sha256: sha(wideData) });

  // Only on EVM networks.
  const broadE = await begin(E, { item: 37, stored: wideData, piece: 600_000 });
  add('VALID', 'two blocks and two pieces', await finish(E, broadE), { sha256: sha(wideData) });
  add('NOT VALID', 'the index has a wrong hash for the second block', await finish(E, broadE, { index: change(36 + 5) }));
  add('VALID', 'the opening was written after the pieces and the index. Only the closing must not be below it', await finish(E, e, { closing: await (async () => { const late = await E.put(2, f.encodeRecord(1, item, 0, f.encodeJson(e.opening)).bytes, E.next()); return (c: any) => ({ ...c, opening: late }); })() }), good);
  add('NOT VALID', 'the same wallet twice in "writers", once in lowercase', await finish(E, await begin(E, { item: 43, stored: small, opening: { writers: [E.address(11), E.address(11).toLowerCase()] } })));
  const names = (n: number, at: f.Place) => (w: Buffer) => { const x = Buffer.from(w); x.set(Buffer.from(at.tx.slice(2), 'hex'), 41 + 40 * n); x.writeBigUInt64LE(BigInt(at.block), 41 + 40 * n + 32); return x; };
  add('VALID', 'the transaction of the closing failed. On EVM networks that does not matter', await finish(E, e, { shell: { failed: true } }), good);
  add('VALID', 'a closing in a type 2 transaction with an access list', await finish(E, e, { shell: { type: 'eip1559', accessList: [{ address: '0x00000000000000000000000000000000000000aa', storageKeys: [`0x${'01'.repeat(32)}`, `0x${'00'.repeat(32)}`] }, { address: `0x${'bb'.repeat(20)}`, storageKeys: [] }] } }), good);
  add('VALID', 'a closing in a type 0 transaction without a chain ID, so v is 27 or 28', await finish(E, e, { shell: { type: 'legacy', chainId: null } }), good);
  add('NOT FOUND', 'the signature of the closing has the high s, above n / 2. The key fits, but no chain takes it', await finish(E, e, { shell: { type: 'eip1559', highS: true } }));
  add('NOT FOUND', 'a closing in a type 1 transaction, which never holds a record', await finish(E, e, { shell: { type: 'eip2930' } }));
  add('VALID', '"from" and "to" are fields that nobody knows here', await finish(E, e, { closing: (c) => ({ ...c, index: { ...c.index, from: null, to: 'x' } }) }), good);
  add('NOT VALID', '"txs" has two entries and "count" is 1', await finish(E, e, { closing: (c) => ({ ...c, index: { ...c.index, txs: [c.index.txs[0], c.index.txs[0]] } }) }));
  add('NOT FOUND', 'the index is in another block than the closing says, one below', await finish(E, e, { closing: (c) => ({ ...c, index: { ...c.index, txs: [{ ...c.index.txs[0], block: c.index.txs[0].block - 1 }] } }) }));
  add('NOT VALID', 'the index was signed by another wallet', await finish(E, e, { index: (w) => w, indexBy: stranger }));
  add('NOT VALID', 'the index names piece 1 as piece 0 and piece 0 as piece 1', await finish(E, e, { index: (w) => names(0, e.pieces[1]!)(names(1, e.pieces[0]!)(w)) }));
  add('NOT VALID', 'the index names a piece that another wallet wrote, with the right content', await finish(E, e, { index: names(1, await E.put(stranger, f.encodeRecord(2, item, 1, data.subarray(700, 1400)).bytes, E.next())) }));
  add('NOT VALID', 'the index names a piece with one wrong byte', await finish(E, e, { index: names(1, await E.put(2, f.encodeRecord(2, item, 1, change(3)(Buffer.from(data.subarray(700, 1400)))).bytes, E.next())) }));
  add('NOT FOUND', 'the index names a transaction without a record for piece 1', await finish(E, e, { index: names(1, await E.put(2, f.toUtf8('hello'), E.next())) }));
  const row = marks(6000, 500), crew = await begin(E, { item: 9, stored: row, piece: 500, writers: [12, 13] });
  add('VALID', 'two writers and an index in two parts', await finish(E, crew), { sha256: sha(row) });
  add('VALID', 'the writer is written in lowercase in the opening', await finish(E, await begin(E, { item: 10, stored: small, opening: { writers: [E.address(11).toLowerCase()] } })), tiny);
  const test = await begin(T, { item: 11, stored: small });
  add('VALID', 'an item on a test network with a chain ID', await finish(T, test, { shell: { type: 'eip1559' } }), tiny);
  add('NOT FOUND', 'the closing was signed for chain ID 56, so it cannot be on this network', await finish(T, test, { shell: { type: 'eip1559', chainId: 56 } }));

  // Only on Bitcoin.
  const reshape = (work: (key: Uint8Array, bytes: Uint8Array) => Uint8Array) => (usual: Uint8Array) => { const { key: k, data: d } = openCarrier(usual)!; return work(k, d); }, middle = (type: string) => f.concat(f.fromHex('ac0063036f72640101'), new Uint8Array([type.length]), f.toUtf8(type), new Uint8Array(1));
  const pushes = (d: Uint8Array) => { const out: Uint8Array[] = []; for (let at = 0; at < d.length; at += 60) { const p = d.subarray(at, at + 60); out.push(new Uint8Array([0x4d, p.length, 0]), p); } return f.concat(...out); };
  add('VALID', 'pushes of 60 bytes, each with a longer form of its length than needed', await finish(B, b, { shell: { script: reshape((k, d) => f.concat(new Uint8Array([32]), k, middle('application/octet-stream'), pushes(d), new Uint8Array([0x68]))) } }), good);
  add('NOT FOUND', 'the script names another type of content, so this is no record', await finish(B, b, { shell: { script: reshape((k, d) => f.concat(new Uint8Array([32]), k, middle('text/plain'), pushes(d), new Uint8Array([0x68]))) } }));
  add('NOT FOUND', 'the witness has four parts', await finish(B, b, { shell: { witness: (w) => [...w, new Uint8Array([0x50])] } }));
  add('NOT FOUND', 'the signature has 65 bytes', await finish(B, b, { shell: { witness: ([s, ...w]) => [f.concat(s!, new Uint8Array([1])), ...w] } }));
  add('NOT FOUND', 'the signature is wrong. The ID does not cover it, so the node could have changed it', await finish(B, b, { shell: { witness: ([s, ...w]) => [change(40)(Buffer.from(s!)), ...w] } }));
  add('NOT FOUND', 'the node does not have the transaction that the closing spends from, so the proof is not complete', ids[2]!, { without: B.rows.filter((r) => r.shown && r.spent).at(-1)!.tx });
  add('NOT VALID', 'the index was signed by another wallet', await finish(B, b, { index: (w) => w, indexBy: 98 }));

  // What is in the data.
  const packed = { hash: sha(WORDS), orig: WORDS.length, pack: 'zstd' }, frame = (name: string) => FRAMES.find((x) => x[1] === name)![4];
  add('VALID', 'packed data', await finish(S, await begin(S, { item: 12, stored: PACKED, opening: packed })), { sha256: sha(WORDS) });
  add('NOT VALID', 'packed data with a second frame', await finish(S, await begin(S, { item: 13, stored: f.concat(PACKED, PACKED), opening: { ...packed, orig: 1320, hash: sha(f.concat(WORDS, WORDS)) } })));
  add('NOT VALID', 'packed data with a checksum, and it is right', await finish(S, await begin(S, { item: 38, stored: frame('a checksum, and it is right'), opening: packed })));
  add('NOT FOUND', 'packed data that is right from the outside and gives other bytes. Another program could get the right ones', await finish(S, await begin(S, { item: 39, stored: frame('one letter is another one, so other bytes come out'), opening: packed })));
  add('NOT VALID', 'the hash of the original is wrong, and nothing is packed. Every block is right, so this is certain', await finish(S, await begin(S, { item: 14, stored: small, opening: { hash: sha(WORDS) } })));
  for (const [n, name] of ['data and folders', 'the same folder twice'].entries()) { const [, ok, stored] = FOLDERS.find((x) => x[0] === name)!; add('VALID', `a folder: ${name}`, await finish(S, await begin(S, { item: 15 + n, stored, opening: { type: 'folder' } })), { sha256: sha(stored), folder: ok ? 'good' : 'broken' }); }
  const k6 = f.toHex(key(6)), seal = async (info: object, n: number, body: Uint8Array = small) => { const c = createCipheriv('aes-256-gcm', key(6), Buffer.concat([Buffer.alloc(7, n), Buffer.from([0, 0, 0, 0, 1])])), j = f.encodeJson(info); c.setAAD(Buffer.from('TAR-LOCK-1')); return new Uint8Array(Buffer.concat([c.update(Buffer.concat([u32(j.length), j, body])), c.final(), c.getAuthTag()])); };
  const locked = async (n: number, stored: Uint8Array, prefix: number, more: Record<string, unknown> = {}) => finish(S, await begin(S, { item: n, stored, opening: { type: 'locked', orig: undefined, name: 'something', lock: { c: 'A256GCM', v: 1, n: `0${prefix}`.repeat(7) }, ...more } }));
  const inner = { type: 'video/mp4', pack: 'none', orig: small.length, hash: sha(small), desc: 'only for the holder of the key' }, sealed = await seal(inner, 7), lockedId = await locked(17, sealed, 7);
  add('VALID', 'a whole locked item, with its key', lockedId, { key: k6, opens: 'yes', ...tiny });
  add('VALID', 'the same item with a wrong key', lockedId, { key: f.toHex(key(8)), opens: 'no' });
  add('VALID', 'the hash inside the lock is wrong. Nobody without the key can see that, so the item is valid', await locked(18, await seal({ ...inner, hash: sha(WORDS) }, 7), 7), { key: k6, opens: 'no' });
  add('VALID', 'the last bit of the tag is wrong', await locked(40, sealed.map((x, i) => (i === sealed.length - 1 ? x ^ 1 : x)), 7), { key: k6, opens: 'no' });
  add('VALID', 'packed data inside the lock', await locked(41, await seal({ ...inner, ...packed }, 7, PACKED), 7), { key: k6, opens: 'yes', sha256: sha(WORDS) });
  add('VALID', 'packed data with a checksum inside the lock', await locked(42, await seal({ ...inner, ...packed }, 7, frame('a checksum, and it is right')), 7), { key: k6, opens: 'no' });
  add('NOT VALID', 'locked data whose stored bytes do not have the hash in the opening', await locked(19, sealed, 7, { hash }));

  // Who paid.
  const pays = async (n: number, { memo: say2 = (h: string) => `TAR ${h}`, by = 4, opening = {}, after = {}, late = 0, shell = {} }: { memo?(h: string): string; by?: number; opening?: Record<string, unknown>; after?: Record<string, unknown>; late?: number; shell?: { failed?: boolean; forge?: boolean; memoProgram?: string } } = {}, stored = small) => {
    const o: BeginOptions = { item: n, stored, opening }, h = f.orderHash(itemNumber(n), openingFor(S, o) as unknown as f.Opening), at = S.pay(by, say2(h), S.next(), shell);
    return { at, id: await finish(S, await begin(S, { ...o, opening: { ...opening, ...after, paid: `solana-local:${at.tx}:${at.block + late}` } })) };
  };
  const p20 = await pays(20);
  add('VALID', 'a memo for one item', p20.id, { ...tiny, payer: 'PROVEN' });
  add('VALID', 'the node of Solana does not have the payment', p20.id, { ...tiny, without: p20.at.tx, payer: 'NOT FOUND' });
  add('VALID', 'fields that nobody knows are not in the order text', (await pays(21, { opening: { links: [{ rel: 'reply-to', id: 'later-network:abc:7' }] }, after: { later: 1, links: [{ rel: 'reply-to', id: 'later-network:abc:7', more: 1 }] } })).id, { ...tiny, payer: 'PROVEN', link: 'not proven' });
  add('VALID', 'the name was changed after the payment', (await pays(22, { after: { name: 'other' } })).id, { ...tiny, payer: 'NOT PROVEN' });
  add('VALID', 'another wallet paid than the opening says', (await pays(23, { by: 6 })).id, { ...tiny, payer: 'NOT PROVEN' });
  add('VALID', 'the memo ends with a space', (await pays(24, { memo: (h) => `TAR ${h} ` })).id, { ...tiny, payer: 'NOT PROVEN' });
  add('VALID', 'the memo has 10 hashes, and this item is the last', (await pays(25, { memo: (h) => `TAR ${'ab'.repeat(32)} `.repeat(1) + `${'cd'.repeat(32)} `.repeat(8) + h })).id, { ...tiny, payer: 'PROVEN' });
  add('VALID', 'the memo has 11 hashes', (await pays(26, { memo: (h) => 'TAR ' + `${'cd'.repeat(32)} `.repeat(10) + h })).id, { ...tiny, payer: 'NOT PROVEN' });
  add('VALID', 'the payment failed', (await pays(27, { shell: { failed: true } })).id, { ...tiny, payer: 'NOT FOUND' });
  add('VALID', 'the payment is one slot below the one that is named', (await pays(28, { late: 1 })).id, { ...tiny, payer: 'NOT FOUND' });
  add('VALID', 'no payment is named', await finish(S, await begin(S, { item: 29, stored: small })), { ...tiny, payer: 'NOT PROVEN' });

  // Links.
  const link = (n: number, rel: string, id: string, more = {}, stored = small) => pays(n, { opening: { links: [{ rel, id }], ...more } }, stored);
  add('VALID', 'a new version, both paid by the same wallet', (await link(30, 'version-of', p20.id)).id, { ...tiny, payer: 'PROVEN', link: 'proven' });
  const six = S.address(6), o31: BeginOptions = { item: 31, stored: small, opening: { payer: six, links: [{ rel: 'version-of', id: p20.id }] } }, at31 = S.pay(6, `TAR ${f.orderHash(itemNumber(31), openingFor(S, o31) as unknown as f.Opening)}`, S.next());
  add('VALID', 'another wallet says that this is a new version', await finish(S, await begin(S, { ...o31, opening: { ...o31.opening, paid: `solana-local:${at31.tx}:${at31.block}` } })), { ...tiny, payer: 'PROVEN', link: 'not proven' });
  add('VALID', 'one more part of a list that began with an item on another network', (await link(32, 'batch-of', ids[1]!)).id, { ...tiny, payer: 'PROVEN', link: 'proven' });
  add('VALID', 'the same data again', (await link(33, 'copy-of', p20.id)).id, { ...tiny, payer: 'PROVEN', link: 'proven' });
  add('VALID', 'says that it is the same data, and it is not', (await link(34, 'copy-of', ids[0]!)).id, { ...tiny, payer: 'PROVEN', link: 'not proven' });
  add('VALID', 'a new version of an item that cannot be found', (await link(35, 'version-of', up(p20.id))).id, { ...tiny, payer: 'PROVEN', link: 'not proven' });

  // From here on: cases that are easy to miss. They stand at the end, so that the numbers above stay as they are.
  const rec = (kind: 1 | 2 | 3 | 4, number: Uint8Array, order: number, content: Uint8Array) => f.encodeRecord(kind, number, order, content).bytes, idAs = (bytes: (b: Uint8Array) => void) => (tx: string) => { const b = f.base58Bytes(tx, 64)!; bytes(b); return base58(b); };
  const span = (from: number, to: number): FinishOptions => ({ closing: (c) => ({ ...c, index: { ...c.index, from: c.index.from + from, to: c.index.to + to } }) });
  add('VALID', '"from" is one slot below the lowest part of the index. It is only the beginning of the search, so this breaks no rule', await finish(S, a, span(-1, 0)), good);
  add('VALID', '"to" is one slot above the highest part of the index', await finish(S, a, span(0, 1)), good);
  const cutAt = async (l: Ledger, h: Half, cut: number): Promise<Half> => { const w = indexOf(l.network, h), places: f.Place[] = []; for (const [n, p] of [w.subarray(0, cut), w.subarray(cut)].entries()) places.push(await l.put(h.writer, rec(3, h.item, n, p), l.next())); return { ...h, index: { places, hash: sha(w) } }; };
  add('VALID', 'the index is cut after 300 bytes, where 500 belong in the first part. Its bytes have the right hash, and on Solana nothing else says what a part is', await finish(S, await cutAt(S, team, 300)), { sha256: sha(many) });
  add('NOT VALID', 'the index is cut after 300 bytes, where 500 belong in the first part. Here the closing names the transaction of each part, so the length of each part is proven', await finish(E, await cutAt(E, crew, 300)));
  const fill = async (h: Half, parts: f.Place[], kind: 2 | 3, counts: number[], body: (n: number, k: number) => Uint8Array, shell = {}) => { let at: f.Place | undefined; for (const [n, others] of counts.entries()) for (let k = 0; k < others; k++) at = await S.put(h.writer, rec(kind, h.item, n, body(n, k)), parts[n]!.block, { nonce, ...shell }); return at!; };
  const other = (n: number, k: number) => { const x = pair.slice(500 * n, 500 * n + 500); x[1] = k + 1; return x; }, doubled = (n: number) => begin(S, { item: n, stored: pair, piece: 500, shell: (kind) => (kind === 2 ? { nonce } : undefined) });
  const over = await doubled(44), overId = await finish(S, over);
  await fill(over, over.pieces, 2, [12, 4], other);
  add('NOT FOUND', '13 different records for piece 0 and 5 for piece 1. That makes 65 choices, one more than allowed', overId);
  const full2 = await cutAt(S, team, 500), fullId = await finish(S, full2), lastPart = await fill(full2, full2.index!.places, 3, [12, 4], (_, k) => new Uint8Array([k + 1]));
  add('NOT FOUND', '13 candidates for part 0 of the index and 5 for part 1. That makes 65 choices', fullId);
  add('VALID', 'the same item, and the node does not have one of the wrong candidates. That makes 52 choices', fullId, { without: lastPart.tx, sha256: sha(many) });
  const free = await doubled(45), freeId = await finish(S, free);
  await fill(free, free.pieces, 2, [12, 4], other, { forge: true });
  add('VALID', 'the node also gives 12 records for piece 0 and 4 for piece 1 whose signatures are wrong. They do not count, so one choice is left', freeId, { sha256: sha(pair) });
  const free2 = await cutAt(S, team, 500), free2Id = await finish(S, free2);
  await fill(free2, free2.index!.places, 3, [12, 4], (_, k) => new Uint8Array([k + 1]), { forge: true });
  add('VALID', 'the same with parts of the index', free2Id, { sha256: sha(many) });
  add('NOT FOUND', 'the only record for piece 0 has the right content, and its signature is wrong', await finish(S, await begin(S, { item: 46, stored: small, shell: (kind) => (kind === 2 ? { forge: true } : undefined) })));
  add('NOT FOUND', 'the signature of the closing is wrong', await finish(S, a, { shell: { forge: true } }));
  const sent = async (shell: object, order = 0) => { const at = await S.put(1, rec(1, item, order, f.encodeJson(a.opening)), S.next(), shell); return { closing: (c: any) => ({ ...c, opening: at }) }; };
  add('NOT FOUND', 'the signature of the opening is wrong', await finish(S, a, await sent({ forge: true })));
  add('NOT VALID', 'the opening has order number 1', await finish(S, a, await sent({}, 1)));
  add('NOT FOUND', 'the node gives a right closing for this ID, and it has another ID', await finish(S, a, { shell: { as: idAs((b) => { b[63]! ^= 1; }) } }));
  const swapped = (w: Buffer) => { const x = Buffer.from(w); w.copy(x, 61, 73, 77); w.copy(x, 73, 61, 65); return x; };
  add('NOT FOUND', 'the index names the slot of piece 2 for piece 1, and the slot of piece 1 for piece 2', await finish(S, a, { index: swapped }));
  add('NOT FOUND', 'the index was signed by the second writer', await finish(S, team, { index: (w) => w, indexBy: 12 }));
  add('NOT VALID', 'the index was signed by the second writer', await finish(E, crew, { index: (w) => w, indexBy: 13 }));
  const behind = await begin(S, { item: 47, stored: small }), w47 = indexOf('solana-local', behind), made = S.make(11, rec(3, behind.item, 0, w47), {}), at47 = S.next(), id47 = await finish(S, { ...behind, index: { places: [{ tx: made.tx, block: at47 }], hash: sha(w47) } }, { block: at47 });
  S.keep(made, at47);
  add('VALID', 'the index is in the slot of the closing, behind it', id47, tiny);
  add('NOT FOUND', 'the transaction of the closing has 2 accounts, and the record is for program number 2, which is outside the list of accounts', await finish(S, a, { shell: { program: 2 } }));
  add('VALID', 'a name of 200 bytes that takes 400 in the JSON. The bytes of the text count, before anything is escaped', await finish(S, await begin(S, { item: 48, stored: small, opening: { name: '"'.repeat(200) } })), tiny);

  // The network in the opening.
  add('VALID', 'the opening names its network. This is not in the order text', (await pays(49, { opening: { net: 'solana-local' } })).id, { ...tiny, payer: 'PROVEN' });
  add('NOT VALID', 'the opening names a main network, and the item is on a test network', await finish(T, await begin(T, { item: 50, stored: small, opening: { net: 'bnb' } })));
  add('VALID', 'the opening names its network', await finish(T, await begin(T, { item: 51, stored: small, opening: { net: 'bnb-testnet' } })), tiny);

  // What the node says about final blocks.
  const soonT = await finish(T, test), soonF = await finish(F, await begin(F, { item: 52, stored: small, opening: { net: 'bitcoin-testnet4' } })), blockOf = (id: string) => Number(id.split(':')[2]);
  for (const id of [soonT, soonF]) {
    add('VALID', 'the newest final block is the one that holds the closing', id, { ...tiny, final: blockOf(id) });
    add('NOT FOUND', 'the newest final block is one below the closing', id, { final: blockOf(id) - 1 });
  }

  add('NOT FOUND', 'the node gives a right closing for this ID, and it has another ID', await finish(E, e, { shell: { as: (tx) => tx.slice(0, -1) + (tx.endsWith('0') ? '1' : '0') } }));
  add('NOT FOUND', 'the signature has 65 bytes, with hash type 1. Bitcoin takes it, and it is no record', await finish(B, b, { shell: { hashType: 1 } }));
  add('NOT FOUND', 'the control block has the wrong one of C0 and C1', await finish(B, b, { shell: { witness: ([s, script, control]) => [s!, script!, control!.map((x, i) => (i ? x : x ^ 1))] } }));
  add('NOT FOUND', 'the output that the closing spends does not belong to this script. Everything else is right, also the signature', await finish(B, b, { shell: { output: f.concat(new Uint8Array([0x51, 0x20]), f.fromHex('79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798')) } }));
  add('NOT FOUND', 'the node gives another transaction for the one that the closing spends from, with the same output', await finish(B, b, { shell: { spentWire: (w) => w.map((x, i) => (i === w.length - 1 ? 1 : x)) } }));
  add('NOT FOUND', 'the first input has a signature script of one byte', await finish(B, b, { shell: { scriptSig: new Uint8Array([0x51]) } }));
  add('NOT FOUND', 'the transaction of the closing has one byte left over behind its end, which its ID does not cover', await finish(B, b, { shell: { wire: (w) => f.concat(w, new Uint8Array(1)) } }));
  add('NOT FOUND', 'the length of the control block is written as fd 21 00, which is longer than needed', await finish(B, b, { shell: { wire: (w) => { const at = w.length - 4 - 34; expect(w[at]).toBe(33); return f.concat(w.subarray(0, at), new Uint8Array([0xfd, 33, 0]), w.subarray(at + 1)); } } }));

  // Payments and links.
  add('VALID', 'the signature of the payment is wrong', (await pays(53, { shell: { forge: true } })).id, { ...tiny, payer: 'NOT FOUND' });
  add('VALID', 'the memo went to another program', (await pays(54, { shell: { memoProgram: 'Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo' } })).id, { ...tiny, payer: 'NOT PROVEN' });
  add('VALID', 'the link has "id" in front of "rel". In the order text "rel" comes first', (await pays(55, { opening: { links: [{ rel: 'version-of', id: p20.id }] }, after: { links: [{ id: p20.id, rel: 'version-of' }] } })).id, { ...tiny, payer: 'PROVEN', link: 'proven' });
  const shut = (n: number, letter: string, more = {}) => ({ opening: { type: 'locked', orig: undefined, name: 'something', lock: { c: 'A256GCM', v: 1, n: letter.repeat(7) }, ...more } }), first = await pays(56, { ...shut(56, '07'), after: { lock: { n: '07'.repeat(7), v: 1, c: 'A256GCM' } } }, sealed);
  add('VALID', 'the lock has its fields in another order. In the order text it is c, v, n', first.id, { key: k6, opens: 'yes', ...tiny, payer: 'PROVEN' });
  const again = { links: [{ rel: 'copy-of', id: first.id }] };
  add('VALID', 'the same locked data again', (await pays(57, shut(57, '07', again), sealed)).id, { key: k6, opens: 'yes', ...tiny, payer: 'PROVEN', link: 'proven' });
  add('VALID', 'the same stored bytes with another "n" in the lock, so they do not open', (await pays(58, shut(58, '09', again), sealed)).id, { key: k6, opens: 'no', payer: 'PROVEN', link: 'not proven' });
  const wider = PACKED.slice(), words2 = { sha256: sha(WORDS), payer: 'PROVEN' } as const;
  expect(wider[5]).toBe(0x68); wider[5] = 0x60;
  const packedId = (await pays(59, { opening: packed }, PACKED)).id, copies = { ...packed, links: [{ rel: 'copy-of', id: packedId }] };
  add('VALID', 'the same packed bytes again', (await pays(60, { opening: copies }, PACKED)).id, { ...words2, link: 'proven' });
  add('VALID', 'the same data packed in another way, with the same size. The hashes of the blocks differ', (await pays(61, { opening: copies }, wider)).id, { ...words2, link: 'not proven' });
  const unpaid = cases.find((c) => c.why === 'the name was changed after the payment')!.id;
  add('VALID', 'a new version of an item whose payer is not proven', (await link(62, 'version-of', unpaid)).id, { ...tiny, payer: 'PROVEN', link: 'not proven' });

  // Pieces that are cut somewhere else than the opening says. Joined they are the right bytes.
  const uneven = async (l: Ledger, n: number) => {
    const opening = openingFor(l, { item: n, stored: pair, piece: 500 }), half: Half = { item: itemNumber(n), opening, openingAt: await l.put(11, rec(1, itemNumber(n), 0, f.encodeJson(opening)), l.next()), stored: pair, pieces: [], writer: 11 };
    for (const [i, part] of [pair.subarray(0, 499), pair.subarray(499)].entries()) half.pieces.push(await l.put(11, rec(2, half.item, i, part), l.next()));
    return finish(l, half);
  };
  add('NOT FOUND', 'piece 0 has 499 bytes and piece 1 has 501, where each should have 500. Joined they are right, but a record of another length is no candidate', await uneven(S, 63));
  add('NOT VALID', 'piece 0 has 499 bytes and piece 1 has 501, where each should have 500', await uneven(E, 64));
  add('NOT FOUND', 'the node gives a right closing for this ID, and it has another ID', await finish(B, b, { shell: { as: (tx) => tx.slice(0, -1) + (tx.endsWith('0') ? '1' : '0') } }));
  const foreign = await begin(S, { item: 65, stored: small });
  foreign.pieces = [await S.put(13, rec(2, foreign.item, 0, small), S.next())];
  add('NOT FOUND', 'the index names a piece that another wallet wrote, with the right content', await finish(S, foreign));
  add('NOT VALID', 'the record of the closing is only the first 25 bytes, without content', await finish(S, a, { closing: () => '' }));

  // Copies of items that are NOT VALID themselves. Steps 1 to 4 hold for them, so they can be compared.
  const wrongly = async (n: number, opening: Record<string, unknown>) => finish(S, await begin(S, { item: n, stored: small, opening }));
  for (const [n, what, opening] of [[66, '"hash"', { hash: sha(f.toUtf8('other data')) }], [68, '"pack"', { pack: 'zstd', orig: 11 }], [70, '"size"', { size: 11, orig: 11 }]] as const)
    add('VALID', `a copy of an item that differs only in ${what}. That item is NOT VALID, but it passes steps 1 to 4`, (await link(n + 1, 'copy-of', await wrongly(n, opening))).id, { ...tiny, payer: 'PROVEN', link: 'not proven' });

  // Borders in how a transaction is written, and forms that none of the examples above has.
  const edge = counting(531), rlp = await begin(E, { item: 72, stored: edge, piece: 500, shell: (kind, n) => (kind === 2 && n === 1 ? { number: 128 } : undefined) });
  add('VALID', 'the record of piece 1 has 56 bytes, and the nonce of its transaction is 128. In RLP both are the first number that needs one more byte', await finish(E, rlp), { sha256: sha(edge) });
  const bare = { layout: 'v0', bare: true } as const, short = counting(603), plainly = await begin(S, { item: 73, stored: short, piece: 500, shell: () => bare });
  add('VALID', 'transactions of version 0 without a table of addresses, and the instruction names no account. The record of piece 1 has 128 bytes, so its length is written as 80 01', await finish(S, plainly, { indexShell: bare, shell: bare }), { sha256: sha(short) });
  add('VALID', 'a closing in a type 0 transaction without a chain ID, on a network that has one', await finish(T, test, { shell: { type: 'legacy', chainId: null } }), tiny);
  const zeros = new Uint8Array(65_222);
  add('VALID', 'the script of piece 0 has 65536 bytes and the one of piece 1 has 253. Both are the first length that needs a longer compact size', await finish(B, await begin(B, { item: 74, stored: zeros, piece: 65_065, shell: (kind, n) => (kind === 2 ? { script: (usual) => { expect(usual.length).toBe([65_536, 253][n]!); return usual; } } : undefined) })), { sha256: sha(zeros) });
  add('VALID', 'the transaction that the closing spends from has no witness, so the bytes 00 01 are not there either', await finish(B, b, { shell: { spentWire: (w) => f.concat(w.subarray(0, 4), w.subarray(6, w.length - 70), w.subarray(w.length - 4)) } }), good);
  const framed = (type: string, work: (d: Uint8Array) => Uint8Array) => ({ shell: { script: reshape((k, d) => f.concat(new Uint8Array([32]), k, middle(type), work(d), new Uint8Array([0x68]))) } }), pushed = (d: Uint8Array) => f.concat(new Uint8Array([0x4d, d.length & 255, d.length >> 8]), d);
  add('NOT FOUND', 'the type of content in the script differs in its last letter, so this is no record', await finish(B, b, framed('application/octet-strean', pushed)));
  add('NOT FOUND', 'the last push in the script is empty, written as 00, so this is no record', await finish(B, b, framed('application/octet-stream', (d) => f.concat(pushed(d), new Uint8Array(1)))));
  add('NOT FOUND', 'the push is written with 4E and a length of 4 bytes, so this is no record', await finish(B, b, framed('application/octet-stream', (d) => f.concat(new Uint8Array([0x4e]), u32(d.length), d))));
  // The second piece holds 496 bytes, so its record has 521 and the last push has one. Its last byte is 05.
  const lone = Uint8Array.from({ length: 996 }, (_, i) => (i === 995 ? 5 : i % 251)), lastly = (script: (usual: Uint8Array) => Uint8Array) => ({ stored: lone, piece: 500, shell: (kind: number, n: number) => (kind === 2 && n === 1 ? { script } : undefined) });
  add('VALID', 'the record of piece 1 has 521 bytes, so its last push is one byte, written as 01 05', await finish(B, await begin(B, { item: 75, ...lastly((usual) => { expect(f.toHex(usual.subarray(-3))).toBe('010568'); return usual; }) })), { sha256: sha(lone) });
  add('NOT FOUND', 'the last byte of the record of piece 1 is written with the short code 55, so this is no record', await finish(B, await begin(B, { item: 76, ...lastly((usual) => f.concat(usual.subarray(0, -3), new Uint8Array([0x55, 0x68]))) })));
  // R of this signature plus k times G is the R that the changed one leads to. Here its y is even, so only its x tells.
  const nearby = (s: Uint8Array) => { const { Point } = secp256k1, r = Point.fromHex('02' + f.toHex(s.subarray(0, 32))), turn = (x: Uint8Array) => Uint8Array.from(x).reverse(); for (let k = 1n; ; k++) if (!(r.add(Point.BASE.multiply(k)).toAffine().y & 1n)) return f.concat(s.subarray(0, 32), turn(little((big(turn(s.subarray(32))) + k) % ORDER))); };
  add('NOT FOUND', 'the signature is wrong, and the point that it leads to has an even y and another x than R', await finish(B, b, { shell: { witness: ([s, ...more]) => [nearby(s!), ...more] } }));
  add('NOT FOUND', 'the signature is wrong, and the point that it leads to has the x of R and an odd y', await finish(B, b, { shell: { otherY: true } }));
  add('NOT FOUND', 'the control block has 65 bytes, because there is a second script beside this one. Bitcoin takes it, and it is no record', await finish(B, b, { shell: { beside: key(7) } }));

  // Records that are right in everything but one field of their header.
  add('NOT VALID', 'the record that the ID names has kind 3, where 4 belongs. Its content is a right closing', await finish(S, a, { kind: 3 }));
  const second = await E.put(2, rec(2, item, 0, f.encodeJson(e.opening)), E.next());
  add('NOT VALID', 'the record that the closing names as the opening has kind 2, where 1 belongs. Its content is a right opening', await finish(E, e, { closing: (c) => ({ ...c, opening: second }) }));
  for (const [l, n, by] of [[E, 77, 12], [S, 78, 11]] as const) {
    const h = await begin(l, { item: n, stored: pair, piece: 500, writers: [by] }), w = indexOf(l.network, h), answer = l === E ? 'NOT VALID' : 'NOT FOUND', wrong = async (bytes: Uint8Array): Promise<Half> => ({ ...h, index: { places: [await l.put(by, bytes, l.next())], hash: sha(w) } });
    add(answer, 'the record of the index has kind 2, where 3 belongs. Its content is the right index', await finish(l, await wrong(rec(2, h.item, 0, w))));
    add(answer, 'the record of the index has the number of another item. Its content is the right index', await finish(l, await wrong(rec(3, itemNumber(9999), 0, w))));
    const odd = { ...h, pieces: [h.pieces[0]!, await l.put(by, rec(3, h.item, 1, pair.subarray(500)), l.next())], index: undefined };
    add(answer, 'the record of piece 1 has kind 3, where 2 belongs. Its content is right', await finish(l, odd));
    const other = { ...h, pieces: [h.pieces[0]!, await l.put(by, rec(2, itemNumber(9999), 1, pair.subarray(500)), l.next())], index: undefined };
    add(answer, 'the record of piece 1 has the number of another item. Its content is right', await finish(l, other));
  }
  const parts = indexOf('evm-local', crew), crossed: f.Place[] = [];
  for (const [order, part] of [[1, parts.subarray(0, 500)], [0, parts.subarray(500)]] as const) crossed.push(await E.put(crew.writer, rec(3, crew.item, order, part), E.next()));
  add('NOT VALID', 'the index is in two parts, and each has the order number of the other one. The closing names them in the right order', await finish(E, { ...crew, index: { places: crossed, hash: sha(parts) } }));
  const exact = await begin(S, { item: 79, stored: pair, piece: 500 });
  await S.put(11, rec(2, exact.item, 2, new Uint8Array(0)), exact.pieces[1]!.block);
  add('VALID', 'the slot of piece 1 also holds a record of kind 2 with order number 2 and no content. This item has only the pieces 0 and 1, so it is passed over', await finish(S, exact), { sha256: sha(pair) });
  for (const [l, n, by] of [[E, 80, 12], [S, 81, 11]] as const) {
    const h = await begin(l, { item: n, stored: f.concat(pair.subarray(0, 500), pair.subarray(0, 500)), piece: 500, writers: [by] }), answer = l === E ? 'NOT VALID' : 'NOT FOUND';
    add(answer, 'the last piece is one byte longer than it should be. Everything before that byte is right', await finish(l, { ...h, pieces: [h.pieces[0]!, await l.put(by, rec(2, h.item, 1, f.concat(pair.subarray(0, 500), new Uint8Array(1))), l.next())] }));
    add(answer, 'pieces 0 and 1 hold the same bytes, and the index names each in the place of the other one', await finish(l, { ...h, pieces: h.pieces.toReversed() }));
  }
  const near = await begin(E, { item: 82, stored: pair, piece: 500, writers: [12], block: 9000 });
  add('VALID', 'everything is in one block', await finish(E, near, { indexBlock: 9000, block: 9000 }), { sha256: sha(pair) });
  // 65 records for one part of the index, and the right one is in the middle of them.
  for (const [n, same] of [[83, false], [84, true]] as const) {
    const h = await begin(S, { item: n, stored: small }), w = indexOf('solana-local', h), [block, next, last] = [S.next(), S.next(), S.next()], more = async () => { for (let k = 0; k < 32; k++) await S.put(11, rec(3, h.item, 0, same ? w : new Uint8Array([k])), block); };
    await more();
    if (!same) for (let k = 32; k < 64; k++) await S.put(11, rec(3, h.item, 0, new Uint8Array([k])), next); else await more();
    const places = [await S.put(11, rec(3, h.item, 0, w), block)], id = await finish(S, { ...h, index: { places, hash: sha(w) } }, { block: last, closing: (c) => ({ ...c, index: { ...c.index, to: next } }) });
    if (same) add('VALID', 'the index is there 65 times with the same content. That is one candidate', id, tiny); else add('NOT FOUND', 'the one part of the index has 65 candidates, each with other content', id);
  }

  for (const l of [S, E, B, T, F]) { say('', `[chain ${l.network}]`); for (const r of l.rows) if (!r.shown) say(`${r.spent ? 'spent' : 'transaction'} ${r.block} ${r.ok ? 'ok' : 'failed'}: ${r.tx} ${brief(r.raw)}`); }
  for (const [n, { id, answer, why, ...more }] of cases.entries()) { say('', `[case ${n + 1}]`, `id: ${id}`); for (const field of ['without', 'final', 'key'] as const) if (more[field] !== undefined) say(`${field}: ${more[field]}`); say(`answer: ${answer}`); for (const field of ['sha256', 'opens', 'payer', 'link', 'folder'] as const) if (more[field]) say(`${field}: ${more[field]}`); say(`why: ${why}`); }

  // Another zstd may write other bytes for the same data, so these are kept, not made again.
  say('', '[packed]', 'These bytes must unpack to the data. Other packed bytes for the same data are just as good.', 'rule: the text "columns, colors and vector data. ", 33 characters, 20 times', `size: ${WORDS.length}`, `sha256: ${sha(WORDS)}`, `stored: ${brief(f.toHex(PACKED))}`);
  const input = { data: f.bytesSource(data), type: 'video/mp4', desc: 'only for the holder of the key' };
  for (const [name, more, n] of [['locked', {}, 7], ['locked, with its size hidden', { hideSize: true }, 9]] as const) {
    const l = await f.lockWith({ ...input, ...more }, key(6), new Uint8Array(7).fill(n)), parts: Uint8Array[] = [];
    for await (const c of l.chunks()) parts.push(c);
    const stored = f.concat(...parts), info = (await f.unlock(f.bytesSource(stored), key(6), l.lock)).info;
    say('', `[${name}]`, 'The data is the one above.', `key: ${k6}`, `lock: ${JSON.stringify(l.lock)}`, `inside JSON: ${JSON.stringify(info)}`, `nonce of chunk 0, the last: ${`0${n}`.repeat(7)}0000000001`, `stored: ${brief(f.toHex(stored))}`, `sha256 of stored: ${sha(stored)}`);
  }
  const long = counting(1_500_000), l = await f.lockWith({ data: f.bytesSource(long), type: 'video/mp4' }, key(6), new Uint8Array(7).fill(8)), sizes: string[] = [], all = createHash('sha256'), locked2: Uint8Array[] = [];
  for await (const c of l.chunks()) { sizes.push(`${c.length} bytes, sha256 ${sha(c)}`); all.update(c); locked2.push(c); }
  for (const at of [0, 999_999, 1_000_000, 1_500_158]) {
    const bad = f.concat(...locked2); bad[at]! ^= 1;
    await expect((async () => { for await (const _ of (await f.unlock(f.bytesSource(bad), key(6), l.lock)).data()); })()).rejects.toThrow();
  }
  say('', '[locked, two chunks]', 'With any one bit changed in the stored bytes, in the first chunk or the last one, the data does not open.', 'rule: byte number i has the value i modulo 251, 1500000 bytes', `key: ${k6}`, `lock: ${JSON.stringify(l.lock)}`, `inside JSON: ${JSON.stringify({ type: 'video/mp4', pack: 'none', orig: long.length, hash: sha(long) })}`, 'nonce of chunk 0: 080808080808080000000000', 'nonce of chunk 1, the last: 080808080808080000000101', ...sizes.map((s, i) => `chunk ${i}: ${s}`), `sha256 of stored: ${all.digest('hex')}`);

  lists(say, S, E, cases);
  const base = { type: 'text/plain', pack: 'none', orig: small.length, hash: sha(small) }, dataHex = f.toHex(small), rawFrame = f.concat(f.fromHex('28b52ffd0068'), u32(1 | (small.length << 3)).subarray(0, 3), small), insides = (title: string, note: string, list: Record<string, [string, unknown]>) => { say('', `[${title}]`, note); for (const [why, [bytes, v]] of Object.entries(list)) say(`${why}: ${brief(bytes)} ${typeof v === 'string' ? v : JSON.stringify(v)}`); };
  insides('insides that open', 'After what is special about it there are the bytes behind the JSON, a space, and the JSON itself.', {
    'nothing special': [dataHex, base], 'fields that nobody knows, and "pad" is 0': [dataHex, { later: null, pad: 0, ...base, desc: '' }], '100 bytes of padding': [dataHex + '00'.repeat(100), { ...base, pad: 100 }], 'padding that is not zero': [`${dataHex}ffffff`, { ...base, pad: 3 }], 'packed data': [f.toHex(PACKED), { ...base, orig: WORDS.length, hash: sha(WORDS), pack: 'zstd' }], '"desc" of 1500 bytes': [dataHex, { ...base, desc: 'x'.repeat(1500) }], 'packed data and padding': [f.toHex(PACKED) + '00'.repeat(8), { ...base, orig: WORDS.length, hash: sha(WORDS), pack: 'zstd', pad: 8 }],
  });
  insides('insides that do not open', 'The same, after what is wrong with it. An item with such an inside stays VALID.', {
    'the type is "locked"': [dataHex, { ...base, type: 'locked' }], 'another word in "pack"': [dataHex, { ...base, pack: 'gzip' }], 'no hash': [dataHex, { ...base, hash: undefined }], '"desc" is null': [dataHex, { ...base, desc: null }], '"desc" of 1501 bytes': [dataHex, { ...base, desc: 'x'.repeat(1501) }], '"pad" is a text': [dataHex, { ...base, pad: '0' }], 'a space between parts': [dataHex, JSON.stringify(base).replace(':', ': ')], '"orig" is one too many': [dataHex, { ...base, orig: small.length + 1 }], 'one byte of padding that "pad" does not name': [`${dataHex}00`, base], '"pad" is more than there is': [dataHex, { ...base, pad: small.length + 1 }],
    'no data': ['-', { ...base, orig: 0, hash: sha(new Uint8Array(0)) }], 'packed, and not smaller than "orig", with the right hash': [f.toHex(rawFrame), { ...base, pack: 'zstd' }], 'packed data with one byte of padding that "pad" does not name': [`${f.toHex(PACKED)}00`, { ...base, orig: WORDS.length, hash: sha(WORDS), pack: 'zstd' }],
    'the hash is the one of other data': [dataHex, { ...base, hash: sha(WORDS) }], 'the type has a capital letter': [dataHex, { ...base, type: 'Text/plain' }], 'no type': [dataHex, { ...base, type: undefined }], 'packed, and just as long as "orig", with the right hash': [f.toHex(single('200a', 1, 10, f.toUtf8('a'))), { ...base, pack: 'zstd', hash: sha(f.toUtf8('a'.repeat(10))) }],
  });
  const long2 = JSON.stringify({ ...base, later: '' });
  say('', '[long insides]', 'The JSON inside a lock, with the small data behind it as in the part above. Put the letter x as often as it is said here between the two last quotation marks of "start", which are the text of the field "later".', `start: ${long2}`, `opens, 16384 bytes: ${16_384 - long2.length}`, `does not open, 16385 bytes: ${16_385 - long2.length}`);
  const sol = S.address(1), evm = E.address(2), btc = B.address(3), yes = (title: string, note: string, list: [boolean, string, string][]) => { say('', `[${title}]`, note); for (const [ok, why, v] of list) say(`${ok ? 'yes' : 'no'}, ${why}: ${v}`); };
  yes('wallets', 'Each line is "yes" or "no", a network, what is special about the text, and the text. "yes" means that it can be a wallet in "writers" there.', [
    [true, 'solana-local, 32 bytes', sol], [true, 'solana-local, 32 zero bytes', '1'.repeat(32)], [false, 'solana-local, 33 zero bytes', '1'.repeat(33)], [false, 'solana-local, 31 bytes', base58(key(1).subarray(1))], [false, 'solana-local, an address of an EVM network', evm],
    [true, 'evm-local, letters in upper and lower case', evm], [true, 'evm-local, the same in lower case', evm.toLowerCase()], [true, 'evm-local, the same with letters that are no right checksum', `0x${evm.slice(2).toUpperCase()}`], [false, 'evm-local, 0X in front', `0X${evm.slice(2)}`], [false, 'evm-local, without 0x', evm.slice(2)], [false, 'evm-local, 39 characters', evm.slice(0, -1)], [false, 'evm-local, a letter above f', `${evm.slice(0, -1)}g`],
    [true, 'bitcoin-local, a Taproot address', btc], [true, 'bitcoin-local, the same with a wrong checksum', btc.slice(0, -1) + (btc.endsWith('q') ? 'p' : 'q')], [false, 'bitcoin-local, in upper case', btc.toUpperCase()], [false, 'bitcoin-local, one character less', btc.slice(0, -1)], [false, 'bitcoin-local, an address that begins with bcrt1q', btc.replace('bcrt1p', 'bcrt1q')], [false, 'bitcoin-testnet4, an address of bitcoin-local', btc], [true, 'bitcoin-testnet4, an address that begins with tb1p', new BitcoinLedger('bitcoin-testnet4').address(3)], [true, 'bitcoin, an address that begins with bc1p', new BitcoinLedger('bitcoin').address(3)], [false, 'bitcoin, an address of bitcoin-testnet4', new BitcoinLedger('bitcoin-testnet4').address(3)],
  ]);
  const [st, et, bt] = ids.map((id) => id.split(':')[1]!) as [string, string, string];
  yes('item IDs', 'Each line is "yes" or "no", what is special about the text, and the text. "yes" means that it is an item ID.', [
    [true, 'block 0', `solana:${st}:0`], [true, 'the largest block', `ethereum:${et}:9007199254740991`], [true, 'Bitcoin', `bitcoin:${bt}:5`], [false, 'a block above 2^53 - 1', `ethereum:${et}:9007199254740992`], [false, 'a zero in front of the block', `solana:${st}:05`], [false, 'a sign in front of the block', `solana:${st}:+5`], [false, 'no block', `solana:${st}:`], [false, 'two parts', `solana:${st}`], [false, 'four parts', `solana:${st}:5:5`], [false, 'a space at the end', `solana:${st}:5 `],
    [false, 'a network that is not in the list', `later-network:${st}:5`], [false, 'a network in upper case', `Solana:${st}:5`], [false, 'a transaction of another kind of network', `solana:${et}:5`], [false, 'a transaction of 63 bytes', `solana:${base58(f.base58Bytes(st, 64)!.subarray(1))}:5`], [false, 'one "1" too many in front of the transaction', `solana:1${st}:5`], [false, 'an EVM transaction with letters in upper case', `ethereum:0x${et.slice(2).toUpperCase()}:5`], [false, 'an EVM transaction with 0X', `ethereum:0X${et.slice(2)}:5`], [false, 'an EVM transaction without 0x', `ethereum:${et.slice(2)}:5`], [false, 'a Bitcoin transaction with 0x', `bitcoin:0x${bt}:5`],
  ]);
  say('', '[bytes that are not a record]', ...Object.entries({ 'shorter than 25 bytes': f.toHex(f.encodeRecord(2, item, 0, new Uint8Array(0)).bytes.subarray(0, 24)), 'another version': `54415202${'01'.padEnd(42, '0')}ff`, 'kind 0': `54415201${'00'.padEnd(42, '0')}ff`, 'kind 5, reserved': `54415201${'05'.padEnd(42, '0')}ff`, 'other letters': `54415301${'02'.padEnd(42, '0')}ff`, 'another first letter': `55415201${'02'.padEnd(42, '0')}ff`, 'another second letter': `54425201${'02'.padEnd(42, '0')}ff` }).map(([why, h]) => `${why}: ${brief(h)}`));
  return out.join('\n') + '\n';
}

/** JSON and bytes that must be accepted, or are NOT VALID, without any chain. */
function lists(say: (...lines: string[]) => void, S: Ledger, E: Ledger, cases: Case[]): void {
  const hash = sha(data), w = S.address(1), o = { writers: [w], size: 1500, hash, piece: PIECE, orig: 1500, pack: 'none', type: 'video/mp4', name: 'name', payer: S.address(4) }, plain = JSON.stringify(o), tx = cases[0]!.id.split(':')[1]!;
  const lock = { c: 'A256GCM', v: 1, n: '00112233445566' }, { orig: _, ...rest } = o, secret = { ...rest, type: 'locked', lock }, front = (t: string) => plain.replace('{', `{${t},`), link = (rel: unknown, id: unknown) => ({ ...o, links: [{ rel, id }] });
  const show = (title: string, note: string, list: Record<string, unknown>) => { say('', `[${title}]`, note); for (const [why, v] of Object.entries(list)) say(`${why}: ${typeof v === 'string' ? v : JSON.stringify(v)}`); };
  const pad = (v: object, length: number) => { const base = JSON.stringify({ ...v, later: '' }).length; return JSON.stringify({ ...v, later: 'x'.repeat(length - base) }); };
  show('openings that are right', 'Each line is the JSON of an opening on solana-local, after what is special about it.', {
    'nothing special': o, 'other order of the keys': Object.fromEntries(Object.entries(o).reverse()), 'fields that nobody knows': front('"later":[true,false,null,{"a":0}],"":""'), 'a field that nobody knows with a name that some languages treat as special': front('"__proto__":{"desc":7,"size":1}'),
    'a known field with an upper case letter is another field': front('"Size":7,"HASH":null'), '8 levels': front('"later":[[[[[[[1]]]]]]]'), 'brackets inside a text are no levels': front('"later":"[[[[[[[[[[{{"'), 'the largest number': front('"later":9007199254740991'), 'exactly 3500 bytes': pad(o, 3500), 'keys that are almost numbers': front('"-1":1,"1a":1,"\u0661":1'), 'a byte order mark inside a text': { ...o, name: '\ufeffname' }, 'all optional fields': { ...o, desc: 'desc', tags: ['a', 'b'], paid: `solana-local:${tx}:4000`, by: 'by', links: [{ rel: 'version-of', id: `solana-local:${tx}:0` }] },
    'texts and lists that are empty': { ...o, name: '', desc: '', by: '', tags: [], links: [] }, 'escapes, character 127, letters outside ASCII': { ...o, name: '"\\/\b\t\n\f\r\u0000\u001f\u007f é 😀 \u2028' }, 'characters that Unicode keeps for itself': { ...o, name: '\ufffe\uffff' }, 'a type with parameters': { ...o, type: 'text/plain; charset="UTF-8"' }, 'a type with nothing after the semicolon': { ...o, type: 'a/b;' }, 'a folder': { ...o, type: 'folder' }, 'a callout': { ...o, type: 'callout' },
    'a link with a "rel" and a network that nobody knows': link('reply-to', 'later-network:abc:7'), 'a link with a field that nobody knows': { ...o, links: [{ rel: 'copy-of', id: 'solana:x:1', more: null }] }, 'a payer of 20 letters': { ...o, payer: 'a1'.repeat(10) }, 'packed': { ...o, pack: 'zstd', orig: 1501 }, 'the largest piece': { ...o, piece: 4_000_000 }, 'the most pieces': { ...o, piece: 500, size: 500 * 4294967295, orig: 500 * 4294967295 },
    'locked': secret, 'locked, 17 bytes': { ...secret, size: 17 }, 'locked, one whole chunk': { ...secret, size: 1_000_000 }, 'locked, 17 bytes in the second chunk': { ...secret, size: 1_000_017 }, 'locked, with a field in the lock that nobody knows': { ...secret, lock: { ...lock, later: 1 } },
    'the network of this copy': { ...o, net: 'solana-local' }, 'the network of this copy, locked': { ...secret, net: 'solana-local' }, 'a name of 200 bytes that takes 400 in the JSON': { ...o, name: '"'.repeat(200) },
    'brackets behind a quotation mark in a text are no levels': front('"later":"\\"[[[[[[[[["'), 'nine objects and nine lists beside each other are only one level more': front(`"later":[${[...Array(9).fill('{}'), ...Array(9).fill('[]')].join()}]`), 'the most blocks': { ...o, piece: 4_000_000, size: 1e6 * 4294967295, orig: 1e6 * 4294967295 },
    'every text as long as it may be': { ...o, type: 'a/' + 'b'.repeat(98), name: 'x'.repeat(200), payer: 'x'.repeat(100), desc: 'x'.repeat(1500), tags: Array(8).fill('x'.repeat(30)), by: 'x'.repeat(60), links: [{ rel: 'x'.repeat(30), id: `${'x'.repeat(30)}:${'x'.repeat(100)}:9007199254740991` }] },
  });
  const wrong: Record<string, unknown> = {
    'a space between parts': plain.replace(':', ': '), 'a key given twice': front('"size":1'), 'a key given twice in a field that nobody knows': front('"later":{"a":1,"a":1}'), 'a number with a point': plain.replace('"size":1500', '"size":1500.0'), 'a number with an exponent': plain.replace('"size":1500', '"size":15e2'), 'a number that is not whole, in a field that nobody knows': front('"later":1.5'), 'a number below 0, in a field that nobody knows': front('"later":-1'), 'minus zero, in a field that nobody knows': front('"later":-0'), 'a number that is too large, in a field that nobody knows': front('"later":9007199254740992'), 'a zero in front of a number': front('"later":01'), 'a number that some programs write like this, in a field that nobody knows': front('"later":1e+21'), 'a number of 21 digits, in a field that nobody knows': front('"later":100000000000000000000'),
    'an escape that is not needed': plain.replace('video/mp4', 'video\\/mp4'), 'a letter written as an escape': plain.replace('"name":"name"', '"name":"\\u006eame"'), 'character 127 written as an escape': plain.replace('"name":"name"', '"name":"\\u007f"'), 'an escape in upper case': plain.replace('"name":"name"', '"name":"\\u001F"'), 'a line feed written as a number': plain.replace('"name":"name"', '"name":"\\u000a"'), 'character 2028 written as an escape': plain.replace('"name":"name"', '"name":"\\u2028"'), 'a whole character written as two escapes': plain.replace('"name":"name"', '"name":"\\ud83d\\ude00"'), 'a key that looks like a number': front('"7":1'), 'a key that looks like a number, in a field that nobody knows': front('"later":{"007":1}'), 'half a character': plain.replace('"name":"name"', '"name":"\\ud83d"'), 'half a character in a key': front('"\\ude00":1'),
    '9 levels': front('"later":[[[[[[[[1]]]]]]]]'), '3501 bytes': pad(o, 3501), 'no name': { ...o, name: undefined }, 'no payer': { ...o, payer: undefined }, 'no orig': { ...o, orig: undefined }, 'null in an optional field': { ...o, desc: null }, 'a number as a name': { ...o, name: 5 }, 'a name of 202 bytes in 101 letters': { ...o, name: 'é'.repeat(101) }, 'desc of 1501 bytes': { ...o, desc: 'x'.repeat(1501) }, 'by of 61 bytes': { ...o, by: 'x'.repeat(61) }, '9 tags': { ...o, tags: Array(9).fill('a') }, 'an empty tag': { ...o, tags: [''] }, 'a tag of 31 bytes': { ...o, tags: ['x'.repeat(31)] }, 'a text instead of a list of tags': { ...o, tags: 'a' },
    'size 0': { ...o, size: 0, orig: 0 }, 'a piece of 499 bytes': { ...o, piece: 499 }, 'a piece of 4000001 bytes': { ...o, piece: 4_000_001 }, 'one piece too many': { ...o, piece: 500, size: 500 * 4294967295 + 1, orig: 500 * 4294967295 + 1 }, 'orig is not size, and nothing is packed': { ...o, orig: 1501 }, 'packed, and not smaller': { ...o, pack: 'zstd' }, 'another word in pack': { ...o, pack: 'gzip' }, 'a hash in upper case': { ...o, hash: hash.toUpperCase() }, 'a hash with a line feed at its end': { ...o, hash: hash + '\n' },
    'no writer': { ...o, writers: [] }, 'a writer twice': { ...o, writers: [w, w] }, 'a writer of another kind of network': { ...o, writers: [w, E.address(2)] }, 'a writer of 31 bytes': { ...o, writers: [base58(key(1).subarray(1))] }, 'a payer of 19 letters': { ...o, payer: 'a'.repeat(19) }, 'a payer with a space': { ...o, payer: 'a'.repeat(20) + ' ' }, 'a number as a payment': { ...o, paid: 5 }, 'a payment on an EVM network': { ...o, paid: `evm-local:0x${'ab'.repeat(32)}:1` }, 'a payment that is not 64 bytes long': { ...o, paid: 'solana-local:abc:1' }, 'a payment with one "1" too many in front': { ...o, paid: `solana-local:1${tx}:1` }, 'a writer with the letter 0, which base58 does not have': { ...o, writers: [w.slice(0, -1) + '0'] },
    'a type without a slash': { ...o, type: 'video' }, 'a type with an upper case letter in front of the semicolon': { ...o, type: 'Video/mp4' }, 'a type with a space at the end': { ...o, type: 'video/mp4 ' }, 'a type with a line feed at its end': { ...o, type: 'video/mp4\n' }, 'a type of 101 bytes': { ...o, type: 'a/' + 'b'.repeat(99) }, 'a type with a letter outside ASCII': { ...o, type: 'a/b;é' }, 'an empty type': { ...o, type: '' },
    'a link without an id': { ...o, links: [{ rel: 'version-of' }] }, 'a link whose id has a fourth part': { ...o, links: [{ rel: 'version-of', id: 'later-network:abc:7:1' }] }, 'a link with an upper case letter in rel': link('Version-of', 'solana:x:1'), 'a text instead of a list of links': { ...o, links: 'x' }, 'a link with a zero in front of its number': link('version-of', 'solana:x:01'), 'a link with a number above 2^53 - 1': link('version-of', 'solana:x:9007199254740992'), 'a link with a digit of another script in its number': link('version-of', 'solana:x:\u0661'), 'a link with two parts': link('version-of', 'solana:x'), 'a link that is a text': { ...o, links: ['solana:x:1'] },
    'locked without a lock': { ...rest, type: 'locked' }, 'a lock on public data': { ...o, lock }, 'null as a lock on public data': { ...o, lock: null }, 'locked with orig': { ...secret, orig: 1500 }, 'locked with desc': { ...secret, desc: '' }, 'locked with tags': { ...secret, tags: [] }, 'locked and packed': { ...secret, pack: 'zstd' }, 'another version of the lock': { ...secret, lock: { ...lock, v: 2 } }, 'n in upper case': { ...secret, lock: { ...lock, n: 'AABBCCDDEEFF00' } }, 'locked, 16 bytes': { ...secret, size: 16 }, 'locked, 1 byte in the second chunk': { ...secret, size: 1_000_001 }, 'locked, 16 bytes in the second chunk': { ...secret, size: 1_000_016 },
    'another network': { ...o, net: 'solana' }, 'a network that does not exist': { ...o, net: 'later-network' }, 'the network in upper case': { ...o, net: 'Solana-local' }, 'an empty network': { ...o, net: '' }, 'null as the network': { ...o, net: null }, 'a list as the network': { ...o, net: ['solana-local'] }, 'a name of 201 bytes': { ...o, name: 'x'.repeat(201) }, 'a payer of 101 letters': { ...o, payer: 'x'.repeat(101) }, 'a link with 31 letters in rel': link('x'.repeat(31), 'solana:x:1'), 'a link with an empty rel': link('', 'solana:x:1'), 'a link with a network of 31 letters': link('copy-of', `${'x'.repeat(31)}:x:1`), 'a link with 101 letters in the middle': link('copy-of', `solana:${'x'.repeat(101)}:1`), 'a link with nothing in the middle': link('copy-of', 'solana::1'),
    'one block too many': { ...o, piece: 4_000_000, size: 1e6 * 4294967295 + 1, orig: 1e6 * 4294967295 + 1 }, 'packed, and size is 0': { ...o, pack: 'zstd', size: 0 }, 'packed, and orig is a text': { ...o, pack: 'zstd', orig: '1501' }, 'another word in pack, and orig is larger than size': { ...o, pack: 'gzip', orig: 1501 }, 'locked, 0 bytes': { ...secret, size: 0 }, 'another word in the lock': { ...secret, lock: { ...lock, c: 'A128GCM' } }, 'null as a link': { ...o, links: [null] },
    '9 levels of objects': front('"later":{"a":{"a":{"a":{"a":{"a":{"a":{"a":{}}}}}}}}'),
  };
  show('openings that are NOT VALID', 'Each line is the JSON of an opening on solana-local, after what is wrong with it.', wrong);
  show('contents that are NOT VALID', 'Each line is the content of an opening on solana-local, as bytes, after what is wrong with it.', Object.fromEntries(Object.entries({
    'a byte order mark in front': [f.fromHex('efbbbf'), plain], 'a space in front': [' ', plain], 'a line feed at the end': [plain, '\n'], 'a zero byte at the end': [plain, '\0'], 'nothing': [''], 'a list': [`[${plain}]`], 'null': ['null'], 'a byte that is never in UTF-8': [plain.slice(0, -1), ',"later":"', f.fromHex('ff'), '"}'], 'a character above 10FFFF': [plain.slice(0, -1), ',"later":"', f.fromHex('f4908080'), '"}'], 'half a character as bytes': [plain.slice(0, -1), ',"later":"', f.fromHex('eda080'), '"}'], 'a letter in a longer form than needed': [plain.slice(0, -1), ',"later":"', f.fromHex('c1a1'), '"}'],
  }).map(([why, parts]) => [why, f.toHex(f.concat(...parts.map((p) => (typeof p === 'string' ? f.toUtf8(p) : p)))) || '-'])));

  const s = { pieces: 3, size: 1500, hash, opening: { tx, block: 5000 }, index: { count: 1, hash, from: 5112, to: 5112 } }, etx = `0x${'ab'.repeat(32)}`, v = { ...s, opening: { tx: etx, block: 5000 }, index: { count: 1, hash, txs: [{ tx: etx, block: 5112 }] } }, btx = 'ab'.repeat(32), c = { ...v, opening: { tx: btx, block: 5000 }, index: { count: 1, hash, txs: [{ tx: btx, block: 5112 }] } };
  show('closings that are right', 'Each line is the JSON of a closing, after the network and what is special about it.', {
    'solana-local, nothing special': s, 'evm-local, nothing special': v, 'bitcoin-local, nothing special': c, 'solana-local, a field "txs"': { ...s, index: { ...s.index, txs: null } }, 'evm-local, fields "from" and "to"': { ...v, index: { ...v.index, from: 'x', to: null } }, 'evm-local, fields that nobody knows': { ...v, later: null, opening: { ...v.opening, later: [true] } }, 'evm-local, block 0': { ...v, opening: { tx: etx, block: 0 } },
  });
  show('closings that are NOT VALID', 'Each line is the JSON of a closing, after the network and what is wrong with it.', {
    'solana-local, no pieces': { ...s, pieces: 0 }, 'solana-local, a text as pieces': { ...s, pieces: '3' }, 'solana-local, no hash': { ...s, hash: undefined }, 'solana-local, no opening': { ...s, opening: undefined }, 'solana-local, the opening is an ID': { ...s, opening: `solana-local:${tx}:5000` }, 'solana-local, an opening without a block': { ...s, opening: { tx } }, 'solana-local, a transaction that is not 64 bytes long': { ...s, opening: { tx: tx.slice(5), block: 1 } }, 'solana-local, no index': { ...s, index: null }, 'solana-local, count 0': { ...s, index: { ...s.index, count: 0 } }, 'solana-local, "to" below "from"': { ...s, index: { ...s.index, to: 5111 } }, 'solana-local, a text as size': { ...s, size: '1500' }, 'solana-local, no hash of the index': { ...s, index: { ...s.index, hash: undefined } }, 'evm-local, the hash of the index in upper case': { ...v, index: { ...v.index, hash: hash.toUpperCase() } }, 'evm-local, a transaction in "txs" without a block': { ...v, index: { ...v.index, txs: [{ tx: etx }] } }, 'evm-local, null in "txs"': { ...v, index: { ...v.index, txs: [null] } }, 'solana-local, no "from"': { ...s, index: { count: 1, hash, to: 5112 } }, 'solana-local, "txs" instead of "from" and "to"': { ...s, index: { count: 1, hash, txs: [{ tx, block: 5112 }] } },
    'evm-local, "txs" shorter than "count"': { ...v, index: { ...v.index, count: 2 } }, 'evm-local, "txs" longer than "count"': { ...v, index: { ...v.index, txs: [v.index.txs[0], v.index.txs[0]] } }, 'evm-local, a transaction in upper case': { ...v, opening: { tx: `0x${'AB'.repeat(32)}`, block: 1 } }, 'evm-local, a transaction without 0x': { ...v, opening: { tx: btx, block: 1 } }, 'evm-local, a block in hex': { ...v, opening: { tx: etx, block: '0x1' } }, 'bitcoin-local, a transaction with 0x': { ...c, opening: { tx: etx, block: 1 } }, 'evm-local, a space between parts': JSON.stringify(v).replace(':', ': '), 'evm-local, 9 levels': JSON.stringify(v).replace('{', '{"later":[[[[[[[[1]]]]]]]],'),
  });
  const base = JSON.stringify({ ...v, later: '' });
  say('', '[long closings]', 'A closing for evm-local. Put the letter x as often as it is said here between the two last quotation marks of "start", which are the text of the field "later".', `start: ${base}`, `right, 100000 bytes: ${100_000 - base.length}`, `NOT VALID, 100001 bytes: ${100_001 - base.length}`);

  say('', '[payments that count]', 'An item on the first network has a payment on the second one. "yes" means that the payment can prove the payer.');
  for (const [n, p] of [['solana', 'solana'], ['bnb', 'solana'], ['bitcoin', 'solana'], ['ethereum', 'solana-devnet'], ['solana', 'solana-testnet'], ['robinhood', 'solana-local'], ['xlayer', 'solana-devnet'], ['bnb-testnet', 'solana-devnet'], ['solana-devnet', 'solana'], ['evm-local', 'solana-testnet']]) say(`${n}, ${p}: ${/-/.test(n!) || p === 'solana' ? 'yes' : 'no'}`);
  say('', '[signatures]', 'After the reason there are the public key, the message and the signature. The message can be empty.');
  for (const [why, ok, k, m, sig] of signatures()) say(`${ok ? 'right' : 'wrong'}, ${why}: ${brief(f.toHex(k))} ${f.toHex(m) || '-'} ${brief(f.toHex(sig))}`);
  say('', '[folders]', 'After the reason there are the bytes of the archive.');
  for (const [why, ok, bytes] of FOLDERS) say(`${ok === null ? 'either' : ok ? 'good' : 'broken'}, ${why}: ${brief(f.toHex(bytes))}`);
  say('', '[frames]', 'After the reason there are "orig", the hash of the original and the packed bytes.');
  for (const [answer, why, orig, h, bytes] of FRAMES) say(`${answer}, ${why}: ${orig} ${h} ${brief(f.toHex(bytes))}`);
}

// ---------------------------------------------------------------- reading the text back, the way a stranger would
type Line = [name: string, value: string];
function parse(text: string): Map<string, Line[]> {
  const out = new Map<string, Line[]>();
  let part: Line[] | undefined;
  for (const line of text.split('\n')) {
    const head = /^\[(.+)\]$/.exec(line), at = line.indexOf(': ');
    if (head) { if (out.has(head[1]!)) throw new Error(`Twice: ${head[1]}`); out.set(head[1]!, (part = [])); } else if (part && at > 0) part.push([line.slice(0, at), line.slice(at + 2)]);
  }
  return out;
}
class BitcoinMock extends MockNode {
  readonly network: BitcoinNetwork = 'bitcoin-local';
  signer(): never { throw new Error('Only reads'); }
  answer(method: string, p: any[]): unknown {
    if (method === 'getblockhash') return !p[0] && this.network !== 'bitcoin-local' ? '00000000da84f2bafbbc53dee25a72ae507ff4914b867c565be350b0da8bf043' : String(p[0]).padStart(64, '0');
    if (method === 'getblockcount') return this.top();
    const e = this.entries.find((x) => x.tx === p[0] && (p[2] === undefined || Number(p[2]) === x.block));
    if (!e) throw { code: -5, message: 'No such mempool or blockchain transaction' };
    return Buffer.from(e.raw).toString('hex');
  }
  /** The simple addresses of an Esplora API, or one page for everything. */
  esplora = false; same: string | null = null;
  override page(path: string): string | Uint8Array | null {
    if (!this.esplora) return this.same;
    if (path === '/block-height/0') return String(this.answer('getblockhash', [0]));
    if (path === '/blocks/tip/height') return String(this.top());
    const [, tx, what] = /^\/tx\/([0-9a-f]{64})\/(raw|status)$/.exec(path) ?? [], e = this.entries.find((x) => x.tx === tx);
    return !e ? null : what === 'raw' ? e.raw : JSON.stringify({ confirmed: true, block_height: e.block });
  }
  /** Final is what has five more blocks above it. */
  protected override top(): number { return this.final === undefined ? 900_000_000 : this.final + 5; }
}
class BitcoinTestnetMock extends BitcoinMock { override readonly network = 'bitcoin-testnet4'; }
class TestnetMock extends EvmMock {
  override readonly network: NetworkId = 'bnb-testnet';
  override answer(method: string, p: any[]): unknown { return method === 'eth_chainId' ? '0x61' : super.answer(method, p); }
}
const reader = (await import('../src/format/reader/tar-read.mjs' as string)) as {
  NotValid: new () => Error; NotFound: new () => Error; readItem(id: string, node: string, atOnce: number): Promise<any>; readPieces(item: unknown, disk: unknown, progress: () => void): Promise<string>; whoPaid(item: object, solana?: string): Promise<string>;
  readOpening(content: Buffer, network: string): unknown; readId(text: string): unknown; readClosing(content: Buffer, network: string): unknown; readRecord(bytes: Buffer): unknown; signedBy(k: Uint8Array, m: Uint8Array, s: Uint8Array): boolean;
  badFolder(path: string): Promise<string | null>; openLock(disk: unknown, size: number, lock: object, key: Buffer): Promise<{ info: any; data(): AsyncGenerator<Uint8Array> }>; gate(orig: number, hash: string): NodeJS.ReadWriteStream; unpack(parts: () => AsyncIterable<Uint8Array>, what: { orig: number; hash: string }, to: NodeJS.WritableStream): Promise<void>; keccak(b: Uint8Array): Buffer;
};
const hex = (t: string) => Buffer.from(t === '-' ? '' : full(t), 'hex');

let doc: Map<string, Line[]>, dir = '';
const nodes: Record<string, MockNode> = {}, urls: Record<string, string> = {}, all: Record<string, MockNode['entries']> = {};
const get = (part: string) => Object.fromEntries(doc.get(part) ?? []) as Record<string, string>;
/** A node of Solana lists a transaction for each wallet in it, also when this library cannot read it. */
const wallets = new Map(Array.from({ length: 40 }, (_, n) => ed25519.getPublicKey(key(n + 1))).map((k) => [base58(k), k]));
/** What the connectors find in each transaction. They share no code with the stand-alone reader. */
async function put(network: string, tx: string, raw: string, block: number, failed = false): Promise<void> {
  const bytes = new Uint8Array(hex(raw)), add = (signer: string, record: Uint8Array | null, err = false, mentions = [signer]) => nodes[network]!.entries.push({ tx, raw: bytes, block, err, unproven: record === null, signer, mentions, record: record ?? new Uint8Array(0) });
  // Like the connectors, which let nothing through that is not proven.
  if (network === 'solana-local') { const own = inspect(bytes), t = own && own.id === tx && signedByPayer(own) ? own : null; add(t?.signer ?? 'nobody', t ? (t.data ?? new Uint8Array(0)) : null, failed, [...wallets].filter(([, key]) => Buffer.from(bytes).includes(key)).map(([address]) => address)); }
  else if (network.startsWith('bitcoin')) {
    const look = (raw: Uint8Array, id: string) => { try { const t = decodeTx(raw); return idOf(t) === id ? t : null; } catch { return null; } }, t = look(bytes, tx), from = nodes[network]!.entries;
    for (const i of t?.ins ?? []) { const e = from.find((x) => x.tx === i.tx), o = e && look(e.raw, e.tx)?.outs[i.vout]; if (o) { i.value = o.value; i.script = o.script; } }
    const found = t && readEntry(t);
    add(found ? addressOf(network as BitcoinNetwork, found.key) : 'nobody', found?.data ?? null);
  } else {
    // This library asks for no type 1, and no chain takes, another chain ID or a high s.
    const signed = `0x${full(raw)}` as any, t = parseTransaction(signed) as any, chain = network === 'bnb-testnet' ? 97 : 31337, off = keccak256(signed) !== tx || t.type === 'eip2930' || (t.chainId && t.chainId !== chain) || BigInt(t.s) > ORDER / 2n;
    add(off ? 'nobody' : await recoverTransactionAddress({ serializedTransaction: signed }), off ? null : f.fromHex((t.data ?? '0x').slice(2)));
  }
}
beforeAll(async () => {
  const made = await build();
  if (process.env.WRITE_VECTORS) await writeFile(FILE, made);
  const kept = await readFile(FILE, 'utf8');
  expect(kept === made, 'the examples are exactly what the code makes').toBe(true);
  doc = parse(kept);
  dir = await mkdtemp(join(tmpdir(), 'format-vectors-'));
  for (const node of [new SolanaMock(), new EvmMock(), new BitcoinMock(), new TestnetMock(), new BitcoinTestnetMock()]) nodes[node.network] = node;
  const paid = get('who paid');
  await put('solana-local', paid.transaction!, paid.raw!, 4000);
  for (const network of Object.keys(nodes)) {
    const part = get(`item on ${network}`);
    for (const name of ['opening', 'piece 0', 'piece 1', 'piece 2', 'index', 'closing']) {
      if (part[`${name} spends`]) await put(network, part[`${name} spends`]!, part[`${name} spends raw`]!, 1);
      if (part[`${name} raw`]) await put(network, part[`${name} transaction`]!, part[`${name} raw`]!, Number(part[`${name} block`]));
    }
    for (const [name, value] of doc.get(`chain ${network}`)!) { const [, block, state] = name.split(' '), [tx, raw] = value.split(' '); await put(network, tx!, raw!, Number(block), state === 'failed'); }
    all[network] = nodes[network]!.entries;
    urls[network] = nodes[network]!.start();
  }
});
afterAll(async () => { Object.values(nodes).forEach((n) => n.stop()); await rm(dir, { recursive: true, force: true }); });

/** Section 17 of the description, in a few lines. */
async function linkOf(id: string): Promise<string> {
  const look = async (x: string) => { const node = urls[x.split(':')[0]!]; if (!node) throw new Error('No such network'); const i = await reader.readItem(x, node, 4); return { ...i, paid: await reader.whoPaid(i, urls['solana-local']) }; };
  const mine = await look(id), { rel, id: other } = mine.opening.links[0];
  if (!['version-of', 'batch-of', 'copy-of'].includes(rel)) return 'not proven';
  const that = await look(other).catch(() => null);
  if (!that) return 'not proven';
  if (rel !== 'copy-of') return mine.paid === 'proven' && that.paid === 'proven' && mine.opening.payer === that.opening.payer ? 'proven' : 'not proven';
  const same = (['size', 'hash', 'pack'] as const).every((k) => mine.opening[k] === that.opening[k]) && mine.opening.lock?.n === that.opening.lock?.n && mine.blocks === that.blocks;
  return same && Array.from({ length: mine.blocks }, (_, n) => mine.block(n).equals(that.block(n))).every(Boolean) ? 'proven' : 'not proven';
}

test('every case gets its answer from both readers, from the text alone', async () => {
  const cases = [...doc.keys()].filter((k) => k.startsWith('case '));
  expect(cases.length).toBeGreaterThan(130);
  const count: Record<string, number> = {}, other: string[] = [];
  for (const name of cases) {
    const c = get(name), network = c.id!.split(':')[0]!, out = join(dir, name), stored = `${out}.library`, say = `${name}: ${c.why}`;
    for (const n of Object.keys(nodes)) nodes[n]!.entries = all[n]!.filter((e) => e.tx !== c.without);
    nodes[network]!.final = c.final === undefined ? undefined : Number(c.final);
    if (c.without) expect(Object.keys(nodes).some((n) => nodes[n]!.entries.length < all[n]!.length), say).toBe(true);
    const r = await runReader(c.id!, urls[network]!, out, { key: c.key ? hex(c.key) : undefined, more: ['--solana', urls['solana-local']!] }), last = r.stderr.trim().split('\n').at(-1)!;
    const answer = ['VALID', /The item is VALID/.test(last) ? 'VALID' : last, 'NOT VALID', 'NOT FOUND'][r.code];
    expect(answer, `${say} | ${last}`).toBe(c.answer!);
    count[answer!] = (count[answer!] ?? 0) + 1;
    if (c.sha256) expect(sha(new Uint8Array(await readFile(out))), say).toBe(c.sha256);
    if (c.opens) expect(r.code === 0 ? 'yes' : 'no', say).toBe(c.opens);
    if (c.folder) expect(/DO NOT UNPACK/.test(r.stdout) ? 'broken' : /names are safe/.test(r.stdout) ? 'good' : '?', say).toBe(c.folder);
    const payer = /^Payer +(.+)$/m.exec(r.stdout)?.[1] ?? '';
    if (c.payer) expect(payer === 'proven' ? 'PROVEN' : /^not (found|checked)/.test(payer) ? 'NOT FOUND' : 'NOT PROVEN', `${say} | ${payer}`).toBe(c.payer);
    if (c.link) expect(await linkOf(c.id!), say).toBe(c.link);
    let library = 'VALID', why = '';
    try {
      const { opening } = await f.rebuild(nodes[network]!.connector(), c.id!, stored);
      if (opening.pack === 'zstd') await f.unpackTo(stored, `${stored}.open`, opening.orig!, opening.hash);
    } catch (e) { why = (e as Error).message; library = e instanceof f.NotFound ? 'NOT FOUND' : e instanceof f.FormatError ? 'NOT VALID' : why; }
    if (library !== 'VALID') expect(await readFile(`${stored}.open`).catch(() => null), `${say}, left behind`).toBeNull();
    // These are only about a node that lies or lacks something. The library asks nodes that it trusts, and here its records were read before `without`.
    if (library !== c.answer && !/longer than needed|version byte 82|outside the list of accounts|does not have the transaction that the closing spends from/.test(c.why!)) other.push(`${say} | ${library}, ${why}`);
  }
  for (const n of Object.keys(nodes)) { nodes[n]!.entries = all[n]!; nodes[n]!.final = undefined; }
  expect(other, 'the library gives another answer').toEqual([]);
  expect(count).toEqual({ VALID: 85, 'NOT VALID': 83, 'NOT FOUND': 85 });
}, 600_000);

test('every case on Bitcoin gets the same answer from an Esplora API, and from a node that has a page for everything', async () => {
  const cases = [...doc.keys()].filter((k) => k.startsWith('case ') && get(k).id!.startsWith('bitcoin')), same = [...Object.values(nodes)].filter((n) => n instanceof BitcoinMock);
  expect(cases.length).toBeGreaterThan(40);
  for (const way of ['Esplora', 'page']) for (const name of way === 'page' ? cases.slice(0, 2) : cases) {
    const c = get(name), network = c.id!.split(':')[0]!, out = join(dir, `${way} ${name}`);
    for (const n of same) { n.entries = all[n.network]!.filter((e) => e.tx !== c.without); n.final = c.final === undefined ? undefined : Number(c.final); n.esplora = way === 'Esplora'; n.same = way === 'page' ? 'A page about this node' : null; }
    const r = await runReader(c.id!, urls[network]!, out, { more: ['--solana', urls['solana-local']!] });
    expect(['VALID', r.stderr, 'NOT VALID', 'NOT FOUND'][r.code], `${way}, ${name}: ${c.why} | ${r.stderr}`).toBe(c.answer!);
  }
  for (const n of same) { n.entries = all[n.network]!; n.final = undefined; n.esplora = false; n.same = null; }
}, 600_000);

test('every case on Solana gets the same answer from a node that gives no whole blocks', async () => {
  const node = nodes['solana-local']!, usual = node.answer.bind(node), cases = [...doc.keys()].filter((k) => k.startsWith('case ') && get(k).id!.startsWith('solana-local'));
  node.answer = (method, p) => { if (method === 'getBlock') throw { code: -32009, message: 'Slot was skipped, or missing in long-term storage' }; return usual(method, p); };
  try {
    for (const name of cases) {
      const c = get(name), disk = await (await import('node:fs/promises')).open(join(dir, `no blocks ${name}`), 'w+');
      node.entries = all['solana-local']!.filter((e) => e.tx !== c.without);
      const answer = await (async () => { const i = await reader.readItem(c.id!, urls['solana-local']!, 4), got = await reader.readPieces(i, disk, () => {}); return (i.opening.lock || i.opening.pack === 'none') && got !== i.opening.hash ? 'NOT VALID' : 'VALID'; })().catch((e) => (e instanceof reader.NotValid ? 'NOT VALID' : e instanceof reader.NotFound ? 'NOT FOUND' : String(e)));
      await disk.close();
      // What is packed is opened in another step.
      if (!/^packed data/.test(c.why!)) expect(answer, `${name}: ${c.why}`).toBe(c.answer!);
    }
  } finally { node.answer = usual; node.entries = all['solana-local']!; }
}, 600_000);

test('a node that is on another network, or does not say which blocks are final, leads to NOT FOUND', async () => {
  for (const network of ['bnb-testnet', 'bitcoin-testnet4']) {
    const node = nodes[network]!, id = [...doc.keys()].filter((k) => k.startsWith('case ')).map(get).find((c) => c.id!.startsWith(network) && c.answer === 'VALID')!.id!, usual = node.answer.bind(node), evm = network === 'bnb-testnet';
    expect((await reader.readItem(id, urls[network]!, 4)).network).toBe(network);
    try {
      for (const [asked, lie, why] of [[evm ? 'eth_chainId' : 'getblockhash', evm ? '0x38' : '0'.repeat(64), `not on ${network}`], [evm ? 'eth_getBlockByNumber' : 'getblockcount', evm ? null : 'unknown', 'does not say which blocks are final']] as const) {
        node.answer = (method, p) => (method === asked ? lie : usual(method, p));
        const e = await reader.readItem(id, urls[network]!, 4).catch((x) => x);
        expect(e, why).toBeInstanceOf(reader.NotFound); expect(e.message).toContain(why);
      }
    } finally { node.answer = usual; }
  }
  // The same for the node that has the payment.
  const node = nodes['solana-local']!, usual = node.answer.bind(node), item = await reader.readItem([...doc.keys()].filter((k) => k.startsWith('case ')).map(get).find((c) => c.payer === 'PROVEN')!.id!, urls['solana-local']!, 4), there = { ...item, opening: { ...item.opening, paid: item.opening.paid.replace('solana-local', 'solana-devnet') } };
  expect(await reader.whoPaid(item, urls['solana-local'])).toBe('proven');
  expect(await reader.whoPaid(there)).toBe('not checked. Give a Solana node with --solana');
  try {
    expect(await reader.whoPaid(there, urls['solana-local'])).toBe('not checked, the node is not on solana-devnet');
    node.answer = (method, p) => (method === 'getGenesisHash' ? 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG' : usual(method, p));
    expect(await reader.whoPaid(there, urls['solana-local'])).toBe('proven');
  } finally { node.answer = usual; }
});

test('a node that changes one byte, or lies about it, never leads to an answer other than NOT FOUND', async () => {
  const { open } = await import('node:fs/promises'), disk = await open(join(dir, 'changed'), 'w+');
  for (const network of ['solana-local', 'evm-local', 'bitcoin-local']) {
    const node = nodes[network]!, part = get(`item on ${network}`), url = urls[network]!, own = node.answer.bind(node);
    // A node that cannot read its own transaction any more says that it does not have it.
    node.answer = (method, params) => { try { return own(method, params); } catch { throw { code: -5, message: 'damaged' }; } };
    for (const name of ['opening', 'index', 'closing']) {
      const e = node.entries.find((x) => x.tx === part[`${name} transaction`])!, right = e.raw;
      for (let at = 0; at < right.length; at += network === 'solana-local' ? 3 : 7) {
        e.raw = right.slice();
        e.raw[at]! ^= 1 << (at % 8);
        expect(await reader.readItem(part.id!, url, 2).then(() => 'VALID', (x) => (x instanceof reader.NotFound ? 'NOT FOUND' : x.message)), `${network} ${name} byte ${at}`).toBe('NOT FOUND');
      }
      e.raw = right;
    }
    for (const name of ['piece 0', 'piece 2']) {
      const e = node.entries.find((x) => x.tx === part[`${name} transaction`])!, right = e.raw;
      for (let at = 0; at < right.length; at += 9) {
        e.raw = right.slice();
        e.raw[at]! ^= 1 << (at % 8);
        expect(await reader.readPieces(await reader.readItem(part.id!, url, 2), disk, () => {}).then(() => 'VALID', (x) => (x instanceof reader.NotFound ? 'NOT FOUND' : x.message)), `${network} ${name} byte ${at}`).toBe('NOT FOUND');
      }
      e.raw = right;
    }
    node.answer = own;
  }
  await disk.close();
}, 600_000);

test('a node that answers with nonsense never leads to an answer about the item', async () => {
  const says = (id: string, url: string) => reader.readItem(id, url, 2).then((i) => reader.readPieces(i, disk, () => {})).then(() => 'VALID', (x) => (x instanceof reader.NotFound ? 'NOT FOUND' : `${x.constructor.name} ${x.message}`)), { open } = await import('node:fs/promises'), disk = await open(join(dir, 'nonsense'), 'w+');
  const odd = [null, 5, 'x', '', true, {}, [], [null], [{}], { transaction: 5 }, { transaction: [5], slot: 'x' }, { transaction: ['AA==', 'base64'], meta: null }, { transactions: 5 }, { transactions: [null, {}, { transaction: [] }] }, { blockNumber: '0x1' }, { blockNumber: 'x', type: {} }];
  for (const network of ['solana-local', 'evm-local', 'bitcoin-local']) {
    const node = nodes[network]!, part = get(`item on ${network}`), own = node.answer.bind(node), methods = new Set<string>();
    node.answer = (method, params) => { methods.add(method); return own(method, params); };
    expect(await says(part.id!, urls[network]!)).toBe('VALID');
    for (const method of methods) for (const wrong of odd) {
      node.answer = (m, params) => (m === method ? wrong : own(m, params));
      const got = await says(part.id!, urls[network]!);
      // Some of these are only asked for when the first way gives nothing.
      if (got !== 'VALID') expect(got, `${network} ${method} ${JSON.stringify(wrong)}`).toBe('NOT FOUND');
    }
    if (network === 'evm-local') for (const tx of [part['closing transaction'], part['opening transaction'], part['piece 1 transaction']]) for (const field of Object.keys(own('eth_getTransactionByHash', [tx]) as object)) for (const wrong of [undefined, null, 'x', {}, '0x']) {
      node.answer = (m, params) => { const t = own(m, params) as any; return m === 'eth_getTransactionByHash' && params[0] === tx ? { ...t, [field]: wrong } : t; };
      const got = await says(part.id!, urls[network]!);
      if (got !== 'VALID') expect(got, `${field} ${JSON.stringify(wrong)}`).toBe('NOT FOUND');
    }
    node.answer = own;
  }
  await disk.close();
  for (const wrong of ['<html>', '5', 'null', '{"block_height":{}}', '']) {
    const server = Bun.serve({ port: 0, fetch: (r) => new Response(/block-height/.test(r.url) ? '0'.repeat(64) : wrong) }), r = await runReader(get('item on bitcoin-local').id!, `http://127.0.0.1:${server.port}`, join(dir, 'nonsense-out'));
    server.stop(true);
    expect(r.code, r.stderr).toBe(3);
  }
}, 600_000);

const verdict = (work: () => unknown): string => { try { work(); return 'right'; } catch (e) { return e instanceof reader.NotValid || (e instanceof f.FormatError && !(e instanceof f.NotFound)) ? 'NOT VALID' : `error: ${(e as Error).message}`; } };
describe('without a chain, both readers', () => {
  test('openings, contents and closings', () => {
    for (const [title, answer, least] of [['openings that are right', 'right', 24], ['openings that are NOT VALID', 'NOT VALID', 70]] as const) {
      const list = doc.get(title)!;
      expect(list.length).toBeGreaterThanOrEqual(least);
      for (const [why, json] of list) { expect(verdict(() => reader.readOpening(Buffer.from(json), 'solana-local')), why).toBe(answer); expect(verdict(() => f.decodeOpening(f.toUtf8(json), 'solana-local')), `library, ${why}`).toBe(answer); }
    }
    for (const [why, bytes] of doc.get('contents that are NOT VALID')!) { expect(verdict(() => reader.readOpening(hex(bytes), 'solana-local')), why).toBe('NOT VALID'); expect(verdict(() => f.decodeOpening(new Uint8Array(hex(bytes)), 'solana-local')), `library, ${why}`).toBe('NOT VALID'); }
    for (const [title, answer] of [['closings that are right', 'right'], ['closings that are NOT VALID', 'NOT VALID']] as const) for (const [why, json] of doc.get(title)!) {
      const network = why.split(',')[0] as NetworkId;
      expect(verdict(() => reader.readClosing(Buffer.from(json), network)), why).toBe(answer); expect(verdict(() => f.decodeClosing(f.toUtf8(json), network)), `library, ${why}`).toBe(answer);
    }
    const [, right, wrong] = doc.get('long closings')!, start = get('long closings').start!;
    for (const [name, n] of [right!, wrong!]) {
      const json = start.slice(0, -2) + 'x'.repeat(Number(n)) + '"}';
      expect(json.length).toBe(Number(/(\d+) bytes/.exec(name)![1]));
      expect(verdict(() => reader.readClosing(Buffer.from(json), 'evm-local'))).toBe(name.split(',')[0]!); expect(verdict(() => f.decodeClosing(f.toUtf8(json), 'evm-local'))).toBe(name.split(',')[0]!);
    }
  });
  test('wallets and item IDs', () => {
    const o = JSON.parse(doc.get('openings that are right')![0]![1]);
    for (const [name, value] of doc.get('wallets')!) {
      const [ok, network] = name.split(', ') as [string, NetworkId], opening = { ...o, writers: [value] }, answer = ok === 'yes' ? 'right' : 'NOT VALID';
      expect(verdict(() => reader.readOpening(Buffer.from(JSON.stringify(opening)), network)), name).toBe(answer); expect(verdict(() => f.decodeOpening(f.encodeJson(opening), network)), `library, ${name}`).toBe(answer);
    }
    for (const [name, value] of doc.get('item IDs')!) { expect(reader.readId(value) !== null, name).toBe(name.startsWith('yes')); expect(verdict(() => f.parseId(value)), `library, ${name}`).toBe(name.startsWith('yes') ? 'right' : 'NOT VALID'); }
  });
  test('bytes that are not a record', () => { for (const [why, bytes] of doc.get('bytes that are not a record')!) { expect(f.decodeRecord(new Uint8Array(hex(bytes))), why).toBeNull(); expect(reader.readRecord(hex(bytes)), why).toBeNull(); } });
  test('payments that count', async () => {
    const { paid } = JSON.parse(get('item on solana-local')['opening JSON']!), [, tx, slot] = paid.split(':');
    for (const [pair, yes] of doc.get('payments that count')!) { const [network, on] = pair.split(', '); expect(/^NOT PROVEN, the payment is on/.test(await reader.whoPaid({ id: '', network, opening: { paid: `${on}:${tx}:${slot}` } })), pair).toBe(yes === 'no'); }
  });
  test('signatures', () => { for (const [name, value] of doc.get('signatures')!) { const [k, m, s] = value.split(' ').map(hex); expect(reader.signedBy(k!, m!, s!), name).toBe(name.startsWith('right')); } });
  test('folders', async () => {
    const list = doc.get('folders')!, path = join(dir, 'folder');
    expect(list.length).toBe(FOLDERS.length);
    for (const [name, value] of list) {
      const whole = new Uint8Array(hex(value)), right = name.startsWith('either') ? ['good', 'broken'] : [name.split(',')[0]!];
      await writeFile(path, whole);
      const why = await reader.badFolder(path), library = await f.checkFolder(f.bytesSource(whole)).then(() => 'good', (e) => (e instanceof f.FormatError ? 'broken' : e.message));
      expect(right, `${name} | ${why}`).toContain(why === null ? 'good' : 'broken');
      expect(right, `library, ${name}`).toContain(library);
    }
  });
  test('frames', async () => {
    for (const [name, value] of doc.get('frames')!) {
      const [orig, hash, bytes] = value.split(' ') as [string, string, string], from = join(dir, 'frame'), to = join(dir, 'frame-out');
      await writeFile(from, hex(bytes));
      const said = (e: unknown) => (e instanceof reader.NotValid ? 'NOT VALID' : e instanceof reader.NotFound || e instanceof f.NotFound ? 'NOT FOUND' : e instanceof f.FormatError ? 'NOT VALID' : `error: ${(e as Error).message}`);
      const alone = await reader.unpack(async function* () { yield hex(bytes); }, { orig: Number(orig), hash }, createWriteStream(to)).then(() => 'right', said), library = await f.unpackTo(from, to, Number(orig), hash).then(() => 'right', said);
      if (bytes.length < 400) expect(await reader.unpack(async function* () { for (const b of hex(bytes)) yield new Uint8Array([b]); }, { orig: Number(orig), hash }, createWriteStream(to)).then(() => 'right', said), `${name}, one byte at a time`).toBe(alone);
      for (const got of [alone, library]) expect(name.startsWith('either') ? ['right', 'NOT FOUND'] : [name.split(',')[0]!], `${name} | ${alone}, ${library}`).toContain(got);
    }
  });
});

test('insides of a lock, both readers', async () => {
  const { open } = await import('node:fs/promises'), { pipeline } = await import('node:stream/promises'), path = join(dir, 'inside'), to = join(dir, 'inside-out'), lock = { c: 'A256GCM', v: 1, n: '07'.repeat(7) } as const;
  const [, ...long] = doc.get('long insides')!, start = get('long insides').start!, small = f.toHex(f.toUtf8('small data'));
  for (const [title, right] of [['insides that open', 'yes'], ['insides that do not open', 'no'], ['long insides', '']] as const) for (const [why, value] of title !== 'long insides' ? doc.get(title)! : long.map(([name, n]): Line => [name, `${small} ${start.slice(0, -2)}${'x'.repeat(Number(n))}"}`])) {
    const cut = value.indexOf(' '), json = f.toUtf8(value.slice(cut + 1)), c = createCipheriv('aes-256-gcm', key(6), Buffer.concat([Buffer.alloc(7, 7), Buffer.from([0, 0, 0, 0, 1])]));
    c.setAAD(Buffer.from('TAR-LOCK-1'));
    const sealed = Buffer.concat([c.update(Buffer.concat([u32(json.length), json, hex(value.slice(0, cut))])), c.final(), c.getAuthTag()]);
    await writeFile(path, sealed);
    const disk = await open(path, 'r'), whole = async (parts: AsyncIterable<Uint8Array>) => { const all: Uint8Array[] = []; for await (const p of parts) all.push(p.slice()); return f.concat(...all); };
    const alone = await (async () => { const { info, data: parts } = await reader.openLock(disk, sealed.length, lock, Buffer.from(key(6))); if (info.pack === 'zstd') await reader.unpack(parts, info, createWriteStream(to)); else await pipeline(parts(), reader.gate(info.orig, info.hash), createWriteStream(to)); return sha(new Uint8Array(await readFile(to))) === info.hash ? 'yes' : 'wrong bytes'; })().catch((e) => (e instanceof reader.NotValid || e instanceof reader.NotFound ? 'no' : `error: ${e.message}`));
    await disk.close();
    const library = await (async () => { const u = await f.unlock(f.bytesSource(new Uint8Array(sealed)), key(6), lock), bytes = await whole(u.data()); if (u.info.pack === 'zstd') { await writeFile(path, bytes); await f.unpackTo(path, to, u.info.orig, u.info.hash); } return 'yes'; })().catch((e) => (e instanceof f.FormatError ? 'no' : `error: ${e.message}`));
    if (!right) expect(json.length).toBe(Number(/(\d+) bytes/.exec(why)![1]));
    const answer = right || (why.startsWith('opens') ? 'yes' : 'no');
    expect(alone, why).toBe(answer);
    expect(library, `library, ${why}`).toBe(answer);
  }
});
test('packed and locked examples open with ordinary tools', () => {
  const packed = get('packed'), text = Buffer.from(Bun.zstdDecompressSync(hex(packed.stored!)));
  expect(text.length).toBe(Number(packed.size));
  expect(sha(text)).toBe(packed.sha256!);
  for (const name of ['locked', 'locked, with its size hidden']) {
    const part = get(name), stored = hex(part.stored!), d = createDecipheriv('aes-256-gcm', Buffer.from(part.key!, 'hex'), Buffer.from(part['nonce of chunk 0, the last']!, 'hex'));
    d.setAAD(Buffer.from('TAR-LOCK-1'));
    d.setAuthTag(stored.subarray(-16));
    const open = Buffer.concat([d.update(stored.subarray(0, -16)), d.final()]), length = open.readUInt32LE(0), info = JSON.parse(open.toString('utf8', 4, 4 + length));
    expect(JSON.stringify(info)).toBe(part['inside JSON']!);
    expect(sha(open.subarray(4 + length, open.length - (info.pad ?? 0)))).toBe(get('data').sha256!);
  }
});
test('the description names every network with its identity, and every part of the examples', async () => {
  const text = await readFile(new URL('../src/format/reader/format.txt', import.meta.url).pathname, 'utf8');
  for (const [name, { chain }] of Object.entries(f.NETWORKS)) expect(text.split('\n').some((l) => (chain ? new RegExp(`^  ${name} .* ${chain}$`).test(l) : l.includes(name))), name).toBe(true);
  for (const part of doc.keys()) expect(text.includes(`[${part}]`) || /^(case|chain|item on) /.test(part), part).toBe(true);
});
test('the hash of the EVM networks, compared with another library', () => {
  for (const n of [0, 1, 135, 136, 137, 271, 272, 1000]) expect(reader.keccak(Buffer.from(counting(n))).toString('hex')).toBe(keccak256(counting(n)).slice(2));
});
