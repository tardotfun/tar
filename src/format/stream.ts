// Reads and hashes stored bytes that are on disk, so it does not run in a browser.
import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import type { RecordBytes } from '../connector';
import { BLOCK, FormatError, sameBytes, type Source } from './bytes';
import { checkOpening, openingRecord, pieceCount, type Opening } from './opening';
import { HEADER, KIND, writeHeader } from './record';

/** About this computer, not about the data. */
export class ShortRead extends Error {}
export async function pathSource(path: string): Promise<Source & { close(): Promise<void> }> {
  const handle = await open(path, 'r');
  const { size } = await handle.stat();
  return {
    size,
    async read(at, length) {
      const out = new Uint8Array(length);
      for (let done = 0; done < length;) {
        const { bytesRead } = await handle.read(out, done, length - done, at + done);
        if (!bytesRead) throw new ShortRead('The disk gave back less than was written');
        done += bytesRead;
      }
      return out;
    },
    close: () => handle.close(),
  };
}

export interface Measured {
  size: number;
  /** SHA-256 of everything, lowercase hex. */
  hash: string;
  /** 32 bytes for each block, joined: 640 KB for 20 GB. */
  blocks: Uint8Array;
}
export async function measure(data: Source): Promise<Measured> {
  if (data.size < 1) throw new FormatError('There is no data');
  const all = createHash('sha256'), blocks = new Uint8Array(32 * Math.ceil(data.size / BLOCK));
  for (let n = 0; n * BLOCK < data.size; n++) {
    const block = await data.read(n * BLOCK, Math.min(BLOCK, data.size - n * BLOCK));
    all.update(block);
    blocks.set(createHash('sha256').update(block).digest(), 32 * n);
  }
  return { size: data.size, hash: all.digest('hex'), blocks };
}

export interface DataRecords {
  item: Uint8Array;
  opening: Opening;
  /** The stored bytes, exactly as measured. */
  data: Source;
  /** From `measure`. Each block is checked again before any of it is sent, so nobody pays to write damaged data. */
  blocks: Uint8Array;
  /** Where to begin: 0 is the opening, n is piece n - 1. */
  from?: number;
  /** Records to leave out, usually `(kind, order) => copy.has(kind, order)`. */
  skip?(kind: number, order: number): boolean;
}
/** The opening, then every piece, in order. The index and the closing come later, from CopyIndex. Every record has its own buffer. */
export async function* dataRecords({ item, opening: given, data, blocks, from = 0, skip = () => false }: DataRecords): AsyncGenerator<RecordBytes> {
  const opening = checkOpening(given), { size, piece } = opening, count = pieceCount(opening);
  if (data.size !== size || blocks.length !== 32 * Math.ceil(size / BLOCK)) throw new FormatError('The data does not match the opening');
  if (!Number.isInteger(from) || from < 0) throw new FormatError('Not a place to begin');
  if (from === 0 && !skip(KIND.opening, 0)) yield openingRecord(item, opening);

  let held = -1, block = new Uint8Array(0) as Uint8Array;
  for (let n = Math.max(0, from - 1); n < count; n++) {
    if (skip(KIND.piece, n)) continue;
    const start = n * piece, end = Math.min(size, start + piece), bytes = new Uint8Array(HEADER + end - start);
    writeHeader(bytes, KIND.piece, item, n);
    for (let at = start; at < end;) {
      const b = Math.floor(at / BLOCK), base = b * BLOCK;
      if (b !== held) {
        block = await data.read(base, Math.min(BLOCK, size - base));
        if (!sameBytes(createHash('sha256').update(block).digest(), blocks.subarray(32 * b, 32 * b + 32))) throw new FormatError(`Block ${b} changed after it was measured`);
        held = b;
      }
      const part = block.subarray(at - base, Math.min(end - base, BLOCK));
      bytes.set(part, HEADER + at - start);
      at += part.length;
    }
    yield { kind: KIND.piece, order: n, bytes };
  }
}
