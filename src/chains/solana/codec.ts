import { createPrivateKey, createPublicKey, sign as edSign, verify, type KeyObject } from 'node:crypto';
import { base58 } from '@scure/base';
import { HEADER } from '../../format/record';

export const MAX_WIRE = 4096;
/** Everything in a one-signature transaction that is not instruction data, the priority fee field included. */
const OVERHEAD = 190;
export const MAX_DATA = MAX_WIRE - OVERHEAD;
/** Leaves room for the priority fee, so a piece can always be signed again with a higher one. */
export const MAX_CONTENT = MAX_DATA - HEADER;
export const BASE_FEE = 5000n;
/** What the scheduler counts for a full piece: signature, write lock, data, compute, loaded accounts. */
export const PIECE_COST_UNITS = 2_206n;

const BUDGET_PROGRAM = base58.decode('ComputeBudget111111111111111111111111111111');
const SYSTEM_PROGRAM = new Uint8Array(32);
// The program call itself uses 150 units; the exact number would leave no margin.
const COMPUTE_LIMIT = 200;
const TRANSFER_COMPUTE_LIMIT = 450;
const LOADED_LIMIT = 32_768;

export interface Key { address: string; publicKey: Uint8Array; privateKey: KeyObject; secret: Uint8Array }
export interface Signed { id: string; signer: string; wire: Uint8Array; fee: bigint; lastValid: number }
export interface Parsed { id: string; signer: string; data: Uint8Array; legacy: boolean }
/** A transaction as it was signed. `fee` only when its bytes alone decide it. */
export interface Inspected { id: string; signer: string; data: Uint8Array | null; legacy: boolean; fee: bigint | null; signature: Uint8Array; payer: Uint8Array; message: Uint8Array }

const PKCS8 = Uint8Array.from([0x30, 0x2e, 2, 1, 0, 0x30, 5, 6, 3, 0x2b, 0x65, 0x70, 4, 0x22, 4, 0x20]);

/** Takes a 32-byte seed, or the usual 64 bytes of seed and public key. */
export function keyFrom(secret: Uint8Array): Key {
  if (secret.length !== 32 && secret.length !== 64) throw new Error('A Solana key has 32 or 64 bytes');
  const seed = secret.subarray(0, 32);
  const privateKey = createPrivateKey({ key: Buffer.concat([PKCS8, seed]), format: 'der', type: 'pkcs8' });
  const publicKey = new Uint8Array(createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).subarray(-32));
  if (secret.length === 64 && !Buffer.from(publicKey).equals(secret.subarray(32))) throw new Error('The two halves of this Solana key do not belong together');
  const full = new Uint8Array(64);
  full.set(seed); full.set(publicKey, 32);
  return { address: base58.encode(publicKey), publicKey, privateKey, secret: full };
}

export function addressBytes(address: string): Uint8Array | null {
  if (address.length < 32 || address.length > 44) return null;
  try { const b = base58.decode(address); return b.length === 32 ? b : null; } catch { return null; }
}

function build(key: Key, blockhash: string, lastValid: number, priority: bigint, compute: number, header: number[], others: Uint8Array[], program: number, accounts: number[], data: Uint8Array): Signed {
  const keys = 1 + others.length;
  const length = 4 + 4 + 32 + 2 + keys * 32 + 16 + 4 + accounts.length + data.length + 64;
  if (length > MAX_WIRE) throw new Error(`The transaction would have ${length} bytes, the most is ${MAX_WIRE}`);
  const wire = new Uint8Array(length), view = new DataView(wire.buffer);
  wire.set([129, ...header]);
  // Priority fee, compute limit and loaded accounts limit. Without the last two the transaction fails.
  view.setUint32(4, 0b1111, true);
  wire.set(base58.decode(blockhash), 8);
  wire[40] = 1; wire[41] = keys;
  wire.set(key.publicKey, 42);
  others.forEach((k, i) => wire.set(k, 74 + i * 32));
  let at = 42 + keys * 32;
  view.setBigUint64(at, priority, true);
  view.setUint32(at + 8, compute, true);
  view.setUint32(at + 12, LOADED_LIMIT, true);
  at += 16;
  wire[at] = program; wire[at + 1] = accounts.length;
  view.setUint16(at + 2, data.length, true);
  wire.set(accounts, at + 4);
  wire.set(data, at + 4 + accounts.length);
  const signature = edSign(null, wire.subarray(0, length - 64), key.privateKey);
  wire.set(signature, length - 64);
  return { id: base58.encode(new Uint8Array(signature)), signer: key.address, wire, fee: BASE_FEE + priority, lastValid };
}

/** In this transaction version the network reads limits from the header and ignores budget instructions, so raw bytes ride there. */
export function dataTransaction(key: Key, data: Uint8Array, blockhash: string, lastValid: number, priority: bigint): Signed {
  return build(key, blockhash, lastValid, priority, COMPUTE_LIMIT, [1, 0, 1], [BUDGET_PROGRAM], 1, [], data);
}

