import { encodeJson, indexLength, pieceCount, type Opening } from '../format';
import type { NetworkId, Rates } from '../connector';
import type { Network } from './networks';
import { Stop } from './say';

/** The whole amount, never rounded. */
export function coins(amount: bigint, n: Network): string {
  const text = (amount < 0n ? -amount : amount).toString().padStart(n.decimals + 1, '0'), cut = text.length - n.decimals;
  const rest = text.slice(cut).replace(/0+$/, '');
  return `${amount < 0n ? '-' : ''}${text.slice(0, cut)}${rest ? `.${rest}` : ''} ${n.coin}`;
}
export function parseCoins(text: string, n: Network): bigint {
  const [, whole, rest = ''] = /^(\d{1,12})(?:\.(\d+))?$/.exec(text) ?? [];
  if (whole === undefined || rest.length > n.decimals) throw new Stop(`${text.slice(0, 40)} is no amount of ${n.coin}. Write it like 0.05`);
  return BigInt(whole) * 10n ** BigInt(n.decimals) + BigInt(rest.padEnd(n.decimals, '0'));
}

/** What is still to be written. */
export interface Left { opening: boolean; pieces: number; lastPiece: boolean; index: number; closing: boolean }
export const allOf = (network: NetworkId, o: Pick<Opening, 'size' | 'piece'>): Left => ({ opening: true, pieces: pieceCount(o), lastPiece: true, index: Math.ceil(indexLength(network, o) / o.piece), closing: true });
export const recordsOf = (l: Left): number => Number(l.opening) + l.pieces + l.index + Number(l.closing);
/** What these records cost at the prices of now. */
export function priceOf(network: NetworkId, r: Rates, o: Opening, left: Left): bigint {
  const cost = (bytes: number) => r.recordCost(Math.max(1, Math.min(bytes, r.maxContent)));
  const pieces = pieceCount(o), last = o.size - (pieces - 1) * o.piece, index = indexLength(network, o), parts = Math.ceil(index / o.piece);
  let total = left.opening ? cost(encodeJson(o).length) : 0n;
  if (left.pieces > 0) total += left.lastPiece ? cost(o.piece) * BigInt(left.pieces - 1) + cost(last) : cost(o.piece) * BigInt(left.pieces);
  if (left.index > 0) total += cost(o.piece) * BigInt(left.index - 1) + cost(index - (parts - 1) * o.piece);
  if (left.closing) total += cost(500 + 120 * parts);
  return total;
}
