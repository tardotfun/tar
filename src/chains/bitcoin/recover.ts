import { schnorr } from '@noble/curves/secp256k1.js';
import { grouped, type Voice } from '../evm/votes';
import { decodeRecord } from '../../format/record';
import { share, type Book, type Line } from './book';
import { leafHash, readEntry } from './entry';
import { NodeError, type Block, type Found, type Nodes } from './nodes';
import { addressOf, digests, encodeTx, equalBytes, hex, place, scriptOf, type BitcoinNetwork, type Coin, type Tx } from './tx';

/** Coins of strangers below this are not there at all. Anybody can send them, and hundreds of them cost less than they do harm. */
export const LEAST = 1_000n;
const total = (list: { value: bigint }[]): bigint => list.reduce((n, x) => n + x.value, 0n);
const coin = ({ tx, vout, value }: Coin): Coin => ({ tx, vout, value });

type Part =
  | { t: 'prepared'; raw: string; fee: bigint; ins: Coin[]; outs: { value: bigint; script: Uint8Array }[] }
  | { t: 'written'; fee: bigint; ins: Coin[]; back: bigint; leaf: string; item: string; kind: number; order: number }
  /** Signed by the key of this wallet in another program. */
  | { t: 'other' };
/** What one company says about a transaction. `own` are its outputs that lie on the address. Its ID proves them. */
interface Told { part: Part | null; block: Block | null; spends: string[]; own: Coin[] }
interface Row { part: Part | null; blocks: Voice<Block>[] }

/** Other programs may name what their signature covers in one more byte, and add an annex. Code from here does neither. */
function signedElsewhere(tx: Tx, n: number, key: Uint8Array): boolean {
  const [sig, annex, ...rest] = tx.ins[n]!.witness, type = sig?.length === 65 ? sig[64]! : 0;
  if (!sig || rest.length || (annex && annex[0] !== 0x50) || (sig.length !== 64 && ![1, 2, 3, 0x81, 0x82, 0x83].includes(type))) return false;
  try { return schnorr.verify(sig.slice(0, 64), digests(tx)(n, undefined, type, annex), key); } catch { return false; }
}
/** What the wallet itself signed. The signature of this code covers the amounts and scripts of all inputs, so nothing a node says about them has to be believed. */
function partOf(t: Found, network: BitcoinNetwork, address: string, own: Uint8Array): Part | null {
  const fee = total(t.ins) - total(t.outs), ins = t.ins.map(coin), entry = readEntry(t);
  if (entry && addressOf(network, entry.key) === address) {
    const r = decodeRecord(entry.data)!;
    return { t: 'written', fee, ins, back: t.outs[0]!.value, leaf: hex.encode(leafHash(t.ins[0]!.witness[1]!)), item: hex.encode(r.item), kind: r.kind, order: r.order };
  }
  const n = t.ins.findIndex((i) => equalBytes(i.script, own));
  if (n < 0) return null;
  const [sig, ...rest] = t.ins[n]!.witness;
  if (rest.length || sig?.length !== 64) {
    if (!signedElsewhere(t, n, own.slice(2))) throw new NodeError('A Bitcoin node gave a transaction with a wrong signature');
    return { t: 'other' };
  }
  if (!schnorr.verify(sig, digests(t)(n), own.slice(2))) throw new NodeError('A Bitcoin node gave a transaction with the wrong amounts');
  return { t: 'prepared', raw: hex.encode(encodeTx(t)), fee, ins, outs: t.outs };
}

/**
 * Adds to the log what the chain knows and the log does not. A log that is lost, or that comes from an old copy, then never leads to paying again.
 * Needed once after every start, and now and then. A few requests for a wallet without news. That something is final is only written down when enough
 * companies had it in the same block. The rest is found out later like for everything else.
 *
 * Nobody else can spend a coin of this wallet. A company that names such a payment without the signature of the wallet said something wrong, and going on with
 * it could pay for the same thing again. So its whole answer is left out, and another company is asked.
 */
