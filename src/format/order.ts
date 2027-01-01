// What a person agrees to when they pay, and how the payment proves it. Runs in a browser too.
import type { NetworkId } from '../connector';
import { encodeJson, FormatError, isHash, toHex, toUtf8 } from './bytes';
import { closingFits } from './indexing';
import { checkLinks, checkOpening, MAX_OPENING, MAX_PIECE, type Opening } from './opening';
import { sha256 } from './sha256';

/** Everything in the opening that is known before anyone pays. */
export type Draft = Omit<Opening, 'net' | 'writers' | 'piece' | 'paid'>;
export const MEMO_PROGRAM = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr';

export const MAX_ORDERS = 10;

/**
 * The item number and every field a person decides, as JSON in the order of the format.
 * `net`, `writers`, `piece` and `paid` are left out: they belong to one network copy, or are not known yet.
 */
export function orderText(item: Uint8Array, draft: Draft | Opening): string {
  if (item.length !== 16) throw new FormatError('An item number is 16 bytes');
  const { writers: _w, piece: _p, ...order } = checkOpening({ ...draft, net: undefined, writers: [''.padEnd(20, 'x')], piece: MAX_PIECE, paid: undefined });
  return JSON.stringify({ item: toHex(item), ...order });
}
export const orderHash = (item: Uint8Array, draft: Draft | Opening): string => toHex(sha256(toUtf8(orderText(item, draft))));
/** The memo of the payment, for one item or several. */
export function payMemo(hashes: string[]): string {
  if (!hashes.length || hashes.length > MAX_ORDERS || !hashes.every(isHash)) throw new FormatError(`A payment memo needs 1 to ${MAX_ORDERS} order hashes`);
  return `TAR ${hashes.join(' ')}`;
}
/** True when this memo, signed by the payer, covers the item. */
export const memoCovers = (memo: string, hash: string): boolean => /^TAR [0-9a-f]{64}( [0-9a-f]{64}){0,9}$/.test(memo) && memo.split(' ').includes(hash, 1);

/**
 * Tests an opening before any money moves. The wallets and the payment are not known yet, so their longest form is counted.
 * Throws with the reason, or gives the bytes the opening can take at most.
 */
export function checkDraft(network: NetworkId, draft: Draft, { maxContent, writers = 1 }: { maxContent: number; writers?: number }): number {
  const longest = checkOpening({
    ...draft, net: network, piece: maxContent, writers: Array.from({ length: writers }, (_, n) => String(n).padStart(64, 'x')),
    paid: `solana:${'5'.repeat(88)}:${Number.MAX_SAFE_INTEGER}`,
  });
  checkLinks(longest);
  const bytes = encodeJson(longest).length, most = Math.min(MAX_OPENING, maxContent);
  if (bytes > most) throw new FormatError(`The texts are ${bytes - most} bytes too long together. Quotes, line breaks and links take more room than they look.`);
  if (!closingFits(network, longest)) throw new FormatError('This is too much data for one item on this network');
  return bytes;
}
