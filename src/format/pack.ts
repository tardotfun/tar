// Needs a disk, so it does not run in a browser. zstd comes with the runtime.
import { createHash } from 'node:crypto';
import { open, rm } from 'node:fs/promises';
import { Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import * as zlib from 'node:zlib';
import { FormatError, type Source } from './bytes';
import type { Pack } from './opening';
import { NotFound } from './rebuild';
import { measure, pathSource, ShortRead, type Measured } from './stream';

/** 8 MiB, the window every zstd program must be able to open. */
export const WINDOW_LOG = 23;
const C = zlib.constants;
const STEP = 1 << 20;

class TooBig extends FormatError {}
/** Read step by step at exact places. A stream that ends too early would look like damaged data, and that is an answer about the item. */
async function* steps(source: Source): AsyncGenerator<Uint8Array> { for (let at = 0; at < source.size; at += STEP) yield await source.read(at, Math.min(STEP, source.size - at)); }
/** The last step of a pipeline: writes to the disk, one part after the other. By hand, because in Bun 1.3.9 a write stream that was full sometimes never goes on. */
const onDisk = (path: string) => async (parts: AsyncIterable<Uint8Array>): Promise<void> => {
  const out = await open(path, 'w');
  try { for await (const part of parts) for (let at = 0; at < part.length;) at += (await out.write(part, at, part.length - at)).bytesWritten; } finally { await out.close(); }
};
const counted = (most: number, seen?: (chunk: Uint8Array) => void) => {
  let total = 0;
  const t = new Transform({
    transform(chunk, _enc, next) {
      total += chunk.length;
      if (total > most) return next(new TooBig(`More than ${most} bytes came out`));
      seen?.(chunk);
      next(null, chunk);
    },
  });
  return Object.assign(t, { total: () => total });
};

/** Packs into `to` in one stream and stops as soon as more than `most` bytes come out. Null when it did. */
export async function packTo(from: string, to: string, most: number, level: number, size: number): Promise<number | null> {
  const count = counted(most);
  const zstd = zlib.createZstdCompress({
    // The format does not allow zstd's own checksum. The SHA-256 in the opening covers the data.
    params: { [C.ZSTD_c_compressionLevel]: level, [C.ZSTD_c_windowLog]: WINDOW_LOG, [C.ZSTD_c_checksumFlag]: 0 },
    pledgedSrcSize: size,
  } as zlib.ZstdOptions);
  const source = await pathSource(from);
  try {
    await pipeline(steps(source), zstd, count, onDisk(to));
    return count.total();
  } catch (e) {
    await rm(to, { force: true });
    if (e instanceof TooBig) return null;
    throw e;
  } finally { await source.close(); }
}

/**
 * Passes packed data through and stops when something is wrong that everybody can see from the outside of the frame: it is exactly one frame with
 * nothing before or after it, the five lowest bits of its descriptor are 0 (no dictionary, no checksum, nothing reserved), the window is at most
 * 8 MiB, the content size is `orig` if there is one, and no block is too long. Decoders do not agree about these, so they are never asked.
 */
export async function* oneFrame(parts: AsyncIterable<Uint8Array>, orig: number): AsyncGenerator<Uint8Array> {
  const bad = (why: string): never => { throw new FormatError(`The packed data ${why}`); };
  let held = Buffer.alloc(0) as Buffer, skip = 0, step: 'head' | 'block' | 'end' = 'head', most = 0;
  for await (const part of parts) {
    held = Buffer.concat([held, part]);
    while (held.length) {
      const gone = Math.min(skip, held.length);
      held = held.subarray(gone);
      skip -= gone;
      if (skip || !held.length) break;
      if (step === 'end') bad('has something after its frame');
      if (step === 'head') {
        if (held.length < 4) break;
        if (held.readUInt32LE() !== 0xfd2fb528) bad('does not begin with a zstd frame');
        if (held.length < 6) break;
        const mark = held[4]!, single = (mark >> 5) & 1, length = [single, 2, 4, 8][mark >> 6]!, at = 6 - single;
        if (mark & 31) bad('needs a dictionary, has a checksum, or has a bit that is not used');
        if (held.length < at + length) break;
        const content = length === 8 ? held.readBigUInt64LE(at) : length ? BigInt(held.readUIntLE(at, length) + (length === 2 ? 256 : 0)) : null;
        if (content !== null && content !== BigInt(orig)) bad('says another size than the opening');
        const window = single ? orig : 2 ** (10 + (held[5]! >> 3)) * (1 + (held[5]! & 7) / 8);
        if (window > 2 ** WINDOW_LOG) bad('needs too much memory');
        most = Math.min(window, 1 << 17);
        skip = at + length;
        step = 'block';
      } else {
        if (held.length < 3) break;
        const head = held.readUIntLE(0, 3), kind = (head >> 1) & 3, size = head >> 3;
        if (kind === 3 || size > most) bad('has a block that is not allowed');
        skip = 3 + (kind === 1 ? 1 : size);
        if (head & 1) step = 'end';
      }
    }
    yield part;
  }
  if (step !== 'end' || skip) bad('is cut off');
}

/**
 * Never writes more than `orig` bytes, and fails unless exactly `orig` bytes with the right hash come out.
 * A frame that is wrong from the outside is not valid. When only the inside does not work it is NotFound: programs do not agree about damaged
 * insides, so another one may still get the right bytes.
 */
export async function unpackTo(from: string, to: string | Writable, orig: number, hash: string): Promise<void> {
  const all = createHash('sha256'), count = counted(orig, (chunk) => all.update(chunk));
  const zstd = zlib.createZstdDecompress({ params: { [C.ZSTD_d_windowLogMax]: WINDOW_LOG } });
  const source = await pathSource(from);
  try {
    await pipeline(steps(source), (parts) => oneFrame(parts, orig), zstd, count, typeof to === 'string' ? onDisk(to) : to);
    if (count.total() !== orig) throw new NotFound(`${count.total()} bytes came out, the opening says ${orig}`);
    if (all.digest('hex') !== hash) throw new NotFound('What came out does not have the hash of the original');
  } catch (e) {
    if (typeof to === 'string') await rm(to, { force: true });
    // What the disk says is not about the item.
    if ((e as NodeJS.ErrnoException).syscall || e instanceof ShortRead || (e instanceof FormatError && !(e instanceof TooBig))) throw e;
    // The decoder can stop before the whole frame was looked at.
    for await (const _ of oneFrame(steps(source), orig));
    throw new NotFound(`The packed data cannot be opened here: ${(e as Error).message}`);
  } finally { await source.close(); }
}

export interface Prepared {
  /** Where the stored bytes are: `from` itself, or `packed` when packing was worth it. */
  path: string;
  pack: Pack;
  orig: number;
  /** For the opening: hash of the original. For locked data the original here is the locked bytes, which is what the format asks for. */
  hash: string;
  size: number;
  blocks: Uint8Array;
}
/** Measures public data and packs it when that saves at least 5%. Pass `locked` for locked data, which is never packed. */
export async function prepare(from: string, packed: string, options: { locked?: boolean; level?: number } = {}): Promise<Prepared> {
  const measured = async (path: string): Promise<Measured> => {
    const data = await pathSource(path);
    try { return await measure(data); } finally { await data.close(); }
  };
  const original = await measured(from);
  const plain: Prepared = { path: from, pack: 'none', orig: original.size, ...original };
  if (options.locked) return plain;
  const most = Math.floor((original.size * 19) / 20);
  if (most < 1) return plain;
  const level = options.level ?? (original.size <= 16_000_000 ? 19 : 9);
  if ((await packTo(from, packed, most, level, original.size)) === null) return plain;
  // What cannot be unpacked again is never paid for.
  try { await unpackTo(packed, new Writable({ write(_chunk, _enc, next) { next(); } }), original.size, original.hash); } catch (e) {
    if (!(e instanceof FormatError)) throw e;
    await rm(packed, { force: true });
    return plain;
  }
  const stored = await measured(packed);
  return { path: packed, pack: 'zstd', orig: original.size, hash: original.hash, size: stored.size, blocks: stored.blocks };
}