export async function recover(book: Book, nodes: Nodes, network: BitcoinNetwork, finalBlocks: number): Promise<void> {
  const own = scriptOf(network, book.address);
  if (!own) throw new Error('Not an address on this network');
  const tip = await nodes.tip(), told = new Map<string, Map<string, Told>>(), rows = new Map<string, Row>(), gifts = new Map<string, Coin>(), lines: Line[] = [];
  // Another kind of address cannot have signed any record or payment of this format.
  if (own.length === 34 && own[0] === 0x51) await nodes.history(book.address, { skip: (id) => book.whole && book.knows(id), since: book.whole ? Math.max(0, book.at - finalBlocks - 3) : 0 }, (from) => {
    const list = new Map<string, Told>();
    return {
      hear: (t) => { list.set(t.id, { part: [...told.values()].map((l) => l.get(t.id)?.part).find(Boolean) ?? partOf(t, network, book.address, own), block: t.block ?? list.get(t.id)?.block ?? null, spends: t.ins.map(place), own: t.outs.flatMap((o, vout) => (equalBytes(o.script, own) ? [{ tx: t.id, vout, value: o.value }] : [])) }); },
      end: () => {
        told.set(from, list);
        // What one company leaves out, another one may say. So all of them are looked at again.
        const ours = new Set([...book.gifts.keys(), ...book.expected().map(place), ...[...told.values()].flatMap((l) => [...l.values()].flatMap((x) => x.own.map(place)))]);
        const wrong = [...told].filter(([, l]) => [...l.values()].some((x) => !x.part && x.spends.some((s) => ours.has(s)))).map(([company]) => company);
        for (const company of wrong) told.delete(company);
        return wrong;
      },
    };
  });
  for (const [from, list] of told) for (const [id, t] of list) {
    const row = rows.get(id) ?? { part: t.part, blocks: [] };
    if (t.block) row.blocks.push({ from, value: t.block });
    rows.set(id, row);
    if (t.block && (!t.part || t.part.t === 'other')) for (const c of t.own) if (c.value >= LEAST) gifts.set(place(c), c);
  }
  const block = (r: Row): number | null => { const [best, next] = grouped(r.blocks, (b) => `${b.height}:${b.hash}`); return best && best.companies.size >= nodes.need && !next ? best.value.height : null; };
  const deep = (height: number | null): height is number => height !== null && tip.height - height + 1 >= finalBlocks;
  for (const [key, c] of gifts) if (!book.gifts.has(key)) lines.push({ t: 'coin', ...c });
  const parents = new Map<string, { of: string; slots: number; fee: bigint }>();
  for (const [id, row] of rows) {
    const p = row.part, height = block(row);
    if (p?.t !== 'prepared' || book.knows(id)) continue;
    const last = p.outs.at(-1)!, change = equalBytes(last.script, own) ? last.value : 0n, outs = change ? p.outs.slice(0, -1) : p.outs;
    parents.set(id, { of: id, slots: outs.length, fee: p.fee });
    lines.push({
      t: 'prepare', of: id, tx: id, raw: height === null ? p.raw : '', fee: p.fee, change, at: height ?? tip.height, ins: p.ins,
      notes: outs.map((o) => ({ q: o.script.length === 34 && o.script[0] === 0x51 ? hex.encode(o.script.slice(2)) : '', value: o.value, to: hex.encode(o.script) })),
    });
    if (deep(height)) lines.push({ t: 'settled', of: id, tx: id, block: height });
  }
  for (const [id, row] of rows) {
    const p = row.part, height = block(row);
    if (p?.t !== 'written' || book.knows(id)) continue;
    const [first, ...extra] = p.ins, { tx: commit, vout } = first!, g = book.groupOf(commit);
    const parent = parents.get(commit) ?? (g && { of: g.id, slots: g.slots.length, fee: g.versions.find((v) => v.tx === commit)!.fee });
    // Paid for by some other wallet. It still counts as written, but this log has no part in its cost.
    if (!parent || vout >= parent.slots) continue;
    lines.push({ t: 'note', of: parent.of, vout, leaf: p.leaf, item: p.item, kind: p.kind, order: p.order });
    lines.push({ t: 'write', of: parent.of, vout, tx: id, commit, fee: p.fee, extra, back: p.back, at: height ?? tip.height });
    if (deep(height)) lines.push({ t: 'landed', of: parent.of, vout, tx: id, block: height, fee: p.fee + share(parent.fee, parent.slots, vout) });
  }
  if (!book.whole || tip.height > book.at) lines.push({ t: 'whole', at: tip.height });
  if (lines.length) book.add(...lines);
}
