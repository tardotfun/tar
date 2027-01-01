import { hex } from '@scure/base';
import { Address, NETWORK, OutScript, p2tr, TEST_NETWORK, Transaction } from '@scure/btc-signer';
import { RawOldTx, RawTx } from '@scure/btc-signer/script.js';
import { equalBytes, pubSchnorr, sha256x2, signSchnorr, taprootTweakPrivKey, type BTC_NETWORK } from '@scure/btc-signer/utils.js';

export type BitcoinNetwork = 'bitcoin' | 'bitcoin-testnet4' | 'bitcoin-local';
const PREFIX: Record<BitcoinNetwork, BTC_NETWORK> = {
  bitcoin: NETWORK,
  'bitcoin-testnet4': TEST_NETWORK,
  'bitcoin-local': { ...TEST_NETWORK, bech32: 'bcrt' },
};

/** Smallest output that nodes pass on, for the address type used here. */
export const DUST = 330n;
export const MAX_WEIGHT = 400_000;
/** Lets a higher fee replace the transaction. */
export const REPLACEABLE = 0xfffffffd;
const EMPTY = new Uint8Array();

export interface Out { value: bigint; script: Uint8Array }
export interface Outpoint { tx: string; vout: number }
export interface Coin extends Outpoint { value: bigint }
export interface In extends Coin { script: Uint8Array; sequence: number; witness: Uint8Array[]; scriptSig?: Uint8Array }
export interface Tx { version: number; lockTime: number; ins: In[]; outs: Out[] }
export interface Keys { address: string; secret: Uint8Array; key: Uint8Array; script: Uint8Array }

export const place = (o: Outpoint): string => `${o.tx}:${o.vout}`;
export const taprootScript = (key: Uint8Array): Uint8Array => new Uint8Array([0x51, 0x20, ...key]);

/** An output that only carries bytes, at most 80. */
export const dataScript = (data: Uint8Array): Uint8Array => new Uint8Array([0x6a, ...(data.length > 75 ? [0x4c] : []), data.length, ...data]);

export function keysFrom(network: BitcoinNetwork, secret: Uint8Array): Keys {
  if (secret.length !== 32) throw new Error('A Bitcoin key is 32 bytes');
  const key = pubSchnorr(secret), out = p2tr(key, undefined, PREFIX[network]);
  return { address: out.address!, secret, key, script: out.script };
}
export const addressOf = (network: BitcoinNetwork, key: Uint8Array): string => p2tr(key, undefined, PREFIX[network]).address!;
/** Null when the address is wrong or belongs to another network. */
export function scriptOf(network: BitcoinNetwork, address: string): Uint8Array | null {
  try { return OutScript.encode(Address(PREFIX[network]).decode(address)); } catch { return null; }
}

const sizeLength = (n: number): number => (n < 0xfd ? 1 : n <= 0xffff ? 3 : 5);
export const outputBytes = (script: Uint8Array): number => 8 + sizeLength(script.length) + script.length;
export function weigh(tx: Tx): number {
  let base = 8 + sizeLength(tx.ins.length) + sizeLength(tx.outs.length), witness = 2;
  for (const i of tx.ins) {
    const sig = i.scriptSig?.length ?? 0;
    base += 40 + sizeLength(sig) + sig;
    witness += sizeLength(i.witness.length);
    for (const w of i.witness) witness += sizeLength(w.length) + w.length;
  }
  for (const o of tx.outs) base += outputBytes(o.script);
  return base * 4 + witness;
}
export const vbytes = (weight: number): number => Math.ceil(weight / 4);
/** Weight of one more plain wallet coin going in. */
export const COIN_WEIGHT = 230;
/** Rates are satoshi for each 1,000 vbytes, always rounded up. */
export const feeFor = (weight: number, rate: bigint): bigint => (BigInt(vbytes(weight)) * rate + 999n) / 1000n;
export const rateOf = (fee: bigint, weight: number): bigint => (fee * 1000n) / BigInt(vbytes(weight));

const wire = (tx: Tx) => ({
  version: tx.version, lockTime: tx.lockTime,
  inputs: tx.ins.map((i) => ({ txid: hex.decode(i.tx), index: i.vout, finalScriptSig: i.scriptSig ?? EMPTY, sequence: i.sequence })),
  outputs: tx.outs.map((o) => ({ amount: o.value, script: o.script })),
});
export const idOf = (tx: Tx): string => hex.encode(sha256x2(RawOldTx.encode(wire(tx))).reverse());
export const encodeTx = (tx: Tx): Uint8Array => RawTx.encode({ ...wire(tx), segwitFlag: true, witnesses: tx.ins.map((i) => i.witness) });

/** What the inputs were worth is not part of the bytes, so it is filled in by the caller. */
export function decodeTx(raw: Uint8Array): Tx {
  const t = RawTx.decode(raw);
  return {
    version: t.version, lockTime: t.lockTime,
    ins: t.inputs.map((i, n) => ({ tx: hex.encode(i.txid), vout: i.index, sequence: i.sequence, scriptSig: i.finalScriptSig, witness: t.witnesses?.[n] ?? [], value: 0n, script: EMPTY })),
    outs: t.outputs.map((o) => ({ value: o.amount, script: o.script })),
  };
}

/** The digest a signature covers: all inputs, their values and scripts, and all outputs. Other programs can name another `type`, which covers less, and an annex. */
export function digests(tx: Tx): (index: number, leaf?: Uint8Array, type?: number, annex?: Uint8Array) => Uint8Array {
  const t = new Transaction({ version: tx.version, lockTime: tx.lockTime, allowUnknownOutputs: true, allowUnknownVersion: true, disableScriptCheck: true });
  for (const i of tx.ins) t.addInput({ txid: i.tx, index: i.vout, sequence: i.sequence });
  for (const o of tx.outs) t.addOutput({ amount: o.value, script: o.script });
  const scripts = tx.ins.map((i) => i.script), values = tx.ins.map((i) => i.value);
  return (index, leaf, type = 0, annex) => t.preimageWitnessV1(index, scripts, type, values, undefined, leaf, undefined, annex);
}

/** The key that can spend an address directly. `root` belongs to addresses that also hold a script. */
export interface Signer { secret: Uint8Array; root?: Uint8Array }
export const signKey = (s: Signer, digest: Uint8Array): Uint8Array => signSchnorr(digest, taprootTweakPrivKey(s.secret, s.root));

export const spend = (coin: Coin, script: Uint8Array): In => ({ tx: coin.tx, vout: coin.vout, value: coin.value, script, sequence: REPLACEABLE, witness: [new Uint8Array(64)] });
/** Signs inputs that need only a key. Inputs without a signer are left alone. */
export function signAll(tx: Tx, signers: (Signer | undefined)[]): void {
  const digest = digests(tx);
  tx.ins.forEach((i, n) => { if (signers[n]) i.witness = [signKey(signers[n]!, digest(n))]; });
}
export { equalBytes, hex };
