// A folder as one plain tar. Runs in a browser too.
// Layout: POSIX ustar, with a pax header only for long names, names outside ASCII and sizes above 8 GiB.
// Nothing about the computer goes in: no owner, no group, no times.
import { concat, FormatError, fromUtf8, toUtf8, type Source } from './bytes';

const SECTOR = 512, MAX_NAMES = 1_000_000, MAX_LEVELS = 64, MAX_NAME = 765, MAX_PAX = 65_536, OCTAL_SIZE = 8 ** 11;
const fail = (why: string): never => { throw new FormatError(why); };

/** A path that stays inside the folder on every kind of computer. Returns the reason when it does not. */
export function badPath(path: string): string | null {
  if (!path.isWellFormed()) return 'is not valid text';
  if (new TextEncoder().encode(path).length > 4096) return 'is longer than 4,096 bytes';
  if (/[\u0000-\u001f\u007f]/.test(path)) return 'has a control character';
  if (path.includes('\\')) return 'has a backslash';
  if (/^[A-Za-z]:/.test(path)) return 'starts with a drive letter';
  const parts = path.split('/');
  // Without these two limits the work on one path grows with the square of its length: many levels, or many accents on one letter.
  if (parts.length > MAX_LEVELS) return `has more than ${MAX_LEVELS} levels`;
  for (const part of parts) {
    if (part === '' || part === '.' || part === '..') return 'does not stay inside the folder';
    // 255 UTF-16 units, the longest name that common disks take, are never more than 765 bytes.
    if (part.length > 255 && new TextEncoder().encode(part).length > MAX_NAME) return `has a name longer than ${MAX_NAME} bytes`;
  }
  return null;
}
const put = (h: Uint8Array, at: number, text: string) => h.set(toUtf8(text), at);
const octal = (n: number, width: number) => n.toString(8).padStart(width - 1, '0');

function header(name: string, prefix: string, size: number, type: string): Uint8Array {
  const h = new Uint8Array(SECTOR);
  put(h, 0, name); put(h, 100, type === '5' ? '0000755' : '0000644'); put(h, 108, '0000000'); put(h, 116, '0000000');
  put(h, 124, octal(size >= OCTAL_SIZE ? 0 : size, 12)); put(h, 136, octal(0, 12)); put(h, 148, '        '); put(h, 156, type);
  put(h, 257, 'ustar'); put(h, 263, '00'); put(h, 345, prefix);
  put(h, 148, octal(h.reduce((a, b) => a + b, 0), 7) + '\0 ');
  return h;
}
const padding = (size: number) => new Uint8Array((SECTOR - (size % SECTOR)) % SECTOR);
function entry(path: string, size: number, type: '0' | '5'): Uint8Array {
  const full = type === '5' ? path + '/' : path, pax: Record<string, string> = {};
  let name = full, prefix = '';
  if (!/^[ -~]*$/.test(full) || full.length > 100) {
    const cut = /^[ -~]*$/.test(full) && full.length <= 256 ? full.slice(0, 156).lastIndexOf('/', Math.min(155, full.length - 2)) : -1;
    if (cut > 0 && full.length - cut - 1 <= 100) { prefix = full.slice(0, cut); name = full.slice(cut + 1); }
    else { pax.path = full; name = type === '5' ? 'long/' : 'long'; }
  }
  if (size >= OCTAL_SIZE) pax.size = String(size);
  const parts: Uint8Array[] = [];
  if (Object.keys(pax).length) {
    const body = concat(...Object.entries(pax).map(([k, v]) => {
      const rest = toUtf8(` ${k}=${v}\n`);
      let n = rest.length + 1;
      while (String(n).length + rest.length !== n) n = String(n).length + rest.length;
      return concat(toUtf8(String(n)), rest);
    }));
    parts.push(header('pax', '', body.length, 'x'), body, padding(body.length));
  }
  parts.push(header(name, prefix, size, type));
  return concat(...parts);
}

export interface FolderEntry { path: string; data: Source }
export interface FolderTar { size: number; bytes(): AsyncGenerator<Uint8Array> }
/** Sorted by path, so the same folder always gives the same bytes. Empty folders are not kept. */
export function makeFolder(entries: FolderEntry[]): FolderTar {
  if (!entries.length) fail('The folder is empty');
  if (entries.length > MAX_NAMES) fail('Too many names in one folder');
  const sorted = [...entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)), names = new Names();
  for (const e of sorted) names.add(e.path, false);
  const size = sorted.reduce((n, e) => n + entry(e.path, e.data.size, '0').length + e.data.size + padding(e.data.size).length, 2 * SECTOR);
  return {
    size,
    async *bytes() {
      for (const { path, data } of sorted) {
        yield entry(path, data.size, '0');
        for (let at = 0; at < data.size; at += 1 << 20) yield await data.read(at, Math.min(1 << 20, data.size - at));
        if (data.size % SECTOR) yield padding(data.size);
      }
      yield new Uint8Array(2 * SECTOR);
    },
  };
}

