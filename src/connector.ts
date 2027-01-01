// One shape for every chain. A connector never decides about money or about the order of work. The caller does.
export type NetworkId =
  | 'solana' | 'xlayer' | 'bnb' | 'robinhood' | 'ethereum' | 'bitcoin'
  | 'solana-devnet' | 'solana-testnet' | 'xlayer-testnet' | 'bnb-testnet' | 'robinhood-testnet' | 'ethereum-sepolia' | 'bitcoin-testnet4'
  | 'solana-local' | 'evm-local' | 'bitcoin-local';

/** Smallest units of the chain's own coin: lamports, wei, satoshi. */
export type Amount = bigint;
export interface Wallet { address: string; secret: Uint8Array }
/** One record of the format: 25-byte header included. */
export interface RecordBytes { kind: 1 | 2 | 3 | 4 | 5; order: number; bytes: Uint8Array }
export interface Landed { kind: number; order: number; tx: string; block: number; fee: Amount }

export interface Rates {
  network: NetworkId; readAt: number;
  /** Largest content after the 25-byte header. */
  maxContent: number;
  /** Cost of one record with this many content bytes, at current prices, busy-time fee included. */
  recordCost(contentBytes: number): Amount;
  /** Paid once for each save: funding, minimum balance, sweeping back. */
  fixedCost: Amount;
  /** Part of fixedCost that comes back with the refund. */
  returned: Amount;
  /** Pieces a second TAR allows itself, at most a quarter of each block. */
  piecesPerSecond: number;
  finalSeconds: number;
}

export interface SendOptions {
  /** The first wallet is the main one. It signs the opening, index and closing records. */
  wallets: Wallet[];
  /** Records already on the chain, so nothing is paid twice. */
  done?: Landed[];
  onLanded(l: Landed): void | Promise<void>;
  /** Highest total this send may still spend. Reaching it pauses with NeedsMoney. */
  budget(): Amount;
  signal?: AbortSignal;
}
export class NeedsMoney extends Error { constructor(public needed: Amount) { super('The price is above the budget'); } }
/** The fee of a payment would go over what the caller allows for payments. Nothing was signed for it, and more money in the wallet would change nothing. */
export class OverLimit extends NeedsMoney {}
/** A payment to a contract. `data` goes along, `gas` is the most it may use. On Bitcoin `data` is at most 80 bytes that are written beside the payment, and `gas` is 0. */
export interface Call { data: string; gas: number }
/** A payment with a call is over and nothing of it can still land: nothing was ever signed for it, or it landed and failed. `fee` is what that cost. A new one may be made. */
export class CallFailed extends Error { constructor(what: string, readonly fee: Amount) { super(what); } }

export interface Connector {
  readonly network: NetworkId;
  readonly testnet: boolean;
  rates(): Promise<Rates>;
  newWallet(): Promise<Wallet>;
  fromSecret(secret: Uint8Array): Promise<Wallet>;
  validAddress(address: string): boolean;
  balance(address: string): Promise<{ final: Amount; pending: Amount }>;
  /**
   * What a wallet has in work and `balance` does not show: `ready` is prepared for records, or already used by records that are not final yet, `change` is
   * its own change that is not final. Zero for networks that prepare nothing. Works right after a restart, from the journal and the nodes.
   * On Bitcoin `balance.pending` already holds the change, so `change` is 0 there and nothing is counted twice.
   */
  inWork?(address: string): Promise<{ ready: Amount; change: Amount }>;
  /**
   * Amount 'all' sends everything and leaves nothing behind. Returns the transaction. With a call the amount is exact, and the same wallet, place, amount
   * and data are paid only once, however often they are asked for. NeedsMoney then means that nothing was signed.
   */
  transfer(from: Wallet, to: string, amount: Amount | 'all', call?: Call): Promise<{ tx: string; sent: Amount; fee: Amount }>;
  /**
   * The most that a payment using `gas` can cost now, a data fee of the network included. That much has to stay in the wallet beside the amount.
   * On Bitcoin it depends on the coins that lie at the address `from`.
   */
  callCost?(gas: number, from?: string): Promise<Amount>;
  /**
   * Only for networks that prepare amounts for records. Brings everything that is prepared and not used to the wallet's own address, and returns when that
   * is final. Null when there is nothing worth bringing. Can be called again after a restart at any moment.
   */
  gather?(from: Wallet): Promise<{ fee: Amount } | null>;
  /** Writes every record until each one is final. Retries stuck ones without paying twice. */
  send(records: AsyncIterable<RecordBytes>, options: SendOptions): Promise<void>;
  /** After a restart: what these wallets already wrote for this item, read from the chain itself. */
  landed(writers: string[], item: Uint8Array): Promise<Landed[]>;
  /** One record by transaction, with who signed it. Null when missing or failed. */
  read(tx: string, block?: number): Promise<{ bytes: Uint8Array; signer: string; block: number; tx: string } | null>;
  /** Every record of these writers between two blocks, for chains with address history. */
  history?(writer: string, fromBlock: number, toBlock: number): AsyncIterable<{ bytes: Uint8Array; signer: string; block: number; tx: string }>;
  height(): Promise<number>;
  /**
   * For a caller with one limit for everything: the fees of these wallets for this item, by what was written down here, with what still waits at its highest.
   * `other` is the part that is final and belongs to no record that landed.
   */
  costs?(wallets: string[], item: Uint8Array): { all: Amount; other: Amount };
  close?(): Promise<void>;
}
