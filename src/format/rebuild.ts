// Reads one copy back through a connector and checks all of it. The stand-alone program in reader/ does the same without this library.
// It believes what the connector says about who signed and what a transaction holds. The stand-alone program proves that too.
import { createHash } from 'node:crypto';
import { open, rm } from 'node:fs/promises';
import type { Connector } from '../connector';
import { BLOCK, concat, FormatError, sameBytes, toHex } from './bytes';
import { base58Bytes, family, parseId } from './id';
import { blockCount, checkOrder, decodeIndex, indexLength, type Index } from './indexing';
import { checkPair, decodeClosing, decodeOpening, pieceCount, sameWallet, type Closing, type Opening } from './opening';
import { decodeRecord, KIND, type Decoded } from './record';
import { pathSource } from './stream';

/** This program could not get the data from this node. Another node or another program may. Every other FormatError means that the item is not valid, for everyone. */
export class NotFound extends FormatError {}
const fail = (why: string): never => { throw new FormatError(why); };
const missing = (why: string): never => { throw new NotFound(why); };
export interface Rebuilt { item: Uint8Array; opening: Opening; closing: Closing; index: Index }
type Read = { bytes: Uint8Array; signer: string; block: number; tx: string };

export const MAX_CHOICES = 64;
/** On Solana one place can hold several records that all pass. A hash decides between them. Same bytes count once. */
class Candidates {
  private readonly all = new Map<number, Uint8Array[]>();
  add(n: number, content: Uint8Array): void {
    const list = this.all.get(n) ?? [];
    if (list.length <= MAX_CHOICES && !list.some((x) => sameBytes(x, content))) this.all.set(n, [...list, content.slice()]);
  }
  has(n: number): boolean { return this.all.has(n); }
  /** The one choice for the numbers `from` to `to` that `right` accepts. */
  choose(from: number, to: number, what: string, right: (parts: Uint8Array[]) => boolean): Uint8Array[] {
    const lists = Array.from({ length: to - from + 1 }, (_, i) => this.all.get(from + i) ?? missing(`${what}: number ${from + i} is missing`));
    const choices = lists.reduce((a, l) => Math.min(a * l.length, MAX_CHOICES + 1), 1);
    if (choices > MAX_CHOICES) missing(`${what}: too many records claim the same place`);
    for (let c = 0; c < choices; c++) {
      let rest = c;
      const parts = lists.map((l) => { const part = l[rest % l.length]!; rest = Math.floor(rest / l.length); return part; });
      if (right(parts)) return parts;
    }
    return missing(`${what}: no record here gives the right hash`);
  }
}

/** Everything except the pieces: what the item is, checked. */
export async function readHead(c: Connector, id: string): Promise<Rebuilt> {
  const place = parseId(id);
  if (place.network !== c.network) missing('This item is on another network');
  const get = async (tx: string, block: number, kind: number): Promise<{ r: Decoded; read: Read }> => {
    const read = (await c.read(tx, block)) ?? missing(`Transaction ${tx} is missing or failed, or holds no record`);
    if (read.block !== block) missing(`Transaction ${tx} is not in block ${block}`);
    const r = decodeRecord(read.bytes) ?? missing(`Transaction ${tx} holds no record`);
    return r.kind !== kind || (kind !== KIND.index && r.order !== 0) ? fail(`Transaction ${tx} does not hold the expected record`) : { r, read };
  };
  // Everything else is in the same block or below it, by the rules for the order. Chains on one computer have nobody to ask.
  if (!place.network.endsWith('-local') && place.block > (await c.height()) - (family(c.network) === 'bitcoin' ? 5 : 0)) missing('This item is not final yet. Read it again in a while');
  const last = await get(place.tx, place.block, KIND.closing);
  const closing = decodeClosing(last.r.content, c.network);
  if (closing.opening.block > place.block) fail('The closing is in an earlier block than the opening');
  const first = await get(closing.opening.tx, closing.opening.block, KIND.opening), opening = decodeOpening(first.r.content, c.network), item = last.r.item;
  checkPair({ item: first.r.item, signer: first.read.signer, content: opening }, { item, signer: last.read.signer, content: closing });
  checkOrder(c.network, opening, closing, place.block);

  const { index } = closing, length = indexLength(c.network, opening), main = opening.writers[0]!, sizeOf = (n: number) => Math.min(opening.piece, length - n * opening.piece);
  const matches = (parts: Uint8Array[]) => toHex(createHash('sha256').update(concat(...parts)).digest()) === index.hash;
  let parts: Uint8Array[] = [], from: number;
  if ('txs' in index) {
    from = Infinity;
    for (const [n, p] of index.txs.entries()) {
      const { r, read } = await get(p.tx, p.block, KIND.index);
      if (r.order !== n || !sameBytes(r.item, item) || !sameWallet(read.signer, main) || r.content.length !== sizeOf(n)) fail(`Index record ${n} is not what the closing says`);
      parts.push(r.content);
      from = Math.min(from, p.block);
    }
    if (!matches(parts)) fail('The hash of the index is wrong');
  } else {
    ({ from } = index);
    // The length is not asked for here. Bytes that have the right hash and another length are a fault of the writer, and `decodeIndex` says so.
    const found = new Candidates();
    for await (const read of c.history!(main, index.from, index.to)) {
      const r = decodeRecord(read.bytes);
      if (r?.kind === KIND.index && r.order < index.count && sameBytes(r.item, item) && sameWallet(read.signer, main) && read.block >= index.from && read.block <= index.to) found.add(r.order, r.content);
    }
    parts = found.choose(0, index.count - 1, 'The index', matches);
  }
  return { item, opening, closing, index: decodeIndex(concat(...parts), c.network, opening, from) };
}

