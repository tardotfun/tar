// Makes the transactions behind the published examples from fixed keys. The index is put together here by hand, not with the writer's code,
// so the examples also check the writer.
import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { ed25519 } from '@noble/curves/ed25519.js';
import { schnorr, secp256k1 } from '@noble/curves/secp256k1.js';
import { base58 } from '@scure/base';
import { Transaction } from '@scure/btc-signer';
import { pubSchnorr } from '@scure/btc-signer/utils.js';
import { keccak256, parseTransaction, serializeTransaction, toHex as hex0 } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { backKey, carrier, leafHash, preparedKey } from '../src/chains/bitcoin/entry';
import { encodeTx, idOf, keysFrom, spend, taprootScript, type BitcoinNetwork, type Tx } from '../src/chains/bitcoin/tx';
import type { NetworkId } from '../src/connector';
import * as f from '../src/format';

export const key = (n: number) => new Uint8Array(32).fill(n);
export const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const u16 = (n: number) => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; }, u64 = (n: number) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const short = (n: number) => Buffer.from(n < 128 ? [n] : n < 16384 ? [(n & 127) | 128, n >> 7] : [(n & 127) | 128, ((n >> 7) & 127) | 128, n >> 14]);
export const sha = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');

export interface Made { tx: string; raw: Uint8Array; spent?: { tx: string; raw: Uint8Array } }
export interface Row { spent: boolean; block: number; ok: boolean; tx: string; raw: string; shown: boolean }
/** How one transaction is made. Everything here is about its shell, not about the record. */
export interface Shell {
  failed?: boolean;
  /** Printed somewhere else already. */
  shown?: boolean;
  /** A node that lies: it gives these bytes for another ID. */
  as?(tx: string): string;
  /** The signature is wrong by one bit. */
  forge?: boolean;
  // Solana
  layout?: 'legacy' | 'v0'; front?: Uint8Array; tail?: Uint8Array; nonce?: bigint;
  /** In the older layouts: the byte of the version, and how the number of signatures is written. */
  version?: number; count?: Uint8Array;
  /** In the older layouts, how the number of accounts is written. In version 1, the place of the program in the list of accounts. */
  accounts?: Uint8Array; program?: number;
  /** In version 0: no table of addresses, and the instructions name no account. */
  bare?: boolean;
  // EVM
  type?: 'legacy' | 'eip1559' | 'eip2930'; chainId?: number | null; accessList?: { address: `0x${string}`; storageKeys: `0x${string}`[] }[];
  /** The other signature that the same key also gives: s is n minus s. */
  highS?: boolean;
  /** The number of the transaction, instead of the next one. */
  number?: number;
  // Bitcoin
  script?(usual: Uint8Array): Uint8Array; witness?(usual: Uint8Array[]): Uint8Array[];
  /** The output that is spent, which is signed as it is here. */
  output?: Uint8Array;
  hashType?: number; scriptSig?: Uint8Array;
  /** The hash of a second script beside this one, so the control block has 65 bytes. */
  beside?: Uint8Array;
  /** The signature leads to the right R, with the other y. */
  otherY?: boolean;
  /** Other bytes than the usual ones, of the transaction itself and of the one it spends from. */
  wire?(usual: Uint8Array): Uint8Array; spentWire?(usual: Uint8Array): Uint8Array;
}
export abstract class Ledger {
  rows: Row[] = [];
  private free = 6000;
  constructor(readonly network: NetworkId) {}
  abstract address(n: number): string;
  abstract make(n: number, record: Uint8Array, shell: Shell): Promise<Made> | Made;
  next(): number { return (this.free += 10); }
  keep(m: Made, block: number, { failed, shown }: Shell = {}): f.Place {
    const row = (tx: string, raw: Uint8Array, at: number, spent: boolean) => this.rows.push({ spent, block: at, ok: !failed, tx, raw: f.toHex(raw), shown: !!shown });
    if (m.spent) row(m.spent.tx, m.spent.raw, 1, true);
    row(m.tx, m.raw, block, false);
    return { tx: m.tx, block };
  }
  async put(n: number, record: Uint8Array, block: number, shell: Shell = {}): Promise<f.Place> { const made = await this.make(n, record, shell); return this.keep({ ...made, tx: shell.as?.(made.tx) ?? made.tx }, block, shell); }
}

