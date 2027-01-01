// One whole save, the way a real one goes: data, index, closing. Also runs as its own program, so that a test can really kill it.
import { createHash } from 'node:crypto';
import type { Landed, Wallet } from '../src/connector';
import { createBitcoin, type BitcoinConnector, type BitcoinSettings } from '../src/chains/bitcoin/index';
import { bytesSource, CopyIndex, dataRecords, measure, type Opening } from '../src/format/index';

export const sha = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');
/** The same bytes for the same number, and nothing that packs well. */
export function sample(length: number, seed: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let at = 0, n = 0; at < length; n++) { const part = createHash('sha256').update(`${seed}:${n}`).digest(); out.set(part.subarray(0, Math.min(32, length - at)), at); at += 32; }
  return out;
}
export async function save(c: BitcoinConnector, wallet: Wallet, item: Uint8Array, data: Uint8Array, most: bigint): Promise<{ id: string; landed: Landed[] }> {
  const source = bytesSource(data), measured = await measure(source), { maxContent } = await c.rates();
  const opening: Opening = { writers: [wallet.address], size: data.length, hash: measured.hash, orig: data.length, piece: maxContent, pack: 'none', type: 'application/octet-stream', name: 'sample', payer: wallet.address };
  const copy = new CopyIndex(c.network, item, opening, measured.blocks), landed: Landed[] = [];
  const keep = (l: Landed) => { copy.add(l); landed.push(l); };
  for (const l of await c.landed([wallet.address], item)) keep(l);
  const options = { wallets: [wallet], done: landed, onLanded: keep, budget: () => most - landed.reduce((n, l) => n + l.fee, 0n) };
  await c.send(dataRecords({ item, opening, data: source, blocks: measured.blocks, skip: (k, n) => copy.has(k, n) }), options);
  await c.send(copy.indexRecords(), options);
  if (!copy.closingAt) await c.send([copy.closingRecord()], options);
  return { id: copy.id(), landed };
}

if (import.meta.main) {
  const { settings, secret, item, length, seed, most } = JSON.parse(process.argv[2]!) as { settings: BitcoinSettings; secret: string; item: string; length: number; seed: number; most: string };
  const c = createBitcoin(settings), wallet = await c.fromSecret(Uint8Array.from(Buffer.from(secret, 'hex')));
  await save(c, wallet, Uint8Array.from(Buffer.from(item, 'hex')), sample(length, seed), BigInt(most));
  await c.close();
}