/** Two equal payments with the same blockhash would be one and the same transaction. Another copy number makes them two. */
export function transferTransaction(key: Key, to: Uint8Array, lamports: bigint, blockhash: string, lastValid: number, priority: bigint, copy = 0): Signed {
  const data = new Uint8Array(12), view = new DataView(data.buffer);
  view.setUint32(0, 2, true);
  view.setBigUint64(4, lamports, true);
  return build(key, blockhash, lastValid, priority, TRANSFER_COMPUTE_LIMIT + copy, [1, 0, 1], [to, SYSTEM_PROGRAM], 2, [0, 1], data);
}

const isRecord = (d: Uint8Array) => d[0] === 0x54 && d[1] === 0x41 && d[2] === 0x52 && d[3] === 1;

export function inspect(wire: Uint8Array): Inspected | null {
  try { return wire[0] === 129 ? parseV1(wire) : parseOlder(wire); } catch { return null; }
}

/** The first top-level instruction whose data starts with TAR and byte 1. The signer is the fee payer. */
export function parseRecord(wire: Uint8Array): Parsed | null {
  const t = inspect(wire);
  return t?.data ? { id: t.id, signer: t.signer, data: t.data, legacy: t.legacy } : null;
}

const SPKI = Uint8Array.from([0x30, 0x2a, 0x30, 5, 6, 3, 0x2b, 0x65, 0x70, 3, 0x21, 0]);
let lately: { signer: string; key: KeyObject } | undefined;
/** The ID is the payer's signature, so a node cannot put other content under it. */
export function signedByPayer(t: Inspected): boolean {
  try {
    if (lately?.signer !== t.signer) lately = { signer: t.signer, key: createPublicKey({ key: Buffer.concat([SPKI, t.payer]), format: 'der', type: 'spki' }) };
    return verify(null, t.message, lately.key, t.signature);
  } catch { return false; }
}

class Cursor {
  at = 0;
  constructor(private b: Uint8Array) {}
  u8() { if (this.at >= this.b.length) throw new Error('short'); return this.b[this.at++]!; }
  u16() { return this.u8() | (this.u8() << 8); }
  take(n: number) { if (this.at + n > this.b.length) throw new Error('short'); return this.b.subarray(this.at, this.at += n); }
  compact() { let v = 0; for (let s = 0; s < 21; s += 7) { const x = this.u8(); v |= (x & 127) << s; if (x < 128) return v; } throw new Error('long'); }
  get left() { return this.b.length - this.at; }
}

function parseV1(wire: Uint8Array): Inspected | null {
  const c = new Cursor(wire);
  c.u8();
  const signatures = c.u8(); c.take(2);
  let mask = 0; for (const [i, x] of c.take(4).entries()) mask += x * 2 ** (8 * i);
  c.take(32);
  const instructions = c.u8(), keys = c.u8();
  if (!signatures || !keys) return null;
  const payer = c.take(keys * 32).subarray(0, 32);
  // The first eight bytes are the priority fee, when both of its bits are set.
  const priority = mask % 4 === 3 ? new DataView(wire.buffer, wire.byteOffset + c.at, 8).getBigUint64(0, true) : mask % 4 === 0 ? 0n : null;
  for (let m = mask; m > 0; m = Math.floor(m / 2)) if (m % 2) c.take(4);
  const heads = Array.from({ length: instructions }, () => { c.u8(); return { accounts: c.u8(), data: c.u16() }; });
  let found: Uint8Array | undefined;
  for (const h of heads) { c.take(h.accounts); const d = c.take(h.data); if (!found && isRecord(d)) found = d; }
  const message = wire.subarray(0, c.at), signature = c.take(signatures * 64).subarray(0, 64);
  if (c.left) return null;
  return { id: base58.encode(signature), signer: base58.encode(payer), data: found?.slice() ?? null, legacy: false, fee: priority === null ? null : BASE_FEE * BigInt(signatures) + priority, signature, payer, message };
}

function parseOlder(wire: Uint8Array): Inspected | null {
  const c = new Cursor(wire);
  const signatures = c.compact();
  if (!signatures) return null;
  const signature = c.take(signatures * 64).subarray(0, 64), message = wire.subarray(c.at);
  const tables = (wire[c.at]! & 128) !== 0;
  if (tables) c.u8();
  c.take(3);
  const payer = c.take(c.compact() * 32).subarray(0, 32);
  c.take(32);
  let found: Uint8Array | undefined;
  for (let n = c.compact(); n > 0; n--) {
    c.u8(); c.take(c.compact());
    const d = c.take(c.compact());
    if (!found && isRecord(d)) found = d;
  }
  for (let n = tables ? c.compact() : 0; n > 0; n--) { c.take(32); c.take(c.compact()); c.take(c.compact()); }
  if (c.left) return null;
  return { id: base58.encode(signature), signer: base58.encode(payer), data: found?.slice() ?? null, legacy: true, fee: null, signature, payer, message };
}