export interface RebuildOptions {
  /** Give up on anything larger, before a single piece is read. */
  maxSize?: number;
  atOnce?: number;
  signal?: AbortSignal;
  onProgress?(pieces: number, total: number): void;
}
/** Writes the stored bytes to `to` and checks every block. Unpack or unlock them afterwards. */
export async function rebuild(c: Connector, id: string, to: string, { maxSize = Infinity, atOnce = 8, signal, onProgress }: RebuildOptions = {}): Promise<Rebuilt> {
  const head = await readHead(c, id), { item, opening, index } = head, { size, piece, writers } = opening, count = pieceCount(opening), { slots } = index;
  if (size > maxSize) missing(`The item is ${size} bytes, the limit here is ${maxSize}`);
  const out = await open(to, 'wx+');
  let done = 0, ok = false;
  try {
    /** False when this is not piece n of this item. */
    const fits = (r: Decoded | null, read: Read): r is Decoded => r !== null && r.kind === KIND.piece && r.order < count && sameBytes(r.item, item)
      && r.content.length === Math.min(piece, size - r.order * piece) && writers.some((w) => sameWallet(w, read.signer))
      && (!slots || (read.block === slots.of(r.order) && sameBytes(base58Bytes(read.tx, 64)!.subarray(0, 8), slots.id(r.order))));
    const put = async (bytes: Uint8Array, at: number) => { await out.write(bytes, 0, bytes.length, at); };
    /** Every record that a wallet of this item wrote between two slots and that is a piece the index names. */
    const named = async function* (from: number, end: number): AsyncGenerator<Decoded> {
      for (const w of writers) for await (const read of c.history!(w, from, end)) { const r = decodeRecord(read.bytes); if (sameWallet(w, read.signer) && fits(r, read)) yield r; }
    };
    /** Pieces that more than one record claims. Rare, and only ever made on purpose. */
    const doubled = new Set<number>();
    if (index.piece) {
      let next = 0;
      const work = async () => {
        while (next < count) {
          signal?.throwIfAborted();
          const n = next++, p = index.piece!(n), read = (await c.read(p.tx, p.block)) ?? missing(`Piece ${n} is missing`), r = decodeRecord(read.bytes) ?? missing(`Piece ${n} is missing`);
          if (read.block !== p.block) missing(`Piece ${n} is not in block ${p.block}`);
          if (!fits(r, read) || r.order !== n) return fail(`Piece ${n} is not what the index says`);
          await put(r.content, n * piece);
          done++;
          onProgress?.(done, count);
        }
      };
      const all = await Promise.allSettled(Array.from({ length: atOnce }, () => work().catch((e) => { next = count; throw e; })));
      for (const r of all) if (r.status === 'rejected') throw r.reason;
    } else {
      const have = new Uint8Array(count);
      for await (const r of named(slots!.from, slots!.to)) {
        signal?.throwIfAborted();
        if (have[r.order]) {
          const kept = new Uint8Array(r.content.length);
          await out.read(kept, 0, kept.length, r.order * piece);
          if (!sameBytes(kept, r.content)) doubled.add(r.order);
          continue;
        }
        have[r.order] = 1;
        done++;
        await put(r.content, r.order * piece);
        onProgress?.(done, count);
      }
      if (done !== count) missing(`${count - done} pieces are missing`);
    }
    const data = await pathSource(to), all = createHash('sha256');
    try {
      for (let b = 0; b < blockCount(size); b++) {
        const start = b * BLOCK, length = Math.min(BLOCK, size - start), right = (x: Uint8Array) => sameBytes(createHash('sha256').update(x).digest(), index.blocks.subarray(32 * b, 32 * b + 32));
        let block = await data.read(start, length);
        const first = Math.floor(start / piece), last = Math.floor((start + length - 1) / piece), twice = Array.from({ length: last - first + 1 }, (_, i) => first + i).filter((n) => doubled.has(n));
        if (twice.length) {
          // The hash of this block picks the records for this block. The next block picks again for a piece that reaches into both.
          const found = new Candidates();
          for (let n = first; n <= last; n++) if (!doubled.has(n)) found.add(n, await data.read(n * piece, Math.min(piece, size - n * piece)));
          for (const slot of new Set(twice.map((n) => slots!.of(n)))) for await (const r of named(slot, slot)) if (doubled.has(r.order) && r.order >= first && r.order <= last) found.add(r.order, r.content);
          const from = start - first * piece;
          block = concat(...found.choose(first, last, `Block ${b}`, (parts) => right(concat(...parts).subarray(from, from + length)))).slice(from, from + length);
          await put(block, start);
        } else if (!right(block)) (slots ? missing : fail)(`Block ${b} is wrong`);
        all.update(block);
      }
    } finally { await data.close(); }
    if (opening.pack === 'none' && all.digest('hex') !== opening.hash) fail('The hash is wrong');
    ok = true;
    return head;
  } finally {
    await out.close();
    if (!ok) await rm(to, { force: true });
  }
}
