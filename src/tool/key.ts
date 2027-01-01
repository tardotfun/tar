import { createHash } from 'node:crypto';
import { Stop } from './say';

// The key of locked data as letters that nobody mixes up, with a sum at the end that finds a typing mistake.
const LETTERS = '0123456789ABCDEFGHJKMNPQRSTVWXYZ', LENGTH = 58;
const sum = (key: Uint8Array): Uint8Array => createHash('sha256').update(key).digest().subarray(0, 4);

export function keyText(key: Uint8Array): string {
  let bits = '';
  for (const b of [...key, ...sum(key)]) bits += b.toString(2).padStart(8, '0');
  const letters = Array.from({ length: LENGTH }, (_, i) => LETTERS[parseInt(bits.slice(5 * i, 5 * i + 5).padEnd(5, '0'), 2)]).join('');
  return letters.match(/.{1,5}/g)!.join('-');
}
/** Takes both forms: the letters of `keyText`, and 64 hex letters. */
export function readKey(text: string): Uint8Array {
  const plain = text.replace(/\s/g, '');
  if (/^[0-9a-f]{64}$/i.test(plain)) return new Uint8Array(Buffer.from(plain, 'hex'));
  const letters = plain.toUpperCase().replace(/[^0-9A-Z]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  if (letters.length !== LENGTH) throw new Stop(`A key has ${LENGTH} letters and numbers, or 64 hex letters. This one has ${letters.length}`);
  let bits = '';
  for (const c of letters) { const n = LETTERS.indexOf(c); if (n < 0) throw new Stop(`${c} is no letter of a key`); bits += n.toString(2).padStart(5, '0'); }
  const bytes = Uint8Array.from({ length: 36 }, (_, i) => parseInt(bits.slice(8 * i, 8 * i + 8), 2)), key = bytes.subarray(0, 32);
  if (!Buffer.from(sum(key)).equals(Buffer.from(bytes.subarray(32)))) throw new Stop('There is a typing mistake in this key');
  return key.slice();
}
