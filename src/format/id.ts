import type { NetworkId } from '../connector';
import { FormatError } from './bytes';

export type Family = 'solana' | 'evm' | 'bitcoin';
/** `chain` is the chain ID on EVM and the hash of the first block elsewhere. Null for chains on one computer. */
export const NETWORKS: Record<NetworkId, { family: Family; chain: string | null }> = {
  solana: { family: 'solana', chain: '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d' },
  'solana-devnet': { family: 'solana', chain: 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG' },
  'solana-testnet': { family: 'solana', chain: '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY' },
  'solana-local': { family: 'solana', chain: null },
  ethereum: { family: 'evm', chain: '1' },
  'ethereum-sepolia': { family: 'evm', chain: '11155111' },
  bnb: { family: 'evm', chain: '56' },
  'bnb-testnet': { family: 'evm', chain: '97' },
  xlayer: { family: 'evm', chain: '196' },
  'xlayer-testnet': { family: 'evm', chain: '1952' },
  robinhood: { family: 'evm', chain: '4663' },
  'robinhood-testnet': { family: 'evm', chain: '46630' },
  'evm-local': { family: 'evm', chain: null },
  bitcoin: { family: 'bitcoin', chain: '000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f' },
  'bitcoin-testnet4': { family: 'bitcoin', chain: '00000000da84f2bafbbc53dee25a72ae507ff4914b867c565be350b0da8bf043' },
  'bitcoin-local': { family: 'bitcoin', chain: null },
};
export const family = (network: NetworkId): Family => NETWORKS[network].family;

const LETTERS = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
/** Base58 of exactly `length` bytes, or null. */
export function base58Bytes(text: string, length: number): Uint8Array | null {
  const out = new Uint8Array(length);
  let used = 0, zeros = 0;
  while (text[zeros] === '1') zeros++;
  for (let i = zeros; i < text.length; i++) {
    let carry = LETTERS.indexOf(text[i]!);
    if (carry < 0) return null;
    for (let k = 0; k < used || carry; k++) {
      if (k === length) return null;
      carry += k < used ? out[length - 1 - k]! * 58 : 0;
      out[length - 1 - k] = carry & 255;
      carry >>= 8;
      if (k >= used) used = k + 1;
    }
  }
  return zeros + used === length ? out : null;
}

const TX: Record<Family, RegExp> = { solana: /^[1-9A-HJ-NP-Za-km-z]{64,88}$/, evm: /^0x[0-9a-f]{64}$/, bitcoin: /^[0-9a-f]{64}$/ };
export const validTx = (network: NetworkId, tx: unknown): tx is string => typeof tx === 'string' && TX[family(network)].test(tx) && (family(network) !== 'solana' || base58Bytes(tx, 64) !== null);

const WALLET: Record<Family, RegExp> = { solana: /^[1-9A-HJ-NP-Za-km-z]{32,44}$/, evm: /^0x[0-9a-fA-F]{40}$/, bitcoin: /^(bc|tb|bcrt)1p[02-9ac-hj-np-z]{58}$/ };
const TAPROOT: Partial<Record<NetworkId, string>> = { bitcoin: 'bc1p', 'bitcoin-testnet4': 'tb1p', 'bitcoin-local': 'bcrt1p' };
/** The form of an address. The letters of a sum inside it are not checked: a wrong one never equals a signer. */
export const validWallet = (network: NetworkId, address: unknown): address is string => typeof address === 'string' && WALLET[family(network)].test(address)
  && (family(network) !== 'solana' || base58Bytes(address, 32) !== null) && address.startsWith(TAPROOT[network] ?? '');
/** For an address whose network is not known. */
export const looksLikeWallet = (address: unknown): address is string => typeof address === 'string' && /^[0-9A-Za-z]{20,100}$/.test(address);

const BLOCK_NUMBER = /^(0|[1-9][0-9]{0,15})$/;
export interface ItemId { network: NetworkId; tx: string; block: number }
/** The ID people share: network, closing transaction, its block (the slot on Solana). */
export function formatId(id: ItemId): string {
  if (!Object.hasOwn(NETWORKS, id.network) || !validTx(id.network, id.tx) || !Number.isSafeInteger(id.block) || id.block < 0) throw new FormatError('Not an item ID');
  return `${id.network}:${id.tx}:${id.block}`;
}
export function parseId(text: string): ItemId {
  const [network, tx, block, more] = text.split(':');
  if (more !== undefined || !network || !Object.hasOwn(NETWORKS, network) || !validTx(network as NetworkId, tx) || !BLOCK_NUMBER.test(block ?? '') || !Number.isSafeInteger(Number(block))) throw new FormatError('Not an item ID');
  return { network: network as NetworkId, tx, block: Number(block) };
}
/** The form of the ID in a link. Its network may be one that came later, so nobody refuses an item because of it. */
export const looksLikeId = (text: unknown): text is string => {
  if (typeof text !== 'string') return false;
  const [network, tx, block, more] = text.split(':');
  return more === undefined && /^[a-z0-9-]{1,30}$/.test(network!) && /^[0-9A-Za-z]{1,100}$/.test(tx ?? '') && BLOCK_NUMBER.test(block ?? '') && Number.isSafeInteger(Number(block));
};
