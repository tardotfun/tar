import { base58, createBase58check } from '@scure/base';
import { NETWORK, TEST_NETWORK, WIF } from '@scure/btc-signer';
import { createHash } from 'node:crypto';
import { lstat, readFile, stat } from 'node:fs/promises';
import type { Network } from './networks';
import { keyFrom } from '../chains/solana/codec';
import { readKey } from './key';
import { Stop } from './say';

/** Something that is a key itself, or a recovery phrase. It would stay in the history of the terminal and in the list of processes. */
export const looksSecret = (text: string): boolean => /^\s*[a-z]{3,8}(\s+[a-z]{3,8}){11,23}\s*$/i.test(text) || /^(0x)?[0-9a-fA-F]{64}$/.test(text) || /^[1-9A-HJ-NP-Za-km-z]{85,90}$/.test(text) || /^[5KL9c][1-9A-HJ-NP-Za-km-z]{50,51}$/.test(text) || /^\[[\d\s,]+\]?$/.test(text);
/** The key of locked data as `keyText` shows it. */
const LOCKED = /^([0-9A-Za-z]{5}-){11}[0-9A-Za-z]{3}$/;
const typed = (what: string): string => `${what} does not belong in the command, because your terminal keeps a history of commands`;
const lockedTyped = `${typed('The key of locked data')}. Leave it out and type it when the tool asks for it, or give the path of a place that holds it`;
export const walletTyped = `${typed('The key of a wallet')}. Put a key in a place with mode 600 and give its path. This one is in the history now. Move the money to a new wallet`;
/** Names and paths with a break of a line or a sign that nobody sees could say something else than they are. */
export const isPath = (path: string): boolean => !/[\p{Cc}\p{Cf}]/u.test(path);
/** Reads a secret that only its owner can read: the key of a wallet, or of locked data. */
export async function readSecret(path: string, of: 'wallet' | 'locked'): Promise<string> {
  if (LOCKED.test(path) || (of === 'locked' && looksSecret(path))) throw new Stop(lockedTyped);
  if (looksSecret(path)) throw new Stop(walletTyped);
  if (!isPath(path)) throw new Stop('The path of a key cannot hold a break of a line or a sign that nobody sees. Give it another name first');
  const s = await stat(path).catch(() => null);
  if (!s) throw new Stop(`There is nothing at ${path}`);
  if (!s.isFile() || s.size > 10_000) throw new Stop(`There is no key at ${path}`);
  if (process.platform !== 'win32' && (s.mode & 0o077) !== 0) throw new Stop(`Others on this computer can read ${path}. Run  chmod 600 ${path}  and try again`);
  return (await readFile(path, 'utf8')).trim();
}

/** The secret of a wallet, 64 bytes on Solana and 32 on the others. Never says what it read. */
export async function readWallet(n: Network, path: string): Promise<Uint8Array> {
  const text = await readSecret(path, 'wallet'), no = (form: string): never => { throw new Stop(`There is no key for ${n.title} at ${path}. It must be ${form}`); };
  if (n.family === 'evm') return /^(0x)?[0-9a-fA-F]{64}$/.test(text) ? new Uint8Array(Buffer.from(text.replace(/^0x/, ''), 'hex')) : no('64 hex letters');
  if (n.family === 'solana') {
    const form = 'a list of 64 numbers, as solana-keygen writes it, or the same in base58';
    let bytes: unknown;
    try { bytes = text.startsWith('[') ? JSON.parse(text) : [...base58.decode(text)]; } catch { return no(form); }
    // 32 bytes can be an address, and used as a key they open a wallet that anyone who knows the address can empty.
    return Array.isArray(bytes) && bytes.length === 64 && bytes.every((b) => Number.isInteger(b) && b >= 0 && b < 256) ? Uint8Array.from(bytes as number[]) : no(form);
  }
  try { return WIF(n.main ? NETWORK : TEST_NETWORK).decode(text); } catch { return no(`a private key in WIF form for ${n.main ? 'the main network' : 'a test network'}`); }
}
const sealed = createBase58check((b: Uint8Array) => new Uint8Array(createHash('sha256').update(b).digest()));
const pair = (bytes: Uint8Array): boolean => bytes.length === 64 && !!keyFrom(bytes);
/** The two halves of a Solana key belong together, and the other forms have a sum inside. So this proves a key, and a hash or an address is none. */
function isKey(text: string): boolean {
  try {
    // As JSON a list of bytes can have the number of its place in front of each one.
    if (/^[[{]/.test(text)) return pair(Uint8Array.from((text.replace(/"\d+"\s*:/g, '').match(/\d+/g) ?? []).map(Number)));
    if (text.includes('-')) return !!readKey(text);
    if (text.length >= 85 && text.length <= 90) return pair(base58.decode(text));
    if (![51, 52, 111].includes(text.length)) return false;
    // WIF of any coin in its older and its newer form, and the key above all wallets of one recovery phrase.
    const b = sealed.decode(text);
    return b.length === 33 || (b.length === 34 && b[33] === 1) || (b.length === 78 && b[45] === 0);
  } catch { return false; }
}
const HEX = /^(0x)?[0-9a-f]{64}$/i, HEX_INSIDE = /(?<![0-9a-z])(0x)?[0-9a-f]{64}(?![0-9a-z])/i, SPEAKS = /key|secret|priv|wallet|account|mnemonic|signer|deployer|seed|metamask|(?<![a-z])pk(?![a-z])/i;
/** Data up to this size is looked at. */
export const KEY_BYTES = 1_000_000;
/**
 * Has a key in it that another person could use. What can be proven counts anywhere. 64 hex letters can also be a hash, so they count when they are
 * all there is, or when their line or one of the two above it speaks of a key. It rather stops once too often, because what is saved stays.
 */
export function holdsKey(given: string): boolean {
  // In text with 16 bits for each letter a zero stands beside every one of these.
  if (given.includes('\0') && holdsKey(given.replace(/[\0\uFFFD]/g, ''))) return true;
  const text = given.replace(/\\[nrt]/g, '\n'), long = text.match(/[0-9A-Za-z-]{51,}/g) ?? [], words = long.flatMap((x) => x.split('-'));
  if (HEX.test(text.trim()) || /-----BEGIN [A-Z0-9 ]*PRIVATE KEY( BLOCK)?-----/.test(text) || words.some(isKey)) return true;
  if (long.some((x) => x.match(/(?<![0-9A-Za-z])([0-9A-Za-z]{5}-){11}[0-9A-Za-z]{3}(?![0-9A-Za-z])/g)?.some(isKey)) || text.match(/[[{][\d\s,":]{127,}[\]}]/g)?.some(isKey)) return true;
  if (!words.some((x) => HEX.test(x))) return false;
  const lines = text.split(/[\r\n]+/).filter((line) => /[\p{L}\p{N}]/u.test(line));
  return lines.some((line, n) => HEX_INSIDE.test(line) && SPEAKS.test(lines.slice(Math.max(0, n - 2), n + 1).join('\n')));
}
export const exists = (path: string): Promise<boolean> => lstat(path).then(() => true, () => false);
