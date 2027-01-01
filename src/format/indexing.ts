import type { Landed, NetworkId, RecordBytes } from '../connector';
import { BLOCK, FormatError, fromHex, getU64, toHex, view } from './bytes';
import { base58Bytes, family, formatId, validTx } from './id';
import { checkOpening, closingRecord, MAX_CLOSING, pieceCount, type Closing, type Opening, type Place } from './opening';
import { encodeRecord, KIND } from './record';
import { sha256 } from './sha256';

const fail = (why: string): never => { throw new FormatError(why); };

export interface Index {
  /** 32 bytes for each block, joined. */
  blocks: Uint8Array;
  /** Solana: first and last slot of the pieces, the slot of piece n, and the first 8 bytes of its transaction ID. */
  slots?: { from: number; to: number; of(n: number): number; id(n: number): Uint8Array };
  /** EVM and Bitcoin: the transaction and block of piece n. */
  piece?(n: number): Place;
}
export const blockCount = (size: number): number => Math.ceil(size / BLOCK);
/** Known before anything is read, so a wrong count is caught early. */
export const indexLength = (network: NetworkId, o: Pick<Opening, 'size' | 'piece'>): number =>
  4 + 32 * blockCount(o.size) + 1 + 4 + (family(network) === 'solana' ? 8 + 12 * pieceCount(o) : 40 * pieceCount(o));
/** Every part of the index is as long as a piece, except the last one. */
export const indexParts = (network: NetworkId, o: Pick<Opening, 'size' | 'piece'>): number => Math.ceil(indexLength(network, o) / o.piece);
/** The closing must fit in one transaction and in what a reader takes, and on EVM and Bitcoin it lists every index record. Tested before the first piece is paid for. */
export const closingFits = (network: NetworkId, o: Pick<Opening, 'size' | 'piece'>): boolean =>
  500 + (family(network) === 'solana' ? 0 : 110 * indexParts(network, o)) <= Math.min(o.piece, MAX_CLOSING);

/** The blocks of the lowest and the highest index part. */
export const indexSpan = (i: Closing['index']): { from: number; to: number } =>
  ('txs' in i ? { from: i.txs.reduce((a, p) => Math.min(a, p.block), Infinity), to: i.txs.reduce((a, p) => Math.max(a, p.block), 0) } : { from: i.from, to: i.to });
/** What the closing says about the index and about the order on the chain. `block` is the one that holds the closing. */
export function checkOrder(network: NetworkId, opening: Opening, closing: Closing, block: number): void {
  if (closing.index.count !== indexParts(network, opening)) fail('The closing has the wrong number of index parts');
  if (closing.opening.block > block) fail('The closing is in an earlier block than the opening');
  if (indexSpan(closing.index).to > block) fail('The closing is in an earlier block than the index');
}

/** `from` is the lowest block of an index part. No piece may be above it. */
export function decodeIndex(bytes: Uint8Array, network: NetworkId, opening: Opening, from = Number.MAX_SAFE_INTEGER): Index {
  const blocks = blockCount(opening.size), pieces = pieceCount(opening), v = view(bytes);
  if (bytes.length !== indexLength(network, opening) || v.getUint32(0, true) !== blocks) fail('The index has the wrong size');
  let at = 4 + 32 * blocks;
  const hashes = bytes.subarray(4, at), form = bytes[at++];
  if (family(network) === 'solana') {
    if (form !== 0 || v.getUint32(at, true) !== pieces) fail('The index has the wrong form');
    const lowest = getU64(bytes, at + 4), base = at + 12, of = (n: number) => lowest + v.getUint32(base + 12 * n, true);
    let to = lowest, first = Infinity;
    for (let n = 0; n < pieces; n++) { to = Math.max(to, of(n)); first = Math.min(first, of(n)); }
    if (first !== lowest) fail('The first slot in the index is not the lowest one');
    if (to > from) fail('A piece is in a later block than the index');
    return { blocks: hashes, slots: { from: lowest, to, of, id: (n) => bytes.subarray(base + 12 * n + 4, base + 12 * n + 12) } };
  }
  if (form !== 1 || v.getUint32(at, true) !== pieces) fail('The index has the wrong form');
  at += 4;
  for (let n = 0; n < pieces; n++) if (getU64(bytes, at + 40 * n + 32) > from) fail('A piece is in a later block than the index');
  const prefix = family(network) === 'evm' ? '0x' : '';
  return {
    blocks: hashes,
    piece(n) {
      if (n < 0 || n >= pieces) fail('No such piece');
      const p = at + 40 * n;
      return { tx: prefix + toHex(bytes.subarray(p, p + 32)), block: getU64(bytes, p + 32) };
    },
  };
}

/**
 * Follows one copy of an item on one network and builds the index and the closing from what really landed.
 * Give it everything that lands, in any order, also after a restart. The same input always gives the same index.
 * On Solana `block` is the slot, not the block height.
 */
export class CopyIndex {
  readonly opening: Opening;
  readonly pieces: number;
  private readonly solana: boolean;
  /** Block of each piece minus `base`, plus 1. 0 is missing. Four bytes a piece. */
  private readonly at: Uint32Array;
  /** Of each transaction ID, what the index holds: 8 bytes on Solana, all 32 elsewhere. */
  private readonly txs: Uint8Array;
  private readonly wide: number;
  private base = -1;
  private landed = 0;
  private open: Place | null = null;
  private close: Place | null = null;
  private built: Uint8Array | null = null;
  private readonly indexAt: (Place | undefined)[] = [];

