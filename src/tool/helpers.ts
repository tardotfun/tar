import { hkdfSync } from 'node:crypto';
import { NeedsMoney, OverLimit, type Amount, type Connector, type Wallet } from '../connector';
import { newestBalance } from './earlier';
import { coins } from './money';
import { chainId, type Network } from './networks';
import { say } from './say';
import type { Part } from './state';

/** A node keeps only a few large transactions of one wallet waiting. More wallets write faster, and that is all they are for. */
export const MOST_WRITERS = 8;

/** Made from the key that pays and the item number, so that they can be made again after any stop and nobody has to keep them. */
export const helpersOf = (c: Connector, n: Network, wallet: Wallet, item: Uint8Array, writers: number): Promise<Wallet[]> =>
  Promise.all(Array.from({ length: writers - 1 }, (_, i) => c.fromSecret(new Uint8Array(hkdfSync('sha256', wallet.secret, item, `tarfun writer ${chainId(n)} ${i + 1}`, 32)))));

/** One wallet of the user, its helpers, and the money that moves between them. */
export class Helpers {
  constructor(private readonly c: Connector, private readonly n: Network, private readonly rpc: string[], private readonly main: Wallet, readonly all: Wallet[], private readonly part: Part, private readonly keep: () => void) {}

  /** The share is written down first. A payment that was signed before a stop is then asked for again with the same amount, and the connector finishes that one. */
  async fill(share: () => Promise<Amount>): Promise<void> {
    const { part } = this;
    if (part.filled?.length === this.all.length) return;
    part.emptied = false;
    part.filled ??= [];
    if (part.share === undefined) { part.share = String(await share()); this.keep(); }
    const amount = BigInt(part.share);
    if (amount <= 0n) return;
    await Promise.all(this.all.map(async (h, i) => {
      if (part.filled!.includes(i)) return;
      if (await newestBalance(this.n, this.rpc, h.address) === 0n) await this.c.transfer(this.main, h.address, amount);
      part.filled!.push(i);
      this.keep();
    }));
  }
  /** Sends back what is left in them. After this they can be filled again. Every one is looked at, because the notes can be an older copy. */
  async empty(): Promise<void> {
    const back = await Promise.all(this.all.map((h) => this.drain(h))), total = back.reduce((a, b) => a + b, 0n);
    Object.assign(this.part, { share: undefined, filled: undefined });
    this.keep();
    if (total) say(`${this.n.title}: ${coins(total, this.n)} came back from the other wallets.`);
  }
  /**
   * Asked again until nothing moves, because the connector answers with an older payment when that one was not reported before a stop. An empty wallet is asked
   * once as well. Its last payment can have been on its way at a stop, and then the connector waits until it is final and its fee is known.
   */
  private async drain(h: Wallet): Promise<Amount> {
    const seen = new Set<string>();
    let total = 0n;
    for (let have = await newestBalance(this.n, this.rpc, h.address); ;) {
      try {
        const { tx, sent } = await this.c.transfer(h, this.main.address, 'all');
        if (have > 0n && !seen.has(tx)) { seen.add(tx); total += sent; }
      } catch (e) { if (!(e instanceof NeedsMoney) || e instanceof OverLimit) throw e; }
      const now = await newestBalance(this.n, this.rpc, h.address);
      if (now === 0n || now >= have) break;
      have = now;
    }
    return total;
  }
}
