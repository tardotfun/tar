// The lock, version 1. Runs in a browser: WebCrypto and nothing else.
import { concat, decodeJson, encodeJson, FormatError, fromHex, isCount, isHash, isType, sameBytes, toHex, toUtf8, utf8Length, view, type Source } from './bytes';
import { Sha256 } from './sha256';

export const CHUNK = 999_984;
export const SEAL = 16;
const LOCKED_CHUNK = CHUNK + SEAL, MAX_INFO = 16_384;
const EXTRA = toUtf8('TAR-LOCK-1') as Uint8Array<ArrayBuffer>;
const fail = (why: string): never => { throw new FormatError(why); };

/** What only the holder of the key can see. */
export interface LockedInfo { type: string; pack: 'none' | 'zstd'; orig: number; hash: string; desc?: string; /** Zero bytes after the data, thrown away when opening. */ pad?: number }
export interface LockParameters { c: 'A256GCM'; v: 1; n: string }
export interface Locked {
  /** 32 bytes. Show it to the person, never send it anywhere. */
  key: Uint8Array;
  lock: LockParameters;
  /** Stored bytes, known before the first chunk. */
  size: number;
  count: number;
  /** The locked chunks in order, each one exactly one block. Can begin again at any chunk after a dropped connection. */
  chunks(from?: number): AsyncGenerator<Uint8Array>;
}
export interface LockInput {
  data: Source;
  type: string;
  desc?: string;
  /** Only when `data` is already packed with zstd: size and hash of what it was before. */
  packed?: { orig: number; hash: string };
  /** Rounds the stored size up by less than 1%, or to the next KB when small, so it no longer tells which data this is. Off by default. */
  hideSize?: boolean;
  onProgress?(done: number, total: number): void;
}

const nonce = (prefix: Uint8Array, n: number, last: boolean): Uint8Array<ArrayBuffer> => {
  const out = new Uint8Array(12);
  out.set(prefix);
  view(out).setUint32(7, n);
  out[11] = last ? 1 : 0;
  return out;
};
const digest = async (b: Uint8Array): Promise<Uint8Array> => new Uint8Array(await crypto.subtle.digest('SHA-256', b as Uint8Array<ArrayBuffer>));

function checkInfo(v: LockedInfo | Record<string, unknown>): LockedInfo {
  const i = v as LockedInfo;
  if (!isType(i.type) || i.type === 'locked' || (i.pack !== 'none' && i.pack !== 'zstd') || !isCount(i.orig, 1) || !isHash(i.hash)) fail('The inside of the lock is not complete');
  if (i.desc !== undefined && (typeof i.desc !== 'string' || !i.desc.isWellFormed() || utf8Length(i.desc) > 1500)) fail('The description is too long');
  if (i.pad !== undefined && !isCount(i.pad)) fail('The inside of the lock is not complete');
  return { type: i.type, pack: i.pack, orig: i.orig, hash: i.hash, ...(i.desc === undefined ? {} : { desc: i.desc }), ...(i.pad === undefined ? {} : { pad: i.pad }) };
}

/** Reads the data twice: once to hash it, because the hash goes in front, and once to lock it. The key and nonce are new every time. */
export const lock = (input: LockInput): Promise<Locked> => lockWith(input, crypto.getRandomValues(new Uint8Array(32)), crypto.getRandomValues(new Uint8Array(7)));

