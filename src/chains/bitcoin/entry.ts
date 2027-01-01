import { schnorr } from '@noble/curves/secp256k1.js';
import { concatBytes, pubSchnorr, signSchnorr, tagSchnorr, taprootTweakPubkey } from '@scure/btc-signer/utils.js';
import { decodeRecord } from '../../format/record';
import { digests, DUST, equalBytes, spend, signAll, taprootScript, weigh, type Coin, type Keys, type Tx } from './tx';

// One record is one Ordinals entry. The script that carries it is always, byte for byte:
//   20 <key, 32 bytes> AC   00 63   03 "ord"   01 01   18 "application/octet-stream"   00   <data, pushes of 1 to 520 bytes>   68
const MIDDLE = concatBytes(new Uint8Array([0xac, 0x00, 0x63, 0x03]), new TextEncoder().encode('ord'), new Uint8Array([0x01, 0x01, 0x18]), new TextEncoder().encode('application/octet-stream'), new Uint8Array([0x00]));
const START = 33 + MIDDLE.length, PUSH = 520, LEAF = 0xc0;

/** Stays below the 400,000 a normal node passes on, with room for more coins going in when a fee has to rise. */
export const MAX_RECORD = 390_000;
/** Coins that fit next to a full record. */
export const MAX_EXTRA = 24;

export function carrier(key: Uint8Array, data: Uint8Array): Uint8Array {
  if (data.length < 1 || data.length > MAX_RECORD) throw new Error(`A Bitcoin record holds 1 to ${MAX_RECORD} bytes`);
  let size = START + 1;
  for (let i = 0; i < data.length; i += PUSH) { const n = Math.min(PUSH, data.length - i); size += n + (n < 0x4c ? 1 : n < 0x100 ? 2 : 3); }
  const out = new Uint8Array(size);
  out[0] = 0x20; out.set(key, 1); out.set(MIDDLE, 33);
  let at = START;
  for (let i = 0; i < data.length; i += PUSH) {
    const part = data.subarray(i, i + PUSH), n = part.length;
    if (n < 0x4c) out[at++] = n;
    else if (n < 0x100) { out[at++] = 0x4c; out[at++] = n; }
    else { out[at++] = 0x4d; out[at++] = n & 0xff; out[at++] = n >> 8; }
    out.set(part, at); at += n;
  }
  out[at] = 0x68;
  return out;
}

/** Null unless the script has exactly the shape above. Anything looser would let a script succeed without the signature. */
export function openCarrier(script: Uint8Array): { key: Uint8Array; data: Uint8Array } | null {
  if (script.length < START + 3 || script[0] !== 0x20 || !equalBytes(script.subarray(33, START), MIDDLE)) return null;
  const parts: Uint8Array[] = [];
  let at = START;
  while (at < script.length - 1) {
    const op = script[at++]!;
    let n: number;
    if (op >= 1 && op < 0x4c) n = op;
    else if (op === 0x4c) n = script[at++]!;
    else if (op === 0x4d) { n = script[at]! | (script[at + 1]! << 8); at += 2; }
    else return null;
    if (n < 1 || n > PUSH || at + n > script.length - 1) return null;
    parts.push(script.subarray(at, at + n)); at += n;
  }
  return at === script.length - 1 && script[at] === 0x68 && parts.length ? { key: script.slice(1, 33), data: concatBytes(...parts) } : null;
}

const compactSize = (n: number): Uint8Array => (n < 0xfd ? new Uint8Array([n]) : n <= 0xffff ? new Uint8Array([0xfd, n & 0xff, n >> 8]) : new Uint8Array([0xfe, n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, n >>> 24]));
export const leafHash = (script: Uint8Array): Uint8Array => tagSchnorr('TapLeaf', new Uint8Array([LEAF]), compactSize(script.length), script);

/** A second key made from the wallet's own. It can take back a prepared amount without publishing the record. */
export const backKey = (keys: Keys): Uint8Array => tagSchnorr('TAR/prepared', keys.secret);

/** The output key of a prepared amount, and whether its other half is odd. */
export const preparedKey = (keys: Keys, leaf: Uint8Array): [Uint8Array, number] => taprootTweakPubkey(pubSchnorr(backKey(keys)), leaf) as [Uint8Array, number];

/** The address that a record's money waits at. It depends only on the wallet and the record, so it can always be worked out again. */
export interface Entry { script: Uint8Array; leaf: Uint8Array; q: Uint8Array; pay: Uint8Array; control: Uint8Array }
export function entryFor(keys: Keys, data: Uint8Array): Entry {
  const script = carrier(keys.key, data), leaf = leafHash(script), [q, odd] = preparedKey(keys, leaf);
  return { script, leaf, q, pay: taprootScript(q), control: concatBytes(new Uint8Array([LEAF | odd]), pubSchnorr(backKey(keys))) };
}

/** The transaction that publishes a record. What is left goes back to the wallet, which also makes it findable by address. */
export function reveal(keys: Keys, entry: Entry, coin: Coin, extra: Coin[], back: bigint): Tx {
  const tx: Tx = { version: 2, lockTime: 0, ins: [spend(coin, entry.pay), ...extra.map((c) => spend(c, keys.script))], outs: [{ value: back, script: keys.script }] };
  tx.ins[0]!.witness = [signSchnorr(digests(tx)(0, entry.script), keys.secret), entry.script, entry.control];
  signAll(tx, [undefined, ...extra.map(() => ({ secret: keys.secret }))]);
  return tx;
}
const blank = new Uint8Array(32);
export function revealWeight(dataLength: number, extra = 0): number {
  const coin = spend({ tx: '', vout: 0, value: 0n }, blank), full = Math.floor(dataLength / PUSH), rest = dataLength % PUSH;
  const script = START + 1 + full * (PUSH + 3) + (rest ? rest + (rest < 0x4c ? 1 : rest < 0x100 ? 2 : 3) : 0);
  return weigh({
    version: 2, lockTime: 0,
    ins: [{ ...coin, witness: [new Uint8Array(64), new Uint8Array(script), new Uint8Array(33)] }, ...Array<typeof coin>(extra).fill(coin)],
    outs: [{ value: DUST, script: taprootScript(blank) }],
  });
}

/** The record in a transaction and the key that signed it. Needs what the inputs were worth. Null when any rule is broken. */
export function readEntry(tx: Tx): { key: Uint8Array; data: Uint8Array } | null {
  const first = tx.ins[0];
  if (!first || first.scriptSig?.length || first.witness.length !== 3) return null;
  const [sig, script, control] = first.witness as [Uint8Array, Uint8Array, Uint8Array];
  if (sig.length !== 64 || control.length !== 33 || (control[0]! & 0xfe) !== LEAF) return null;
  const found = openCarrier(script);
  if (!found || !decodeRecord(found.data)) return null;
  try {
    const [q, odd] = taprootTweakPubkey(control.slice(1), leafHash(script));
    if ((control[0]! & 1) !== odd || !equalBytes(first.script, taprootScript(q))) return null;
    return schnorr.verify(sig, digests(tx)(0, script), found.key) ? found : null;
  } catch { return null; }
}
