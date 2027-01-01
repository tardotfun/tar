import { createHmac, randomBytes } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * The wallets that were given to this tool by hand on this computer, before a yes. Notes of a save can come from anywhere, and the key that they name can have come
 * with them, so a wallet counts only when it is in here. Each line is a new random number and a hash made with it from the key, so nobody can read which wallet it is.
 */
const place = (): string => join(homedir(), '.tarfun', 'wallets');
const hash = (salt: string, secret: Uint8Array): string => createHmac('sha256', Buffer.from(salt, 'hex')).update('tarfun wallet').update(secret).digest('hex');

/** False as well when the list cannot be read. Then the person is asked for the wallet. */
export function isKnown(secret: Uint8Array): boolean {
  let text = '';
  try { text = readFileSync(place(), 'utf8'); } catch { return false; }
  return text.split('\n').some((line) => { const [, salt, said] = /^([0-9a-f]{32})([0-9a-f]{64})$/.exec(line) ?? []; return said !== undefined && hash(salt!, secret) === said; });
}
export function know(secret: Uint8Array): void {
  if (isKnown(secret)) return;
  const salt = randomBytes(16).toString('hex');
  mkdirSync(join(homedir(), '.tarfun'), { recursive: true, mode: 0o700 });
  // A line that a crash cut off ends here, and this one begins on its own.
  appendFileSync(place(), `\n${salt}${hash(salt, secret)}\n`, { mode: 0o600 });
}
