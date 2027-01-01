import { createHash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { copyFile, open, readdir, readFile, rename, rm, stat, statfs, type FileHandle } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { isType, lock, makeFolder, measure, pathSource, prepare, type Draft, type FolderEntry, type Source } from '../format';
import { count, Stop } from './say';
import { holdsKey, KEY_BYTES } from './wallets';

export interface Words { name?: string; type?: string; desc?: string; tags?: string[] }
export interface Ready {
  /** Everything of the opening except the wallet and the piece length of one network. */
  draft: Omit<Draft, 'payer'>;
  blocks: Uint8Array;
  /** Only when it was locked just now. It is nowhere else. */
  key?: Uint8Array;
  /** What the person gave, for showing. */
  real: { type: string; size: number; parts?: number; left: string[]; /** What looks like a key in it. */ keys: string[] };
}

/** One open handle at a time, because a folder can hold more than a system lets a program open. */
class Lazy {
  private held: { path: string; handle: FileHandle } | null = null;
  source(path: string, size: number): Source {
    return { size, read: async (at, length) => {
      if (this.held?.path !== path) { await this.close(); this.held = { path, handle: await open(path, 'r') }; }
      const out = new Uint8Array(length), { bytesRead } = await this.held.handle.read(out, 0, length, at);
      if (bytesRead !== length) throw new Stop(`${path} became shorter while it was read`);
      return out;
    } };
  }
  async close(): Promise<void> { await this.held?.handle.close(); this.held = null; }
}
/**
 * The notes of this tool about a save. Only the tool itself may make them, so they are never saved with a folder and never written out of one that was read.
 * Some systems see no difference between large and small letters, and some drop dots and spaces at the end or signs that nobody can see. On some a colon ends
 * the name, and on others it is a letter like any other, so the ending counts in front of each one and at the end.
 */
export const isNotes = (name: string): boolean => /\.tarfun[. ]*(:|$)/.test(name.normalize('NFKC').replace(/[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, '').toLowerCase());
/** What a system puts there by itself, and the notes about an earlier save. */
const skipped = (name: string): boolean => name === '.DS_Store' || name === 'Thumbs.db' || name === 'desktop.ini' || isNotes(name);
/** `empty`: a folder with nothing in it that is saved. */
async function* walk(top: string, at = ''): AsyncGenerator<{ path: string; link: boolean; empty?: boolean }, boolean> {
  let some = false;
  for (const e of await readdir(join(top, at), { withFileTypes: true })) {
    const path = at ? `${at}/${e.name}` : e.name, inside = e.isDirectory() && !skipped(e.name);
    if (inside && !(yield* walk(top, path))) yield { path, link: false, empty: true };
    if (!inside) yield { path, link: !e.isFile() };
    some ||= inside || !skipped(e.name);
  }
  return some;
}
/** The folder as one tar without owners and times, and what such a tar leaves out. */
async function folderOf(from: string): Promise<{ tar: { size: number; bytes(): AsyncIterable<Uint8Array> }; parts: number; left: string[]; names: string[]; close(): Promise<void> }> {
  const entries: FolderEntry[] = [], left: string[] = [], names: string[] = [], starts: string[] = [], lazy = new Lazy();
  for await (const { path, link, empty } of walk(from)) {
    if (empty) { left.push(`${path}/ because it is empty`); continue; }
    if (skipped(basename(path))) { left.push(path); continue; }
    if (link) throw new Stop(`${join(from, path)} is a link or a device, which cannot be saved. Take it out first`);
    const { size, mode } = await stat(join(from, path));
    if (process.platform !== 'win32' && mode & 0o111) starts.push(path);
    names.push(path);
    entries.push({ path: path.normalize('NFC'), data: lazy.source(join(from, path), size) });
  }
  if (!entries.length) throw new Stop(`There is nothing in ${from}`);
  if (starts.length) left.unshift(`the mark that ${starts[0]}${starts.length > 1 ? ` and ${starts.length - 1} more` : ''} can be started as a program`);
  return { tar: makeFolder(entries), parts: entries.length, left, names, close: () => lazy.close() };
}
/** More names than that would hide the rest of what is said. */
const NAMES = 20;
export const withKey = (found: string[]): string => `${found.slice(0, NAMES).join(', ')}${found.length > NAMES ? ` and ${found.length - NAMES} more` : ''} ${found.length > 1 ? 'hold' : 'holds'} what looks like a key`;
/** Looks for keys before anything is copied. What was saved with a key in it can never be taken back, so it goes on only when the person wants that. */
type Keys = (paths: string[]) => Promise<string[]>;
const keysIn = (wanted: boolean): Keys => async (paths) => {
  const found: string[] = [];
  for (const path of paths) if ((await stat(path)).size <= KEY_BYTES && holdsKey(await readFile(path, 'utf8'))) found.push(path);
  if (!found.length || wanted) return found;
  throw new Stop(`Nothing was paid. ${withKey(found)}. Put the key in another place first, or add --with-keys to save it too`);
};
async function folderTo(from: string, to: string, keys: Keys): Promise<{ parts: number; left: string[]; keys: string[] }> {
  const { tar, parts, left, names, close } = await folderOf(from), found = await keys(names.map((name) => join(from, name))), out = await open(to, 'wx', 0o600);
  try {
    await room(to, tar.size);
    for await (const part of tar.bytes()) await out.writeFile(part);
  } finally { await out.close(); await close(); }
  return { parts, left, keys: found };
}
/** The hash that this data has now, as an opening names it. */
export async function hashOf(data: string): Promise<string> {
  const all = createHash('sha256');
  if ((await stat(data)).isDirectory()) {
    const { tar, close } = await folderOf(data);
    try { for await (const part of tar.bytes()) all.update(part); } finally { await close(); }
  } else for await (const part of createReadStream(data, { highWaterMark: 1 << 20 })) all.update(part as Uint8Array);
  return all.digest('hex');
}
export async function room(at: string, bytes: number): Promise<void> {
  const { bavail, bsize } = await statfs(dirname(resolve(at)));
  if (bytes > bavail * bsize) throw new Stop(`This needs ${count(bytes)} bytes on the disk beside the data, and ${count(bavail * bsize)} are free`);
}

/**
 * Makes the bytes that go on the chain, in `work`/stored. They are a copy of their own, so that a save can go on even when the data changes or is gone,
 * and they are made once: locking or packing again would give other bytes.
 */
export async function makeReady(data: string, work: string, words: Words, locked: boolean, withKeys: boolean): Promise<Ready> {
  const given = await stat(data).catch(() => null);
  if (!given) throw new Stop(`There is nothing at ${data}`);
  if (!given.isDirectory() && !given.isFile()) throw new Stop(`There is no data at ${data}`);
  const plain = join(work, 'plain'), packed = join(work, 'packed'), stored = join(work, 'stored');
  for (const path of [plain, packed, stored]) await rm(path, { force: true });
  let parts: number | undefined, left: string[] = [], keys: string[] = [], type = words.type;
  if (given.isDirectory()) { ({ parts, left, keys } = await folderTo(data, plain, keysIn(withKeys))); if (type !== undefined && type !== 'folder') throw new Stop('The type of a folder is always folder'); type = 'folder'; }
  else {
    if (!given.size) throw new Stop(`${data} is empty`);
    keys = await keysIn(withKeys)([data]);
    await room(plain, given.size);
    await copyFile(data, plain, constants.COPYFILE_FICLONE);
    if (type === 'folder') throw new Stop(`${data} is no folder, so its type cannot be folder`);
    type ??= Bun.file(data).type.replace(/;charset=utf-8$/, '') || 'application/octet-stream';
  }
  if (!isType(type) || type === 'locked' || type === 'callout') throw new Stop(`${type.slice(0, 100)} is no media type. Write it like image/png`);
  const size = (await stat(plain)).size, real = { type, size, parts, left, keys };
  const p = await prepare(plain, packed), body = p.pack === 'zstd' ? packed : plain;
  const name = (words.name ?? (locked ? '' : basename(resolve(data)))).normalize('NFC');
  if (!locked) {
    await rename(body, stored);
    for (const path of [plain, packed]) await rm(path, { force: true });
    return { draft: { size: p.size, hash: p.hash, orig: p.orig, pack: p.pack, type, name, desc: words.desc, tags: words.tags }, blocks: p.blocks, real };
  }
  if (words.tags) throw new Stop('Tags are public, also those of locked data. Save it without --tag');
  const source = await pathSource(body), out = await open(stored, 'wx', 0o600);
  let inside;
  try {
    inside = await lock({ data: source, type, desc: words.desc, packed: p.pack === 'zstd' ? { orig: p.orig, hash: p.hash } : undefined });
    await room(stored, inside.size);
    for await (const chunk of inside.chunks()) await out.writeFile(chunk);
  } finally { await source.close(); await out.close(); }
  for (const path of [plain, packed]) await rm(path, { force: true });
  const made = await pathSource(stored);
  try {
    const m = await measure(made);
    return { draft: { size: m.size, hash: m.hash, pack: 'none', type: 'locked', name, lock: inside.lock }, blocks: m.blocks, key: inside.key, real };
  } finally { await made.close(); }
}