/** Only for the published examples. Using one key and nonce for two different items breaks the lock completely. */
export async function lockWith({ data, type, desc, packed, hideSize, onProgress }: LockInput, key: Uint8Array, prefix: Uint8Array): Promise<Locked> {
  if (data.size < 1) fail('There is no data');
  if (key.length !== 32 || prefix.length !== 7) fail('Wrong key or nonce length');
  let pad: number | undefined;
  const info = (hash: string): Uint8Array => {
    const json = encodeJson(checkInfo({ type, pack: packed ? 'zstd' : 'none', orig: packed?.orig ?? data.size, hash, desc, pad } as LockedInfo));
    const out = new Uint8Array(4 + json.length);
    view(out).setUint32(0, json.length, true);
    out.set(json, 4);
    return out;
  };
  // The hash always has 64 letters, so the length is known before the hash is.
  const nothing = '0'.repeat(64);
  if (hideSize) {
    const least = info(nothing).length + data.size, step = Math.max(1024, 2 ** (Math.floor(Math.log2(least)) - 7));
    // `pad` is written in the front, so its own digits count too. Try each number of digits, then the next step.
    for (let whole = Math.ceil(least / step) * step, digits = 1, found = false; !found; ) {
      pad = 10 ** (digits - 1);
      pad = whole - info(nothing).length - data.size;
      found = pad >= 0 && String(pad).length === digits;
      if (!found && ++digits > 16) { digits = 1; whole += step; }
    }
  }
  let front = info(nothing);
  const inside = front.length + data.size, plain = inside + (pad ?? 0), count = Math.ceil(plain / CHUNK);
  if (count > 0xffffffff) fail('Too much data for one lock');

  const read = async (n: number): Promise<Uint8Array> => {
    const start = n * CHUNK, end = Math.min(plain, start + CHUNK), from = Math.max(0, start - front.length), to = Math.min(end, inside) - front.length;
    const body = to > from ? await data.read(from, to - from) : new Uint8Array(0);
    return concat(n ? new Uint8Array(0) : front, body, new Uint8Array(end - Math.max(start, Math.min(end, inside))));
  };
  const seen = new Uint8Array(32 * count), all = new Sha256();
  for (let n = 0; n < count; n++) {
    const chunk = await read(n);
    if (!packed) all.update(chunk.subarray(n ? 0 : front.length, Math.max(0, inside - n * CHUNK)));
    if (n) seen.set(await digest(chunk), 32 * n);
    onProgress?.(n + 1, 2 * count);
  }
  front = info(packed ? packed.hash : toHex(all.digest()));
  seen.set(await digest(await read(0)));

  const secret = await crypto.subtle.importKey('raw', key as Uint8Array<ArrayBuffer>, 'AES-GCM', false, ['encrypt']);
  return {
    key, lock: { c: 'A256GCM', v: 1, n: toHex(prefix) }, size: plain + SEAL * count, count,
    async *chunks(from = 0) {
      for (let n = from; n < count; n++) {
        const chunk = await read(n);
        // One nonce must never lock two different texts, so changed data stops here, before it is locked.
        if (!sameBytes(await digest(chunk), seen.subarray(32 * n, 32 * n + 32))) fail('The data changed while it was being locked');
        const iv = nonce(prefix, n, n === count - 1);
        yield new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: EXTRA, tagLength: 128 }, secret, chunk as Uint8Array<ArrayBuffer>));
        onProgress?.(count + n + 1, 2 * count);
      }
    },
  };
}

export interface Unlocked {
  info: LockedInfo;
  /** Bytes after the lock is open. Still packed when `info.pack` is zstd. */
  size: number;
  /** The data from `at`, in order. Trust it only when the last part has come: from 0 with nothing packed, the hash is checked too. */
  data(at?: number): AsyncGenerator<Uint8Array>;
}
/** Fails on a wrong key, and on any chunk that was changed, moved or left out. */
export async function unlock(stored: Source, key: Uint8Array, lock: LockParameters): Promise<Unlocked> {
  if (lock.c !== 'A256GCM' || lock.v !== 1 || !/^[0-9a-f]{14}$/.test(lock.n)) fail('Unknown lock');
  if (key.length !== 32) fail('A key is 32 bytes');
  const prefix = fromHex(lock.n), count = Math.ceil(stored.size / LOCKED_CHUNK), last = stored.size - (count - 1) * LOCKED_CHUNK;
  if (count < 1 || last <= SEAL) fail('No locked data has this size');
  const secret = await crypto.subtle.importKey('raw', key as Uint8Array<ArrayBuffer>, 'AES-GCM', false, ['decrypt']);
  const open = async (n: number): Promise<Uint8Array> => {
    const chunk = await stored.read(n * LOCKED_CHUNK, n === count - 1 ? last : LOCKED_CHUNK);
    try {
      return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce(prefix, n, n === count - 1), additionalData: EXTRA, tagLength: 128 }, secret, chunk as Uint8Array<ArrayBuffer>));
    } catch { return fail(`Chunk ${n} does not open: wrong key, or the data was changed`); }
  };
  const first = await open(0), length = first.length >= 4 ? view(first).getUint32(0, true) : 0;
  if (!length || length > MAX_INFO || 4 + length > first.length) fail('The inside of the lock is not complete');
  const info = checkInfo(decodeJson(first.subarray(4, 4 + length))), front = 4 + length, size = stored.size - SEAL * count - front - (info.pad ?? 0);
  if (size < 1 || (info.pack === 'none' ? size !== info.orig : size >= info.orig)) fail('The size inside the lock is wrong');
  return {
    info, size,
    async *data(at = 0) {
      const all = at === 0 && info.pack === 'none' ? new Sha256() : null;
      for (let n = Math.floor((front + at) / CHUNK); n < count; n++) {
        const part = (n ? await open(n) : first).subarray(Math.max(0, front + at - n * CHUNK), Math.max(0, front + size - n * CHUNK));
        all?.update(part);
        if (part.length) yield part;
      }
      if (all && toHex(all.digest()) !== info.hash) fail('The hash of the original is wrong');
    },
  };
}
