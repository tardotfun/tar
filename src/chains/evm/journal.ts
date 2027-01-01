// What each wallet has signed, written down before it is sent. No keys are in here.
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, unlinkSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { keccak256 } from 'viem';
import { List } from '../list';
import type { Hex } from './nodes';

export type Work =
  | { t: 'record'; item: string; kind: number; order: number; sha: string }
  /** `data` is the hash of what goes to a contract together with the payment. */
  | { t: 'move'; to: string; amount: string; data?: string }
  /** Takes a number whose first transaction is unknown, so that the wallet can go on. */
  | { t: 'fill' }
  | { t: 'other' };
/** blank: sent only to use up the number, without the data or the payment that was meant for it. */
export interface Attempt { tx: Hex; gas: bigint; maxFee: bigint; tip: bigint; value: bigint; extra: bigint; blank: boolean }
export type Line =
  | { n: number; e: 'try'; w: Work; a: Record<keyof Attempt, string> }
  /** Found on the chain and not known before. */
  | { n: number; e: 'found'; w: Work; a: Record<keyof Attempt, string> }
  | { n: number; e: 'final'; tx: string; block: number; cost: string; ok: boolean }
  | { n: number; e: 'taken' }
  | { n: number; e: 'told' };

const syncDirectory = (path: string): void => { const d = openSync(path, 'r'); try { fsyncSync(d); } finally { closeSync(d); } };

/** Signed bytes lie beside the list, one for each transaction. */
const KEPT = /^(\d+)-[0-9a-f]{16}$/;

export class Journal {
  private readonly list: List;
  private readonly raws: string;
  private closed = false;
  readonly lines: Line[];

  /** `seal` is a key that nobody else has. Then lines of somebody else are noticed, and the list is not opened. */
  constructor(directory: string, address: string, seal?: Uint8Array) {
    const name = address.toLowerCase();
    this.raws = join(directory, name);
    mkdirSync(this.raws, { recursive: true, mode: 0o700 });
    this.list = new List(join(directory, `${name}.log`), seal);
    this.lines = this.list.lines.map((l) => JSON.parse(l));
    this.list.lines.length = 0;
  }
  add(...lines: Line[]): void {
    if (this.closed) throw new Error('This journal is closed');
    this.list.add(lines.map((l) => JSON.stringify(l)));
  }

  private at(nonce: number, tx: string): string { return join(this.raws, `${nonce}-${tx.slice(2, 18)}`); }
  keep(nonce: number, tx: string, raw: Hex): void {
    const fd = openSync(this.at(nonce, tx), 'w', 0o600);
    const bytes = Buffer.from(raw.slice(2), 'hex');
    try { for (let done = 0; done < bytes.length;) done += writeSync(fd, bytes, done); fsyncSync(fd); } finally { closeSync(fd); }
    syncDirectory(this.raws);
  }
  /** The bytes of exactly this transaction. Others in their place count as missing. */
  kept(nonce: number, tx: string): Hex | null {
    try { const raw: Hex = `0x${readFileSync(this.at(nonce, tx)).toString('hex')}`; return keccak256(raw) === tx ? raw : null; } catch { return null; }
  }
  drop(nonce: number, txs: string[]): void {
    for (const tx of txs) try { unlinkSync(this.at(nonce, tx)); } catch { /* already gone */ }
  }
  /** Removes signed bytes that no open line needs any more. Nothing with another name is touched. */
  tidy(needed: (nonce: number) => boolean): void {
    for (const name of readdirSync(this.raws)) { const [, nonce] = KEPT.exec(name) ?? []; if (nonce !== undefined && !needed(Number(nonce))) unlinkSync(join(this.raws, name)); }
  }
  close(): void { if (!this.closed) { this.closed = true; this.list.close(); } }
}
