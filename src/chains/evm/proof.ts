import { keccak256, parseTransaction, recoverAddress, recoverTransactionAddress, toRlp } from 'viem';
import { big, hash, hex, num, type Hex } from './nodes';

/** A transaction as a node shows it. Nothing in it is believed before `proven` has packed it again. */
export interface ChainTx {
  hash: Hex; type?: Hex; chainId?: Hex; nonce: Hex; from: Hex; to: Hex | null; input: Hex; value: Hex; gas: Hex; gasPrice?: Hex; maxFeePerGas?: Hex; maxPriorityFeePerGas?: Hex;
  accessList?: { address: Hex; storageKeys: Hex[] }[]; v?: Hex; yParity?: Hex; r: Hex; s: Hex; blockNumber: Hex | null; blockHash?: Hex | null;
}
export interface Proven { hash: Hex; type: number; from: Hex; to: Hex | null; nonce: number; input: Hex; value: bigint; gas: bigint; maxFee: bigint; tip: bigint }

/** Numbers are packed without leading zeros, and zero is nothing at all. */
const tight = (x: unknown): Hex => { const n = big(x); if (n === 0n) return '0x'; const t = n.toString(16); return `0x${t.length % 2 ? '0' : ''}${t}`; };
const bytes = (x: unknown): Hex => { if (typeof x !== 'string' || !/^0x([0-9a-f]{2})*$/i.test(x)) throw new Error('Not bytes'); return x as Hex; };

/**
 * Packs a transaction again from its parts. Only the real one gives its own hash, and who signed it comes from the signature, so one node is enough to
 * know what was written and by whom. That it is in a block is another question. Null for kinds this format does not use, and for anything that does not fit.
 */
export async function proven(t: ChainTx, wanted?: string): Promise<Proven | null> {
  try {
    const type = num(t.type ?? '0x0'), own = hash(t.hash);
    if (wanted !== undefined && own !== wanted.toLowerCase()) return null;
    const to = t.to === null ? '0x' : bytes(t.to), input = bytes(t.input), r = tight(t.r), s = tight(t.s), list = (t.accessList ?? []).map((a) => [bytes(a.address), a.storageKeys.map(bytes)] as const);
    let raw: Hex, unsigned: Hex, odd: number;
    if (type === 0) {
      const v = num(t.v), body = [tight(t.nonce), tight(t.gasPrice), tight(t.gas), to, tight(t.value), input];
      raw = toRlp([...body, tight(t.v), r, s]);
      // Since 2016 the chain is part of what is signed.
      unsigned = v >= 35 ? toRlp([...body, tight(hex(Math.floor((v - 35) / 2))), '0x', '0x']) : toRlp(body);
      odd = v >= 35 ? (v - 35) % 2 : v - 27;
    } else if (type === 1 || type === 2) {
      odd = num(t.yParity ?? t.v);
      const price = type === 2 ? [tight(t.maxPriorityFeePerGas), tight(t.maxFeePerGas)] : [tight(t.gasPrice)];
      const body = [tight(t.chainId), tight(t.nonce), ...price, tight(t.gas), to, tight(t.value), input, list as never], pack = (x: unknown[]): Hex => `0x0${type}${toRlp(x as never).slice(2)}`;
      raw = pack([...body, tight(hex(odd)), r, s]);
      unsigned = pack(body);
    } else return null;
    if ((odd !== 0 && odd !== 1) || keccak256(raw) !== own) return null;
    const pad = (x: Hex): string => x.slice(2).padStart(64, '0'), from = await recoverAddress({ hash: keccak256(unsigned), signature: `0x${pad(r)}${pad(s)}${odd ? '1c' : '1b'}` });
    const most = big(type === 2 ? t.maxFeePerGas : t.gasPrice);
    return { hash: own, type, from, to: t.to === null ? null : to, nonce: num(t.nonce), input, value: big(t.value), gas: big(t.gas), maxFee: most, tip: type === 2 ? big(t.maxPriorityFeePerGas) : most };
  } catch { return null; }
}
/** The same for bytes that were signed here and not sent yet, or nobody knows. What they say comes from the bytes alone. Null without a signature. */
export async function provenBytes(raw: Hex): Promise<Proven & { chain: number } | null> {
  try {
    const t = parseTransaction(raw);
    if (t.type !== 'eip1559' || !t.r || !t.s) return null;
    const from = await recoverTransactionAddress({ serializedTransaction: raw as `0x02${string}` });
    return { hash: keccak256(raw), type: 2, from, to: t.to ?? null, nonce: t.nonce ?? 0, input: t.data ?? '0x', value: t.value ?? 0n, gas: t.gas ?? 0n, maxFee: t.maxFeePerGas ?? 0n, tip: t.maxPriorityFeePerGas ?? 0n, chain: t.chainId };
  } catch { return null; }
}
