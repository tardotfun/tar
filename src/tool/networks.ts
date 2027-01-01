import { createBitcoin, type NodeSetting } from '../chains/bitcoin';
import { createEvm, EVM } from '../chains/evm';
import { company } from '../chains/evm/votes';
import { createSolana } from '../chains/solana';
import type { Connector, NetworkId } from '../connector';
import { family, NETWORKS, type Family } from '../format';
import { Stop } from './say';

export interface Network { id: NetworkId; title: string; coin: string; decimals: number; family: Family; main: boolean; onThis: boolean; nodes: string[] }

/** Public nodes of different companies. They are free and slow, and they can stop or change their limits at any time. */
const list: [NetworkId, string, string, string[]][] = [
  ['solana', 'Solana', 'SOL', ['https://api.mainnet-beta.solana.com', 'https://solana-rpc.publicnode.com']],
  ['bnb', 'BNB Chain', 'BNB', ['https://bsc-dataseed.bnbchain.org', 'https://bsc-rpc.publicnode.com', 'https://public-bsc.nownodes.io']],
  ['xlayer', 'X Layer', 'OKB', ['https://rpc.xlayer.tech', 'https://xlayer-rpc.publicnode.com', 'https://xlayer.drpc.org']],
  ['robinhood', 'Robinhood Chain', 'ETH', ['https://rpc.mainnet.chain.robinhood.com', 'https://robinhood-rpc.publicnode.com', 'https://robinhood.drpc.org']],
  ['ethereum', 'Ethereum', 'ETH', ['https://ethereum-rpc.publicnode.com', 'https://public-eth.nownodes.io', 'https://eth.rpc.blxrbdn.com']],
  ['bitcoin', 'Bitcoin', 'BTC', ['https://blockstream.info/api', 'https://mempool.space/api', 'https://mempool.emzy.de/api', 'https://btcscan.org/api']],
  ['solana-devnet', 'Solana devnet', 'SOL', ['https://api.devnet.solana.com']],
  ['solana-testnet', 'Solana testnet', 'SOL', ['https://api.testnet.solana.com', 'https://solana-testnet-rpc.publicnode.com']],
  ['bnb-testnet', 'BNB Chain testnet', 'tBNB', ['https://bsc-testnet-rpc.publicnode.com', 'https://data-seed-prebsc-1-s1.bnbchain.org:8545', 'https://bsc-testnet.drpc.org']],
  ['xlayer-testnet', 'X Layer testnet', 'OKB', ['https://testrpc.xlayer.tech', 'https://xlayer-testnet.drpc.org']],
  ['robinhood-testnet', 'Robinhood Chain testnet', 'ETH', ['https://rpc.testnet.chain.robinhood.com', 'https://robinhood-testnet.drpc.org']],
  ['ethereum-sepolia', 'Ethereum Sepolia', 'ETH', ['https://ethereum-sepolia-rpc.publicnode.com', 'https://sepolia.drpc.org']],
  ['bitcoin-testnet4', 'Bitcoin testnet4', 'tBTC', ['https://blockstream.info/testnet4/api', 'https://mempool.space/testnet4/api']],
  ['solana-local', 'Solana on this computer', 'SOL', []],
  ['evm-local', 'EVM on this computer', 'ETH', []],
  ['bitcoin-local', 'Bitcoin on this computer', 'BTC', []],
];
const DECIMALS: Record<Family, number> = { solana: 9, evm: 18, bitcoin: 8 };
export const networks = new Map<string, Network>(list.map(([id, title, coin, nodes]) => [id, { id, title, coin, nodes, family: family(id), decimals: DECIMALS[family(id)], main: !/-/.test(id), onThis: id.endsWith('-local') }]));
export function network(id: string): Network {
  return networks.get(id) ?? (() => { throw new Stop(`There is no network named ${id.slice(0, 40)}. The names are ${Object.keys(NETWORKS).join(', ')}`); })();
}

