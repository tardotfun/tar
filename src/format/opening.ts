import type { NetworkId, RecordBytes } from '../connector';
import { decodeJson, encodeJson, FormatError, isCount, isHash, isObject, isType, sameBytes, utf8Length } from './bytes';
import { family, looksLikeId, looksLikeWallet, NETWORKS, parseId, validTx, validWallet } from './id';
import { encodeRecord, KIND, MAX_ORDER } from './record';

export const MAX_OPENING = 3500, MAX_CLOSING = 100_000;
/** Every network holds far more than the lower one. It stops a small opening from claiming billions of pieces. */
export const MIN_PIECE = 500, MAX_PIECE = 4_000_000;
export const LIMITS = { nameBytes: 200, descriptionBytes: 1500, tags: 8, tagBytes: 30, byBytes: 60 } as const;

export type Pack = 'none' | 'zstd';
export interface LockInfo { c: 'A256GCM'; v: 1; n: string }
export interface Link { rel: 'version-of' | 'copy-of' | 'batch-of'; id: string }
/** The links that have a meaning. A reader passes over any other. */
export const LINKS: readonly string[] = ['version-of', 'copy-of', 'batch-of'];
export interface Opening {
  /** The network of this copy, by the name in the item ID. Writers always give it, so that nobody can show data of a test network as data of a main one. */
  net?: NetworkId;
  /** Wallets allowed to write. The first is the main wallet: it signs the opening, the index and the closing. */
  writers: string[];
  /** Stored bytes. */
  size: number;
  /** SHA-256 in lowercase hex: of the original, or of the stored bytes when locked. */
  hash: string;
  /** Bytes in every piece except the last, fixed for the whole copy. A restart under another limit must not cut differently. */
  piece: number;
  /** Original bytes. Left out when locked. */
  orig?: number;
  pack: Pack;
  type: string;
  name: string;
  desc?: string;
  tags?: string[];
  payer: string;
  /** The payment that proves `payer`: `solana:transaction:slot`. Its memo is `payMemo` of the order hash. */
  paid?: string;
  by?: string;
  links?: Link[];
  lock?: LockInfo;
}
export interface Place { tx: string; block: number }
export interface Closing {
  pieces: number;
  size: number;
  hash: string;
  /** Where the opening is. Nothing else on an EVM chain or Bitcoin leads there. */
  opening: Place;
  /** `txs` on EVM and Bitcoin, `from` and `to` (slots) on Solana. */
  index: { count: number; hash: string; txs: Place[] } | { count: number; hash: string; from: number; to: number };
}

const fail = (why: string): never => { throw new FormatError(why); };
const text = (v: unknown, what: string, most: number, least = 0): string => {
  if (typeof v !== 'string' || !v.isWellFormed()) return fail(`${what} is not text`);
  const n = utf8Length(v);
  if (n < least || n > most) fail(`${what} must be ${least} to ${most} bytes, it is ${n}`);
  return v;
};
const wallets = (v: unknown, network?: NetworkId): string[] => {
  if (!Array.isArray(v) || !v.length) return fail('writers must name at least one wallet');
  if (!v.every((x) => (network ? validWallet(network, x) : looksLikeWallet(x)))) fail('writers holds something that is no address of this network');
  if (new Set(v.map((x: string) => (x.startsWith('0x') ? x.toLowerCase() : x))).size !== v.length) fail('writers names a wallet twice');
  return [...v];
};
const place = (network: NetworkId | undefined, v: unknown, what: string): Place => {
  if (!isObject(v) || !isCount(v.block) || typeof v.tx !== 'string' || (network && !validTx(network, v.tx))) return fail(`${what} is not a transaction and a block`);
  return { tx: v.tx, block: v.block };
};

export const pieceCount = (o: Pick<Opening, 'size' | 'piece'>): number => Math.ceil(o.size / o.piece);

/** Checks every field and returns them in the order of the format, with nothing unknown. The order hash depends on that order. Unknown fields are ignored, so later writers can add some. With `network` the writers must be addresses there. */
export function checkOpening(v: Opening | Record<string, unknown>, network?: NetworkId): Opening {
  const o = v as Opening, { lock, type } = o;
  if (!isType(type)) return fail('type must be a media type, folder, callout or locked');
  if (!isCount(o.size, 1)) fail('size must be at least 1');
  if (!isHash(o.hash)) fail('hash must be 64 lowercase hex letters');
  if (!isCount(o.piece, MIN_PIECE) || o.piece > MAX_PIECE) fail('piece is out of range');
  if (pieceCount(o) > MAX_ORDER) fail('Too many pieces');
  if (Math.ceil(o.size / 1_000_000) > MAX_ORDER) fail('Too many blocks');
  if (o.pack !== 'none' && o.pack !== 'zstd') fail('pack must be none or zstd');
  if ((type === 'locked') !== (lock !== undefined)) fail('type locked and lock go together');
  if (lock !== undefined) {
    if (!isObject(lock) || lock.c !== 'A256GCM' || lock.v !== 1 || typeof lock.n !== 'string' || !/^[0-9a-f]{14}$/.test(lock.n)) fail('Unknown lock');
    if (o.orig !== undefined || o.pack !== 'none' || o.desc !== undefined || o.tags !== undefined) fail('Locked data shows only its name');
    const last = o.size % 1_000_000;
    if (last > 0 && last <= 16) fail('No locked data has this size');
  } else {
    if (!isCount(o.orig, 1)) fail('orig must be at least 1');
    if (o.pack === 'none' && o.orig !== o.size) fail('orig and size must be the same when nothing is packed');
    if (o.pack === 'zstd' && o.orig! <= o.size) fail('Packed data must be smaller than the original');
  }
  if (o.net !== undefined && (network ? o.net !== network : typeof o.net !== 'string' || !Object.hasOwn(NETWORKS, o.net))) fail('net is not the network of this copy');
  const out = { ...(o.net !== undefined && { net: o.net }), writers: wallets(o.writers, network), size: o.size, hash: o.hash, piece: o.piece } as Opening;
  if (!lock) out.orig = o.orig;
  Object.assign(out, { pack: o.pack, type, name: text(o.name, 'name', LIMITS.nameBytes) });
  if (o.desc !== undefined) out.desc = text(o.desc, 'desc', LIMITS.descriptionBytes);
  if (o.tags !== undefined) {
    if (!Array.isArray(o.tags) || o.tags.length > LIMITS.tags) fail(`At most ${LIMITS.tags} tags`);
    out.tags = o.tags.map((t) => text(t, 'tag', LIMITS.tagBytes, 1));
  }
  if (!looksLikeWallet(o.payer)) fail('payer must be an address');
  out.payer = o.payer;
  if (o.paid !== undefined) {
    if (typeof o.paid !== 'string' || family(parseId(o.paid).network) !== 'solana') fail('paid must be a payment on Solana');
    out.paid = o.paid;
  }
  if (o.by !== undefined) out.by = text(o.by, 'by', LIMITS.byBytes);
  if (o.links !== undefined) {
    if (!Array.isArray(o.links)) fail('links must be a list');
    out.links = o.links.map((l) => {
      if (!isObject(l) || !/^[a-z-]{1,30}$/.test(typeof l.rel === 'string' ? l.rel : '') || !looksLikeId(l.id)) fail('A link must have a rel and an item ID');
      return { rel: l.rel, id: l.id };
    });
  }
  if (lock) out.lock = { c: lock.c, v: lock.v, n: lock.n };
  return out;
}

