// The stand-alone reader, used from here. It believes no node: every record proves itself, and the answer is VALID, NOT VALID or NOT FOUND.
import type { FileHandle } from 'node:fs/promises';
import type { Transform, Writable } from 'node:stream';
import type { LockedInfo, Opening } from '../format';
// @ts-ignore: a plain program without types
import * as program from '../format/reader/tar-read.mjs';

export interface Item { id: string; network: string; opening: Opening; pieces: number; blocks: number; block(n: number): Uint8Array }
export const { readItem, readPieces, openLock, unpack, gate, badFolder, whoPaid } = program as unknown as {
  readItem(id: string, node: string, atOnce: number): Promise<Item>;
  readPieces(item: Item, disk: FileHandle, progress: (done: number, all: number) => void): Promise<string>;
  openLock(disk: FileHandle, size: number, lock: Opening['lock'], key: Uint8Array): Promise<{ info: LockedInfo; data(): AsyncGenerator<Uint8Array> }>;
  unpack(parts: () => AsyncIterable<Uint8Array>, of: { orig: number; hash: string }, to: Writable): Promise<void>;
  gate(orig: number, hash: string): Transform;
  badFolder(path: string): Promise<string | null>;
  whoPaid(item: Item, solanaNode?: string): Promise<string>;
};
export const NotValid = program.NotValid as new (message: string) => Error;
export const NotFound = program.NotFound as new (message: string) => Error;