  constructor(readonly network: NetworkId, readonly item: Uint8Array, opening: Opening, private readonly blocks: Uint8Array) {
    this.opening = checkOpening(opening, network);
    this.pieces = pieceCount(opening);
    this.solana = family(network) === 'solana';
    if (blocks.length !== 32 * blockCount(opening.size)) fail('Wrong number of block hashes');
    if (!closingFits(network, opening)) fail('This is too much data for one item on this network');
    this.at = new Uint32Array(this.pieces);
    this.wide = this.solana ? 8 : 32;
    this.txs = new Uint8Array(this.wide * this.pieces);
  }

  add(l: Landed): void {
    if (!validTx(this.network, l.tx) || !Number.isSafeInteger(l.block) || l.block < 0) fail('Not a transaction of this network');
    const here = { tx: l.tx, block: l.block };
    if (l.kind === KIND.opening) this.open = earlier(this.open, here);
    else if (l.kind === KIND.closing) this.close = earlier(this.close, here);
    else if (l.kind === KIND.index) this.indexAt[l.order] = earlier(this.indexAt[l.order] ?? null, here);
    else if (l.kind === KIND.piece) this.addPiece(l.order, here);
  }
  private addPiece(n: number, here: Place): void {
    if (!Number.isInteger(n) || n < 0 || n >= this.pieces) return fail('No such piece');
    if (this.base < 0) this.base = Math.max(0, here.block - 2 ** 31);
    const value = here.block - this.base + 1, had = this.at[n]!;
    if (value < 1 || value > 0xffffffff) return fail('Block numbers too far apart');
    const { wide } = this, tx = this.solana ? base58Bytes(here.tx, 64)!.subarray(0, wide) : fromHex(here.tx.replace(/^0x/, ''));
    if (had && (value > had || (value === had && toHex(tx) >= toHex(this.txs.subarray(wide * n, wide * n + wide))))) return;
    if (this.built) return fail('A piece landed earlier than the index says. Build the index only when every piece is final.');
    if (!had) this.landed++;
    this.at[n] = value;
    this.txs.set(tx, wide * n);
  }

  has(kind: number, order: number): boolean {
    if (kind === KIND.piece) return this.at[order] !== undefined && this.at[order] !== 0;
    if (kind === KIND.index) return this.indexAt[order] !== undefined;
    return kind === KIND.opening ? this.open !== null : kind === KIND.closing ? this.close !== null : false;
  }
  get piecesLanded(): number { return this.landed; }
  get openingAt(): Place | null { return this.open; }
  get closingAt(): Place | null { return this.close; }
  /** The first piece that has not landed, or -1. */
  firstMissing(from = 0): number { return this.landed === this.pieces ? -1 : this.at.indexOf(0, from); }

  /** The whole index. Throws while a piece is missing. Call it once every piece is final. */
  index(): Uint8Array {
    if (this.built) return this.built;
    if (this.landed !== this.pieces) fail(`${this.pieces - this.landed} pieces have not landed yet`);
    const out = new Uint8Array(indexLength(this.network, this.opening)), v = view(out);
    v.setUint32(0, this.blocks.length / 32, true);
    out.set(this.blocks, 4);
    let at = 4 + this.blocks.length;
    out[at++] = this.solana ? 0 : 1;
    v.setUint32(at, this.pieces, true);
    at += 4;
    if (this.solana) {
      let from = Infinity;
      for (const x of this.at) if (x < from) from = x;
      v.setBigUint64(at, BigInt(from - 1 + this.base), true);
      at += 8;
      for (let n = 0; n < this.pieces; n++, at += 12) {
        v.setUint32(at, this.at[n]! - from, true);
        out.set(this.txs.subarray(8 * n, 8 * n + 8), at + 4);
      }
    } else {
      for (let n = 0; n < this.pieces; n++, at += 40) {
        out.set(this.txs.subarray(32 * n, 32 * n + 32), at);
        v.setBigUint64(at + 32, BigInt(this.at[n]! - 1 + this.base), true);
      }
    }
    return (this.built = out);
  }
  get indexCount(): number { return indexParts(this.network, this.opening); }
  /** The index cut into records, without those that already landed. */
  *indexRecords(): Generator<RecordBytes> {
    const index = this.index(), size = this.opening.piece;
    for (let n = 0; n < this.indexCount; n++) if (!this.indexAt[n]) yield encodeRecord(KIND.index, this.item, n, index.subarray(n * size, (n + 1) * size));
  }

  /** Throws until the opening and the whole index have landed. */
  closing(): Closing {
    const index = this.index(), count = this.indexCount, places: Place[] = [];
    for (let n = 0; n < count; n++) places.push(this.indexAt[n] ?? fail(`Index record ${n} has not landed yet`));
    const head = { count, hash: toHex(sha256(index)) }, { from, to } = indexSpan({ ...head, txs: places });
    // Readers refuse an index that is older than a piece it names.
    if (this.at.reduce((a, b) => Math.max(a, b), 0) - 1 + this.base > from) fail('The index landed before every piece was final');
    return {
      pieces: this.pieces, size: this.opening.size, hash: this.opening.hash, opening: this.open ?? fail('The opening has not landed yet'),
      index: this.solana ? { ...head, from, to } : { ...head, txs: places },
    };
  }
  closingRecord(): RecordBytes {
    const record = closingRecord(this.item, this.closing());
    if (record.bytes.length - 25 > this.opening.piece) fail('The closing does not fit in one transaction of this network');
    return record;
  }
  /** The public ID. Throws until the closing has landed. */
  id(): string { return formatId({ network: this.network, ...(this.close ?? fail('The closing has not landed yet')) }); }
}
const earlier = (a: Place | null, b: Place): Place => (!a || b.block < a.block || (b.block === a.block && b.tx < a.tx) ? b : a);