const ed = (n: number) => { const secret = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), key(n)]), format: 'der', type: 'pkcs8' }); return { secret, pub: Buffer.from(createPublicKey(secret).export({ format: 'jwk' }).x!, 'base64url') }; };
const { Point } = ed25519, L = Point.Fn.ORDER;
export const big = (b: Uint8Array) => BigInt('0x' + Buffer.from(b).reverse().toString('hex'));
export const little = (n: bigint) => { const b = Buffer.alloc(32); for (let i = 0; i < 32; i++) { b[i] = Number(n & 255n); n >>= 8n; } return b; };
/** A signature whose first half the signer has chosen. This gives the key away, so nobody honest does it. */
export function signWith(seed: Uint8Array, message: Uint8Array, nonce: bigint): Buffer {
  const h = createHash('sha512').update(seed).digest().subarray(0, 32), pub = ed25519.getPublicKey(seed);
  h[0]! &= 248; h[31]! &= 127; h[31]! |= 64;
  const R = Point.BASE.multiply(nonce).toBytes(), k = big(createHash('sha512').update(R).update(pub).update(message).digest()) % L;
  return Buffer.concat([R, little((nonce + k * (big(h) % L)) % L)]);
}
const BUDGET = base58.decode('ComputeBudget111111111111111111111111111111');
export class SolanaLedger extends Ledger {
  private lifetime = 0;
  address(n: number): string { return base58.encode(ed(n).pub); }
  make(n: number, record: Uint8Array, { layout, front, tail = new Uint8Array(0), nonce, version = 128, count = new Uint8Array([1]), accounts = short(2), program = 1, bare, forge }: Shell): Made {
    const { secret, pub } = ed(n), lifetime = Buffer.alloc(32, this.lifetime % 256), calls = front ? [front, record] : [record];
    lifetime.writeUInt32LE(this.lifetime++);
    const message = layout
      ? Buffer.concat([Buffer.from(layout === 'v0' ? [version, 1, 0, 1] : [1, 0, 1]), accounts, pub, BUDGET, lifetime, short(calls.length), ...calls.flatMap((c) => [Buffer.from([1]), bare ? short(0) : Buffer.concat([short(1), Buffer.from([0])]), short(c.length), c]), layout === 'v0' ? bare ? short(0) : Buffer.concat([short(1), key(9), short(2), Buffer.from([4, 5]), short(1), Buffer.from([6])]) : Buffer.alloc(0), tail])
      : Buffer.concat([Buffer.from([129, 1, 0, 1]), u32(0b1100), lifetime, Buffer.from([calls.length, 2]), pub, BUDGET, u32(200), u32(32768), ...calls.map((c) => Buffer.concat([Buffer.from([program, 0]), u16(c.length)])), ...calls, tail]);
    const signature = nonce ? signWith(key(n), message, nonce) : sign(null, message, secret);
    if (forge) signature[40]! ^= 1;
    return { tx: base58.encode(signature), raw: layout ? Buffer.concat([count, signature, message]) : Buffer.concat([message, signature]) };
  }
  /** A payment of wallet n with a memo. */
  pay(n: number, memo: string, block: number, shell: Shell & { memoProgram?: string } = {}): f.Place {
    const { secret, pub } = ed(n), text = Buffer.from(memo), lifetime = Buffer.alloc(32, 9);
    if (block !== 4000) lifetime.writeUInt32LE(block);
    const message = Buffer.concat([Buffer.from([1, 0, 2, 4]), pub, ed(5).pub, Buffer.alloc(32), base58.decode(shell.memoProgram ?? f.MEMO_PROGRAM), lifetime, Buffer.from([2, 2, 2, 0, 1, 12, 2, 0, 0, 0]), Buffer.from('40420f0000000000', 'hex'), Buffer.from([3, 1, 0]), short(text.length), text]), signature = sign(null, message, secret);
    if (shell.forge) signature[40]! ^= 1;
    return this.keep({ tx: base58.encode(signature), raw: Buffer.concat([Buffer.from([1]), signature, message]) }, block, shell);
  }
}
/** Of the curve secp256k1. */
export const ORDER = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
export class EvmLedger extends Ledger {
  private nonce = 0;
  constructor(network: NetworkId, private readonly chainId: number) { super(network); }
  address(n: number): string { return privateKeyToAccount(hex0(key(n))).address; }
  async make(n: number, record: Uint8Array, { type, chainId = this.chainId, accessList, highS, number }: Shell): Promise<Made> {
    const account = privateKeyToAccount(hex0(key(n))), nonce = number ?? this.nonce++, kind = type ?? (nonce % 2 ? 'legacy' : 'eip1559');
    const common = { ...(chainId === null ? {} : { chainId }), nonce, gas: 100_000n, to: account.address, value: 0n, data: hex0(record), ...(accessList ? { accessList } : {}) };
    let raw = await account.signTransaction({ ...common, type: kind, ...(kind === 'eip1559' ? { maxFeePerGas: 1_000_000_007n, maxPriorityFeePerGas: 1n } : { gasPrice: 1_000_000_007n }) } as Parameters<typeof account.signTransaction>[0]);
    if (highS) {
      const { r, s, yParity, ...t } = parseTransaction(raw) as any;
      raw = serializeTransaction(t, { r, s: `0x${(ORDER - BigInt(s)).toString(16).padStart(64, '0')}`, yParity: 1 - yParity });
    }
    return { tx: keccak256(raw), raw: Buffer.from(raw.slice(2), 'hex') };
  }
}
export class BitcoinLedger extends Ledger {
  private count = 0;
  constructor(override readonly network: BitcoinNetwork) { super(network); }
  address(n: number): string { return keysFrom(this.network, key(n)).address; }
  make(n: number, record: Uint8Array, { script: other, witness, output, hashType = 0, scriptSig, beside, otherY, wire = (x) => x, spentWire = (x) => x }: Shell): Made {
    const keys = keysFrom(this.network, key(n)), usual = carrier(keys.key, record), script = other?.(usual) ?? usual, leaf = leafHash(script), root = beside ? schnorr.utils.taggedHash('TapBranch', ...[leaf, beside].sort(Buffer.compare)) : leaf, [q, odd] = preparedKey(keys, root), pay = output ?? taprootScript(q);
    const before: Tx = { version: 2, lockTime: 0, ins: [spend({ tx: (++this.count).toString(16).padStart(64, '0'), vout: 0, value: 9000n }, keys.script)], outs: [{ value: 5000n, script: pay }] };
    const after: Tx = { version: 2, lockTime: 0, ins: [spend({ tx: idOf(before), vout: 0, value: 5000n }, pay)], outs: [{ value: 330n, script: keys.script }] };
    if (scriptSig) after.ins[0]!.scriptSig = scriptSig;
    const t = new Transaction({ version: 2, lockTime: 0, allowUnknownOutputs: true, disableScriptCheck: true }), [i, o] = [after.ins[0]!, after.outs[0]!];
    t.addInput({ txid: i.tx, index: i.vout, sequence: i.sequence }); t.addOutput({ amount: o.value, script: o.script });
    // Hash type 0 is written as no byte at all, any other one stands behind the 64 bytes.
    const digest = t.preimageWitnessV1(0, [i.script], hashType, [i.value], undefined, script), signature = schnorr.sign(digest, keys.secret, new Uint8Array(32));
    if (otherY) {
      // s = k + e d, so 2 e d - s leads to minus R.
      const number = (b: Uint8Array) => big(Uint8Array.from(b).reverse()), d = secp256k1.getPublicKey(keys.secret)[0] === 2 ? number(keys.secret) : ORDER - number(keys.secret), e = number(schnorr.utils.taggedHash('BIP0340/challenge', signature.subarray(0, 32), keys.key, digest)) % ORDER;
      signature.set(little((((2n * e * d - number(signature.subarray(32))) % ORDER) + ORDER) % ORDER).reverse(), 32);
    }
    const parts = [f.concat(signature, new Uint8Array(hashType ? [hashType] : [])), script, f.concat(new Uint8Array([0xc0 | odd]), pubSchnorr(backKey(keys)), beside ?? new Uint8Array(0))];
    after.ins[0]!.witness = witness?.(parts) ?? parts;
    return { tx: idOf(after), raw: Buffer.from(wire(encodeTx(after))), spent: { tx: idOf(before), raw: Buffer.from(spentWire(encodeTx(before))) } };
  }
}

