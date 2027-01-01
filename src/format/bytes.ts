// Runs in a browser too: no imports.
export class FormatError extends Error {}
export const BLOCK = 1_000_000;

const utf8 = new TextEncoder(), strict = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
export const toUtf8 = (text: string): Uint8Array => utf8.encode(text);
export const fromUtf8 = (bytes: Uint8Array): string => {
  try { return strict.decode(bytes); } catch { throw new FormatError('Text is not valid UTF-8'); }
};
export const utf8Length = (text: string): number => utf8.encode(text).length;

export const toHex = (bytes: Uint8Array): string => {
  let out = '';
  for (const b of bytes) out += (b < 16 ? '0' : '') + b.toString(16);
  return out;
};
export const fromHex = (text: string): Uint8Array => {
  if (text.length % 2 || !/^[0-9a-f]*$/.test(text)) throw new FormatError('Not lowercase hex');
  const out = new Uint8Array(text.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(text.slice(2 * i, 2 * i + 2), 16);
  return out;
};
export const concat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
};
export const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

export const view = (b: Uint8Array): DataView => new DataView(b.buffer, b.byteOffset, b.byteLength);
export const getU64 = (b: Uint8Array, at: number): number => {
  const n = Number(view(b).getBigUint64(at, true));
  if (!Number.isSafeInteger(n)) throw new FormatError('Number too large');
  return n;
};

/** Bytes that can be read by position, so a large item never sits in memory. */
export interface Source {
  readonly size: number;
  /** Exactly `length` bytes from `at`, in a buffer nobody else changes. Throws when they are not there. */
  read(at: number, length: number): Promise<Uint8Array>;
}
export const bytesSource = (bytes: Uint8Array): Source => ({
  size: bytes.length,
  async read(at, length) {
    if (at < 0 || at + length > bytes.length) throw new FormatError('Read past the end of the data');
    return bytes.slice(at, at + length);
  },
});
/** For what a person picks in a browser. */
export const blobSource = (blob: Blob): Source => ({
  size: blob.size,
  async read(at, length) {
    const out = new Uint8Array(await blob.slice(at, at + length).arrayBuffer());
    if (out.length !== length) throw new FormatError('Read past the end of the data');
    return out;
  },
});

/** Objects and lists inside each other, the outermost one counted. */
export const MAX_DEPTH = 8;
/** The one allowed form of JSON: what JSON.stringify writes, with whole numbers from 0. Anything else, such as a key given twice, could be read in two ways. */
export const encodeJson = (value: unknown): Uint8Array => toUtf8(JSON.stringify(value));
export const decodeJson = (bytes: Uint8Array): Record<string, unknown> => {
  const text = fromUtf8(bytes);
  // Counted before parsing, because programs give up at different depths.
  for (let i = 0, depth = 0, inText = false; i < text.length; i++) {
    const c = text[i];
    if (inText) { if (c === '\\') i++; else if (c === '"') inText = false; }
    else if (c === '"') inText = true;
    else if (c === '{' || c === '[') { if (++depth > MAX_DEPTH) throw new FormatError('The JSON is nested too deep'); }
    else if (c === '}' || c === ']') depth--;
  }
  let value: unknown;
  const check = function (this: unknown, key: string, v: unknown) {
    // Some languages move keys that look like numbers to the front, so none are allowed.
    if (!Array.isArray(this) && /^[0-9]+$/.test(key)) throw new FormatError('A key in the JSON looks like a number');
    if (typeof v === 'number' && !isCount(v)) throw new FormatError('A number in the JSON is not whole, or out of range');
    if (!key.isWellFormed() || (typeof v === 'string' && !v.isWellFormed())) throw new FormatError('The JSON holds half a character');
    return v;
  };
  try { value = JSON.parse(text, check); } catch (e) { throw e instanceof FormatError ? e : new FormatError('Not JSON'); }
  if (!isObject(value)) throw new FormatError('JSON is not an object');
  if (JSON.stringify(value) !== text) throw new FormatError('JSON is not in the one allowed form');
  return value;
};
export const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
export const isCount = (n: unknown, min = 0): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= min && !Object.is(n, -0);
export const isHash = (s: unknown): s is string => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);
/** A media type or one of the words of the format. Small letters, except in what follows a semicolon. */
export const isType = (s: unknown): s is string => typeof s === 'string' && s.length <= 100 && /^(folder|callout|locked|[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*(;[ -~]*)?)$/.test(s);
