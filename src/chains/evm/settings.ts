import type { NetworkId } from '../../connector';

export interface EvmSettings {
  network: NetworkId;
  chainId: number;
  testnet: boolean;
  /** Largest record, header included. */
  recordBytes: number;
  /** op-stack: a separate fee for the data, asked from the chain's own oracle. nitro: that fee is inside the gas, and there is no block limit, only a speed. */
  kind: 'plain' | 'op-stack' | 'nitro';
  /** TAR takes one part in this many of the room in blocks, measured over time. */
  share: number;
  /** Blocks whose share may be on its way at once. More than one only where blocks come faster than answers. */
  ahead: number;
  /** Room above the current price in the signed maximum. Only what the block asks is really paid. */
  headroomPercent: number;
  pollMs: number;
  /** Without a place in a block for this long, the fee is raised. */
  stuckMs: number;
  /** Records one wallet has waiting at the same time. Nodes keep only a few large ones for each wallet. */
  waiting: number;
  /** Wallets that together fill the share of the block. */
  writers: number;
  /** Highest price for each gas, and the highest tip in it. Above it nothing is sent, whatever a node says. */
  mostFee: bigint;
  mostTip: bigint;
}

const GWEI = 1_000_000_000n;

const base = { testnet: false, kind: 'plain', share: 4, ahead: 4, headroomPercent: 25, waiting: 4, mostFee: 5n * GWEI, mostTip: 5n * GWEI } as const;
const xlayer = { ...base, network: 'xlayer', chainId: 196, recordBytes: 125_000, kind: 'op-stack', pollMs: 400, stuckMs: 12_000, waiting: 8, writers: 5, mostTip: GWEI } as const;
// 124,000: four records then fit in a quarter of a block of 80 million gas.
const bnb = { ...base, network: 'bnb', chainId: 56, recordBytes: 124_000, pollMs: 300, stuckMs: 8_000, writers: 4 } as const;
// The test network takes 95,000 bytes for the whole signed transaction and refuses one more. 90,000 stays here until a larger one has landed on this network too.
const robinhood = { ...base, network: 'robinhood', chainId: 4663, recordBytes: 90_000, kind: 'nitro', pollMs: 400, stuckMs: 12_000, waiting: 2, writers: 2 } as const;
// 122,000 and not more: three records then fit in a quarter of a block of 60 million gas.
const ethereum = { ...base, network: 'ethereum', chainId: 1, recordBytes: 122_000, ahead: 1, headroomPercent: 40, pollMs: 2_000, stuckMs: 60_000, writers: 2, mostFee: 200n * GWEI } as const;

export const EVM: Partial<Record<NetworkId, EvmSettings>> = {
  xlayer, bnb, robinhood, ethereum,
  'xlayer-testnet': { ...xlayer, network: 'xlayer-testnet', chainId: 1952, testnet: true },
  'bnb-testnet': { ...bnb, network: 'bnb-testnet', chainId: 97, testnet: true },
  'robinhood-testnet': { ...robinhood, network: 'robinhood-testnet', chainId: 46630, testnet: true, recordBytes: 94_800 },
  'ethereum-sepolia': { ...ethereum, network: 'ethereum-sepolia', chainId: 11155111, testnet: true },
  'evm-local': { ...base, network: 'evm-local', chainId: 31337, testnet: true, recordBytes: 125_000, pollMs: 50, stuckMs: 3_000, writers: 3, mostFee: 200n * GWEI },
};