/** An item while it is being written. */
export interface Half { item: Uint8Array; opening: any; openingAt: f.Place; stored: Uint8Array; pieces: f.Place[]; writer: number; index?: { places: f.Place[]; hash: string } }
export interface BeginOptions {
  item: number; stored: Uint8Array; piece?: number; writers?: number[]; opening?: Record<string, unknown>;
  /** All in this block. */
  block?: number; openingBy?: number; shell?(kind: number, order: number): Shell | undefined;
}
export const itemNumber = (n: number) => { const b = new Uint8Array(16).fill(0xe0); f.view(b).setUint32(12, n); return b; };
export function openingFor(l: Ledger, { item: n, stored, piece = 3000, writers = [11], opening: more = {} }: BeginOptions): Record<string, unknown> {
  const opening: Record<string, unknown> = { writers: writers.map((w) => l.address(w)), size: stored.length, hash: sha(stored), piece, orig: stored.length, pack: 'none', type: 'text/plain', name: `item ${n}`, payer: new SolanaLedger('solana-local').address(4), ...more };
  for (const k of Object.keys(opening)) if (opening[k] === undefined) delete opening[k];
  return opening;
}
/** The opening and the pieces. */
export async function begin(l: Ledger, o: BeginOptions): Promise<Half> {
  const { item: n, stored, piece = 3000, writers = [11], block, openingBy = writers[0]!, shell = () => ({}) } = o, item = itemNumber(n), at = () => block ?? l.next(), opening = openingFor(l, o);
  const openingAt = await l.put(openingBy, f.encodeRecord(1, item, 0, f.encodeJson(opening)).bytes, at(), shell(1, 0)), pieces: f.Place[] = [];
  for (let i = 0; i * piece < stored.length; i++) pieces.push(await l.put(writers[i % writers.length]!, f.encodeRecord(2, item, i, stored.subarray(i * piece, (i + 1) * piece)).bytes, at(), shell(2, i)));
  return { item, opening, openingAt, stored, pieces, writer: writers[0]! };
}
export function indexOf(network: NetworkId, { stored, pieces }: Pick<Half, 'stored' | 'pieces'>): Buffer {
  const parts: Uint8Array[] = [u32(Math.ceil(stored.length / 1e6))], solana = network.startsWith('solana'), first = Math.min(...pieces.map((p) => p.block));
  for (let at = 0; at < stored.length; at += 1e6) parts.push(Buffer.from(sha(stored.subarray(at, at + 1e6)), 'hex'));
  parts.push(Buffer.from([solana ? 0 : 1]), u32(pieces.length));
  if (solana) parts.push(u64(first));
  for (const p of pieces) parts.push(...(solana ? [u32(p.block - first), base58.decode(p.tx).subarray(0, 8)] : [Buffer.from(p.tx.replace('0x', ''), 'hex'), u64(p.block)]));
  return Buffer.concat(parts);
}
export interface FinishOptions {
  /** Changes the index. A new one is written. */
  index?(usual: Buffer): Uint8Array; indexBy?: number; indexBlock?: number;
  closing?(usual: any): unknown; by?: number; block?: number; order?: number; kind?: number; item?: Uint8Array; shell?: Shell; indexShell?: Shell;
}
/** The index, unless there is one already, and a closing. Gives the item ID. */
export async function finish(l: Ledger, h: Half, o: FinishOptions = {}): Promise<string> {
  const { piece, size, hash } = h.opening, solana = l.network.startsWith('solana');
  let index = h.index;
  if (o.index || !index) {
    const usual = indexOf(l.network, h), whole = o.index?.(usual) ?? usual, places: f.Place[] = [];
    for (let n = 0; n * piece < whole.length; n++) places.push(await l.put(o.indexBy ?? h.writer, f.encodeRecord(3, h.item, n, whole.subarray(n * piece, (n + 1) * piece)).bytes, o.indexBlock ?? l.next(), o.indexShell));
    index = { places, hash: sha(whole) };
    if (!o.index) h.index = index;
  }
  const { places } = index, blocks = places.map((p) => p.block), usual = { pieces: h.pieces.length, size, hash, opening: h.openingAt, index: { count: places.length, hash: index.hash, ...(solana ? { from: Math.min(...blocks), to: Math.max(...blocks) } : { txs: places }) } };
  const said = o.closing?.(structuredClone(usual)) ?? usual, record = f.encodeRecord(4, o.item ?? h.item, o.order ?? 0, typeof said === 'string' ? f.toUtf8(said) : f.encodeJson(said)).bytes;
  if (o.kind) record[4] = o.kind;
  const at = await l.put(o.by ?? h.writer, record, o.block ?? l.next(), o.shell);
  return `${l.network}:${at.tx}:${at.block}`;
}