export interface Nodes { all: string[]; /** Who runs them. */ companies: number; given: number; note?: string }
/** The nodes for one network: the given ones, or public ones. Saving on a main network takes two companies, so public ones are added to a single given one. */
export function nodesOf(n: Network, given: string[], saving: boolean): Nodes {
  const companies = (all: string[]) => new Set(all.map(company)).size;
  if (!given.length) {
    if (!n.nodes.length) throw new Stop(`${n.title} needs the address of a node, so add --node ${n.id}=http://127.0.0.1:<port>`);
    const c = companies(n.nodes);
    return { all: n.nodes, companies: c, given: 0, note: c < 2 ? `One public node is known for ${n.title}, and its word is taken. Name another one with --node ${n.id}=<address>` : undefined };
  }
  if (companies(given) > 1) return { all: given, companies: companies(given), given: given.length };
  if (!saving || !n.main) return { all: given, companies: 1, given: given.length, note: saving ? `There is one node to trust on ${n.title}. A second one of another company would be asked as well` : undefined };
  const more = n.nodes.filter((u) => company(u) !== company(given[0]!));
  return { all: [...given, ...more], companies: 1 + companies(more), given: given.length, note: `Two companies have to say the same on ${n.title}, and public nodes are asked beside yours` };
}

/** Esplora answers a plain address with the height, and a Bitcoin Core node refuses it. One that is busy or down says nothing about what it is, so it is asked again. After that its address decides, because the servers of Esplora end in /api. */
async function bitcoinNode(address: string): Promise<NodeSetting> {
  const url = new URL(address), user = decodeURIComponent(url.username), password = decodeURIComponent(url.password);
  url.username = url.password = '';
  if (!user) {
    for (let tries = 0; tries < 4; tries++) {
      if (tries) await Bun.sleep(500 * 2 ** tries);
      const answer = await fetch(`${address.replace(/\/$/, '')}/blocks/tip/height`, { headers: { 'user-agent': 'esplora-client/1' }, signal: AbortSignal.timeout(15_000) }).then(async (r) => ({ status: r.status, text: (await r.text()).trim() }), () => null);
      if (answer && /^\d{1,9}$/.test(answer.text)) return { kind: 'esplora', url: address };
      if (answer && answer.status !== 429 && answer.status < 500) return { kind: 'core', url: address };
    }
    return { kind: /\/api\/?$/.test(url.pathname) ? 'esplora' : 'core', url: address };
  }
  // A name and a password belong to an own node, and that one may follow the coins of a wallet.
  return { kind: 'core', url: url.href, user, password, wallets: true };
}

export interface ConnectOptions { /** For what was signed and sent, and the key that seals it. */ folder: string; seal?: Uint8Array; /** What payments of this save may still cost. */ left?(): bigint; perSecond?: number; direct?: string; writers?: number; /** Told once when it waits for a second company. */ onWait?(why: string): void }
/** Nobody else uses the folder meanwhile, because a command marks its data in the home folder first. */
export async function connect(n: Network, nodes: Nodes, o: ConnectOptions): Promise<Connector> {
  if (n.family === 'solana') return createSolana({ network: n.id as 'solana', rpc: nodes.all, rpcPerSecond: o.perSecond, onWait: o.onWait, ...(o.direct ? { route: 'both', direct: { program: o.direct } } : {}) });
  if (n.family === 'evm') return createEvm({ network: n.id, rpc: nodes.all, journal: `${o.folder}/evm`, writersPerItem: o.writers ?? 1, seal: o.seal, alone: true, left: o.left });
  return createBitcoin({ network: n.id as 'bitcoin', nodes: await Promise.all(nodes.all.map(bitcoinNode)), logs: `${o.folder}/bitcoin`, seal: o.seal, alone: true, left: o.left });
}
export const chainId = (n: Network): number => EVM[n.id]!.chainId;