/** Two paths that give the same text here would land on each other on some computers. */
const landing = (path: string): string => path.normalize('NFC').toLowerCase().toUpperCase().normalize('NFC');
/** Refuses a path that is there twice, once as data and once as a folder, or that differs from another only in case or in how an accent is written. */
class Names {
  /** `between` is a folder that is only named inside a longer path. */
  private all = new Map<string, 'data' | 'folder' | 'between'>();
  add(path: string, isFolder: boolean): void {
    const why = badPath(path);
    if (why) fail(`A path in the folder ${why}`);
    const key = landing(path), had = this.all.get(key);
    if (had && !(had === 'between' && isFolder)) fail('Two paths in the folder are the same');
    this.all.set(key, isFolder ? 'folder' : 'data');
    for (let end = key.lastIndexOf('/'); end > 0; end = key.lastIndexOf('/', end - 1)) {
      const above = key.slice(0, end), is = this.all.get(above);
      if (is === 'data') fail('A path in the folder goes through something that is not a folder');
      if (is) break;
      this.all.set(above, 'between');
    }
    if (this.all.size > 2 * MAX_NAMES) fail('Too many names in one folder');
  }
}

export interface FolderPart { path: string; folder: boolean; at: number; size: number }
/** Reads only the headers. Throws on anything but plain data and folders inside the folder: links, devices, `..`, absolute paths, doubles, owners. */
export async function* readFolder(tar: Source): AsyncGenerator<FolderPart> {
  if (tar.size % SECTOR) fail('Not a whole tar');
  const names = new Names();
  let at = 0, entries = 0, pax: { path?: string; size?: number } | null = null;
  for (;;) {
    if (at + SECTOR > tar.size) fail('The tar has no end');
    const h = await tar.read(at, SECTOR);
    if (h.every((b) => b === 0)) break;
    const text = (from: number, length: number) => { const part = h.subarray(from, from + length), end = part.indexOf(0); return fromUtf8(end < 0 ? part : part.subarray(0, end)); };
    const number = (from: number, length: number) => { const t = text(from, length).replace(/^ +| +$/g, ''); return /^[0-7]+$/.test(t) ? parseInt(t, 8) : fail('A number in the tar is not plain'); };
    let sum = 0;
    for (let i = 0; i < SECTOR; i++) sum += i >= 148 && i < 156 ? 32 : h[i]!;
    if (text(257, 6) !== 'ustar' || text(263, 2) !== '00' || number(148, 8) !== sum) fail('A header in the tar is damaged or not ustar');
    if (text(265, 32) || text(297, 32) || number(108, 8) || number(116, 8)) fail('The tar names an owner');
    const type = text(156, 1), listed = number(124, 12);
    at += SECTOR;
    if (type === 'x') {
      if (pax || listed > MAX_PAX || at + listed > tar.size) fail('An extra header in the tar is wrong');
      pax = readPax(await tar.read(at, listed));
      at += listed + padding(listed).length;
      continue;
    }
    if (type !== '0' && type !== '5') fail('The tar holds something other than data and folders');
    // Without a name, a prefix alone would look like a folder.
    const joined = () => { const prefix = text(345, 155), name = text(0, 100) || fail('A name in the tar is empty'); return (prefix ? `${prefix}/` : '') + name; };
    const full = pax?.path ?? joined(), size = pax?.size ?? listed, folder = type === '5';
    pax = null;
    if (folder !== full.endsWith('/') || (folder && size)) fail('A folder in the tar is written wrongly');
    if (at + size > tar.size) fail('A size in the tar is wrong');
    if (++entries > MAX_NAMES) fail('Too many names in one folder');
    const path = folder ? full.slice(0, -1) : full;
    names.add(path, folder);
    yield { path, folder, at, size };
    at += size + padding(size).length;
  }
  if (pax) fail('An extra header in the tar is wrong');
  for (; at < tar.size; at += 1 << 20) if ((await tar.read(at, Math.min(1 << 20, tar.size - at))).some((b) => b !== 0)) fail('There is something after the end of the tar');
}
function readPax(body: Uint8Array): { path?: string; size?: number } {
  const out: { path?: string; size?: number } = {};
  for (let at = 0; at < body.length;) {
    const space = body.indexOf(32, at), digits = fromUtf8(body.subarray(at, Math.max(at, space))), length = Number(digits);
    if (space < 0 || !/^[1-9][0-9]*$/.test(digits) || !Number.isSafeInteger(length) || length < 5 || at + length > body.length || body[at + length - 1] !== 10) fail('An extra header in the tar is wrong');
    const [, key, value] = /^([a-z]+)=([^\0]*)$/s.exec(fromUtf8(body.subarray(space + 1, at + length - 1))) ?? [];
    if (key === 'path' && out.path === undefined && value) out.path = value;
    else if (key === 'size' && out.size === undefined && /^[1-9][0-9]{0,15}$/.test(value ?? '')) out.size = Number(value);
    else fail('An extra header in the tar is not allowed');
    at += length;
  }
  return out;
}
/** For an upload of type folder, before it is paid for. */
export async function checkFolder(tar: Source): Promise<{ entries: number }> {
  let entries = 0;
  for await (const _ of readFolder(tar)) entries++;
  if (!entries) fail('The folder is empty');
  return { entries };
}
