import { join } from 'node:path';
import { Journal, type Line } from '../chains/evm/journal';
import { big, Nodes, num, voices } from '../chains/evm/nodes';
import { chainId, type Network } from './networks';
import { count, Stop } from './say';

/** More would make the journal too large to read each time. */
const MOST = 200_000;
const ZERO = `0x${'0'.repeat(64)}`;

/** How many transactions the wallet has sent, as far as enough companies agree. */
export async function sentBy(n: Network, rpc: string[], address: string): Promise<number> {
  const used = await new Nodes(rpc, chainId(n)).agreed('eth_getTransactionCount', [address, 'latest'], num, String, 'how much a wallet has sent', 20_000);
  if (used > MOST) throw new Stop(`${address} has sent ${count(used)} transactions. Use a wallet with fewer, best one of its own for saving`);
  return used;
}
/**
 * An own wallet has sent other things before. The connector wants to know about each of its numbers, and looking them up needs a node with all old states,
 * which public ones are not. `before` is how much the wallet had sent when this save began, so those numbers belong to other programs and are written down as that.
 *
 * What came later and is not in the journal can be of this save, because the notes can be lost, cut off or an older copy. The connector looks for it on the chain.
 */
export async function markEarlier(n: Network, rpc: string[], address: string, folder: string, seal: Uint8Array, { before, begun }: { before: number; begun: boolean }): Promise<void> {
  const nodes = new Nodes(rpc, chainId(n)), used = await sentBy(n, rpc, address), waiting = Math.max(used, ...voices(await nodes.every('eth_getTransactionCount', [address, 'pending'], num)).map((v) => v.value));
  const journal = new Journal(join(folder, 'evm', String(chainId(n))), address, seal);
  try {
    const known = new Set(journal.lines.map((l) => l.n)), own = new Set(journal.lines.filter((l) => l.e === 'try').map((l) => l.n));
    // Without any notes of its own it cannot tell, and the connector waits until such a number is decided.
    if (own.size || !begun) for (let k = used; k < waiting; k++) if (!own.has(k)) throw new Stop(`${address} has a transaction on its way that is not part of this save. Wait until it is done, and use this wallet for nothing else meanwhile`);
    const lines: Line[] = [];
    for (let k = 0; k < Math.min(before, used); k++) if (!known.has(k)) lines.push(
      { n: k, e: 'found', w: { t: 'other' }, a: { tx: ZERO, gas: '0', maxFee: '0', tip: '0', value: '0', extra: '0', blank: 'false' } },
      { n: k, e: 'final', tx: ZERO, block: 0, cost: '0', ok: true },
    );
    if (lines.length) journal.add(...lines);
  } finally { journal.close(); }
}
/** What the wallet holds in the newest block, as far as two companies reach. The connector also asks for the balance at the final block, and few nodes keep that. */
export const newestBalance = (n: Network, rpc: string[], address: string): Promise<bigint> => new Nodes(rpc, chainId(n)).least(async (node) => big(await node.call('eth_getBalance', [address, 'latest'])), 'a balance');