/** What a writer keeps to and a reader passes over: every link has a meaning today and a complete item ID. */
export function checkLinks(o: Pick<Opening, 'links'>): void {
  for (const l of o.links ?? []) { if (!LINKS.includes(l.rel)) fail('Unknown link'); parseId(l.id); }
}

export function openingRecord(item: Uint8Array, opening: Opening, network?: NetworkId): RecordBytes {
  const o = checkOpening(opening, network), content = encodeJson(o);
  checkLinks(o);
  if (content.length > MAX_OPENING) fail(`The opening is ${content.length} bytes and may be ${MAX_OPENING}. Quotes, line breaks and long links take more room than they look.`);
  if (content.length > o.piece) fail(`The opening is ${content.length} bytes and one transaction of this network holds ${o.piece}`);
  return encodeRecord(KIND.opening, item, 0, content);
}
export function decodeOpening(content: Uint8Array, network?: NetworkId): Opening {
  if (content.length > MAX_OPENING) fail('The opening is too long');
  return checkOpening(decodeJson(content), network);
}

export function checkClosing(v: Closing | Record<string, unknown>, network?: NetworkId): Closing {
  const c = v as Closing, i = c.index as { count: number; hash: string; txs?: Place[]; from?: number; to?: number };
  if (!isCount(c.pieces, 1) || !isCount(c.size, 1) || !isHash(c.hash) || !isObject(i) || !isCount(i.count, 1) || !isHash(i.hash)) fail('The closing is not complete');
  const opening = place(network, c.opening, 'opening'), head = { pieces: c.pieces, size: c.size, hash: c.hash, opening };
  // The fields of the other kind of network are unknown here, so they are ignored.
  const onSolana = network ? family(network) === 'solana' : i.txs === undefined;
  if (onSolana) {
    if (!isCount(i.from) || !isCount(i.to, i.from)) fail('The index has no slots');
    return { ...head, index: { count: i.count, hash: i.hash, from: i.from!, to: i.to! } };
  }
  if (!Array.isArray(i.txs) || i.txs.length !== i.count) fail('The index does not list its transactions');
  return { ...head, index: { count: i.count, hash: i.hash, txs: i.txs!.map((p) => place(network, p, 'index')) } };
}
export function closingRecord(item: Uint8Array, closing: Closing): RecordBytes {
  const content = encodeJson(checkClosing(closing));
  if (content.length > MAX_CLOSING) fail(`The closing is ${content.length} bytes and may be ${MAX_CLOSING}`);
  return encodeRecord(KIND.closing, item, 0, content);
}
export function decodeClosing(content: Uint8Array, network?: NetworkId): Closing {
  if (content.length > MAX_CLOSING) fail('The closing is too long');
  return checkClosing(decodeJson(content), network);
}

/** EVM addresses are the same in any letter case. The others are not. */
export const sameWallet = (a: string, b: string): boolean => a === b || (/^0x[0-9a-fA-F]{40}$/.test(a) && a.toLowerCase() === b.toLowerCase());

/** One record as it was read from a chain. */
export interface Signed<T> { item: Uint8Array; signer: string; content: T }
/** The opening and the closing must belong together: same item, both signed by the first writer, and the same promises. Refuses a closing that points to someone else's opening. */
export function checkPair(opening: Signed<Opening>, closing: Signed<Closing>): void {
  const o = opening.content, c = closing.content;
  if (!sameBytes(opening.item, closing.item)) fail('The closing points to the opening of another item');
  if (!sameWallet(opening.signer, o.writers[0]!)) fail('The opening was not signed by its first writer');
  if (!sameWallet(closing.signer, o.writers[0]!)) fail('The closing was not signed by the first writer of the opening');
  if (c.size !== o.size || c.hash !== o.hash) fail('The closing and the opening do not agree');
  if (c.pieces !== pieceCount(o)) fail('The closing has the wrong number of pieces');
}
