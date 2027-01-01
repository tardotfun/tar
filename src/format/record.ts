import type { RecordBytes } from '../connector';
import { FormatError, view } from './bytes';

export const HEADER = 25;
export const VERSION = 1;
/** 5 is reserved. A version 1 reader passes over it. */
export const KIND = { opening: 1, piece: 2, index: 3, closing: 4 } as const;
export type Kind = (typeof KIND)[keyof typeof KIND];
export const MAX_ORDER = 0xffffffff;

export interface Decoded { kind: Kind; item: Uint8Array; order: number; content: Uint8Array }

export function writeHeader(into: Uint8Array, kind: Kind, item: Uint8Array, order: number): void {
  if (item.length !== 16) throw new FormatError('An item number is 16 bytes');
  if (!Number.isInteger(order) || order < 0 || order > MAX_ORDER) throw new FormatError('Order number out of range');
  into[0] = 0x54; into[1] = 0x41; into[2] = 0x52; into[3] = VERSION; into[4] = kind;
  into.set(item, 5);
  view(into).setUint32(21, order, true);
}
export function encodeRecord(kind: Kind, item: Uint8Array, order: number, content: Uint8Array): RecordBytes {
  const bytes = new Uint8Array(HEADER + content.length);
  writeHeader(bytes, kind, item, order);
  bytes.set(content, HEADER);
  return { kind, order, bytes };
}
/** Null for anything that is not a version 1 record. The content is a view, not a copy. */
export function decodeRecord(bytes: Uint8Array): Decoded | null {
  if (bytes.length < HEADER || bytes[0] !== 0x54 || bytes[1] !== 0x41 || bytes[2] !== 0x52 || bytes[3] !== VERSION) return null;
  const kind = bytes[4]!;
  if (kind < 1 || kind > 4) return null;
  return { kind: kind as Kind, item: bytes.slice(5, 21), order: view(bytes).getUint32(21, true), content: bytes.subarray(HEADER) };
}
export const newItemNumber = (): Uint8Array => crypto.getRandomValues(new Uint8Array(16));
