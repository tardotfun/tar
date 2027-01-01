import { createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, open, rename, stat, type FileHandle } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { parseId, pathSource, readFolder } from '../format';
import { hashOf, isNotes, room } from './data';
import { readKey } from './key';
import { network, nodesOf } from './networks';
import { badFolder, gate, NotFound, openLock, readItem, readPieces, unpack, type Item } from './reader';
import { ask, count, many, plain, progress, say, Stop, table } from './say';
import { temporary } from './temporary';
import { exists, readSecret } from './wallets';

export interface ReadChoices { nodes: Map<string, string[]>; key?: string; to?: string }

async function* whole(disk: FileHandle, size: number): AsyncGenerator<Uint8Array> {
  for (let at = 0; at < size;) {
    const part = new Uint8Array(Math.min(1 << 20, size - at)), { bytesRead } = await disk.read(part, 0, part.length, at);
    if (!bytesRead) throw new Error('The disk gave back less than was written');
    at += bytesRead;
    yield part.subarray(0, bytesRead);
  }
}
const askKey = async (path?: string): Promise<Uint8Array> => readKey(path !== undefined ? await readSecret(path, 'locked') : (await ask('This data is locked. Its key: ')) ?? (() => { throw new Stop('Locked data needs its key'); })());

/** Asks one node after the other until one gives everything. What is proven to be wrong is wrong on all of them. */
async function fetchItem(id: string, ch: ReadChoices, work: string): Promise<{ item: Item; disk: FileHandle }> {
  let place;
  try { place = parseId(id); } catch { throw new Stop('This is not a full ID. It looks like  network:transaction:number'); }
  const n = network(place.network), nodes = nodesOf(n, ch.nodes.get(n.id) ?? [], false).all;
  let last: Error = new NotFound('No node has it');
  for (const [i, node] of nodes.entries()) {
    const disk = await open(join(work, `stored-${i}`), 'wx+', 0o600);
    try {
      progress(n.id, 'looking for it');
      const item = await readItem(id, node, 4);
      await room(join(work, 'x'), item.opening.size);
      const hash = await readPieces(item, disk, (done, all) => progress(n.id, `${count(done)} of ${many(all, 'piece')}`));
      if (item.opening.pack === 'none' && hash !== item.opening.hash) throw new Stop('NOT VALID. The hash is wrong', 2);
      return { item, disk };
    } catch (e) {
      await disk.close();
      if (!(e instanceof NotFound)) throw e;
      last = e;
      if (i + 1 < nodes.length) say(`A node did not have all of it, so the next one is asked. ${plain(e.message)}`);
    } finally { progress(n.id, null); }
  }
  throw last;
}
/** The original goes through `to`, and it ends well only when its hash is right. `on` is where it is written, and it must fit there: a few packed bytes can hold any size, and only the inside of a lock names it. */
async function original({ item, disk }: { item: Item; disk: FileHandle }, key: Uint8Array | null, to: () => Writable, on?: string): Promise<{ type: string; desc?: string; orig: number; hash: string }> {
  const { opening } = item, { size } = opening;
  let inside: { type: string; pack: string; orig: number; hash: string; desc?: string } = { type: opening.type, pack: opening.pack, orig: opening.orig ?? size, hash: opening.hash, desc: opening.desc }, data = () => whole(disk, size);
  if (opening.lock) {
    const opened = await openLock(disk, size, opening.lock, key!).catch((e: Error) => { throw new Stop(`The item is VALID, and this key does not open it. ${e.message}`); });
    inside = opened.info;
    data = () => opened.data();
  }
  if (on !== undefined) await room(on, inside.orig);
  if (inside.pack === 'zstd') await unpack(data, inside, to());
  else await pipeline(Readable.from(data(), { objectMode: false }), gate(inside.orig, inside.hash), to());
  return inside;
}
/** A name from the chain, as one name in a folder and nothing else. */
export function safeName(name: string): string {
  const s = plain(name).replace(/[/\\:*?"<>|]/g, '_').replace(/^[.\s]+|[.\s]+$/g, '');
  const cut = Buffer.from(s).subarray(0, 200).toString().replace(/\uFFFD+$/, '');
  // Under its own name this would be taken for the notes of a save.
  if (isNotes(cut)) return `${cut}_`;
  return /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(cut) ? `_${cut}` : cut || 'data';
}

export async function read(id: string, ch: ReadChoices): Promise<void> {
  if (!ch.to) throw new Stop('Say where the data goes with --to <folder>');
  await mkdir(ch.to, { recursive: true });
  const work = temporary.add(await mkdtemp(join(resolve(ch.to), '.tarfun-'))), got = await fetchItem(id, ch, work), { opening: o } = got.item;
  try {
    const out = join(resolve(ch.to), safeName(o.name));
    if (await exists(out)) throw new Stop(`There is already something at ${out}`);
    const key = o.lock ? await askKey(ch.key) : null, part = join(work, 'original');
    const inside = await original(got, key, () => createWriteStream(part, { mode: o.lock ? 0o600 : 0o644 }), part);
    if (inside.type === 'folder') {
      const bad = await badFolder(part);
      if (bad) throw new Stop(`The item is VALID, and its folder is not safe to unpack, so nothing was written: ${bad}`);
      await room(part, inside.orig);
      await unfold(part, join(work, 'folder'), o.lock ? 0o700 : 0o755);
      await rename(join(work, 'folder'), out);
    } else await rename(part, out);
    table([['Name', o.name || 'none'], ['Type', inside.type], ['Description', inside.desc], ['Tags', o.tags?.join(', ')], ['Size', `${count(inside.orig)} bytes`], ['SHA-256', inside.hash], ['Written by', o.writers[0]], ['Name given', o.by]]);
    for (const l of o.links ?? []) table([['Claims to be', `${l.rel} ${l.id}`]]);
    say(`\nVALID. Every block and the hash of the original are right.\nIt is in ${out}`);
  } finally { await got.disk.close(); temporary.clear(); }
}
async function unfold(tar: string, to: string, mode: number): Promise<void> {
  const source = await pathSource(tar);
  try {
    await mkdir(to, { mode });
    for await (const { path, folder, at, size } of readFolder(source)) {
      if (path.split('/').some(isNotes)) throw new Stop(`The item is VALID, and its folder holds ${plain(path)}. That looks like the notes of a save, so nothing was written. The program tar-read.mjs gives you the folder as one tar archive`);
      const own = join(to, path);
      await mkdir(folder ? own : dirname(own), { recursive: true });
      if (folder) continue;
      const out = await open(own, 'wx');
      try { for (let done = 0; done < size; done += 1 << 20) await out.writeFile(await source.read(at + done, Math.min(1 << 20, size - done))); } finally { await out.close(); }
    }
  } finally { await source.close(); }
}

/** Reads all of it from the chain and compares it with what is here. */
export async function check(id: string, data: string, ch: ReadChoices): Promise<void> {
  const given = await stat(data).catch(() => null);
  if (!given) throw new Stop(`There is nothing at ${data}`);
  const work = temporary.add(await mkdtemp(`${resolve(data)}.tarfun-`));
  try {
    const got = await fetchItem(id, ch, work), { lock } = got.item.opening;
    try {
      const inside = await original(got, lock ? await askKey(ch.key) : null, () => new Writable({ write(_part, _encoding, next) { next(); } }));
      if ((inside.type === 'folder') !== given.isDirectory()) throw new Stop(`The item is VALID, and it is ${inside.type === 'folder' ? 'a folder' : 'no folder'}, other than ${data}`);
      if (await hashOf(data) !== inside.hash) throw new Stop(`The item is VALID, and ${data} is something else`);
      say(`VALID. The chain holds all data in ${data}, ${count(inside.orig)} bytes.`);
    } finally { await got.disk.close(); }
  } finally { temporary.clear(); }
}
