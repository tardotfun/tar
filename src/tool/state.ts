import { createHash, createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, writeSync } from 'node:fs';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { Changed, List, readList } from '../chains/list';
import type { Landed, NetworkId } from '../connector';
import { NETWORKS, parseId, type Opening } from '../format';
import { chainId, network } from './networks';
import { Stop } from './say';
import { isPath } from './wallets';

/** One network of a save. Amounts are in the smallest unit, as text. */
export interface Part {
  opening: Opening;
  /** Where the key of the wallet is, never the key. */
  wallet: string;
  /** The highest that may be spent in all, and what was expected. */
  most: string; price: string;
  /** Set before the first transaction is signed. From then on the chain is asked first. */
  sending: boolean;
  /** EVM: how much the wallet had sent before this save. */
  before?: number;
  /** Own nodes were named. Their addresses are not kept, because they can hold an access key. */
  ownNodes: boolean;
  /** EVM: wallets that write side by side, what each of the helping ones gets, which of them have it, what moving it cost, and whether the rest is back for good. */
  writers?: number; share?: string; filled?: number[]; moved?: string; emptied?: boolean;
  /** Bitcoin: what was set aside and not used is back. */
  gathered?: boolean;
  id?: string; readBack?: boolean; paid?: string;
  /** Shows that this was written with the key of the wallet. */
  seal?: string;
}
export interface State {
  v: 1; item: string;
  /** The person said yes to the price. */
  agreed: boolean;
  parts: Partial<Record<NetworkId, Part>>;
}

/** Where something really is, past all links and with the letters that the disk uses. */
const real = (path: string): string => realpathSync.native(path);
/** Lies in this folder at any depth, or is the same. */
export const isInside = (path: string, folder: string): boolean => `${real(path)}${sep}`.startsWith(`${real(folder)}${sep}`);

const whole = (fd: number, bytes: Uint8Array): void => { for (let done = 0; done < bytes.length;) done += writeSync(fd, bytes, done); fsyncSync(fd); };
function put(path: string, bytes: Uint8Array): void {
  rmSync(`${path}.new`, { recursive: true, force: true });
  const fd = openSync(`${path}.new`, 'wx', 0o600);
  try { whole(fd, bytes); } finally { closeSync(fd); }
  renameSync(`${path}.new`, path);
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
/** How an address looks. Names of lists are made from it, and it is shown before the seal is checked. */
const ADDRESS = { solana: /^[1-9A-HJ-NP-Za-km-z]{32,44}$/, evm: /^0x[0-9a-fA-F]{40}$/, bitcoin: /^[a-z0-9]{14,90}$/ };
/** Enough to look for the wallet. Everything else is believed when the seal is right. The path of a key is always written in full and holds no breaks of a line, so others came from somewhere else. */
const isPart = (name: string, v: unknown): boolean => isObject(v) && typeof v.wallet === 'string' && isAbsolute(v.wallet) && isPath(v.wallet) && typeof v.most === 'string'
  && isObject(v.opening) && Array.isArray(v.opening.writers) && v.opening.writers.length > 0 && v.opening.writers.every((w) => typeof w === 'string' && ADDRESS[network(name).family].test(w))
  && (v.writers === undefined || (Number.isInteger(v.writers) && (v.writers as number) >= 1 && (v.writers as number) <= 8));
const isState = (v: unknown): v is State => isObject(v) && v.v === 1 && typeof v.item === 'string' && /^[0-9a-f]{32}$/.test(v.item) && typeof v.agreed === 'boolean'
  && isObject(v.parts) && Object.keys(v.parts).length > 0 && Object.entries(v.parts).every(([name, part]) => Object.hasOwn(NETWORKS, name) && isPart(name, part));
const isId = (text: string): boolean => { try { parseId(text); return true; } catch { return false; } };

/** Everything that this tool makes in the folder, apart from the IDs. The names of networks come from the list in the code and never from the notes. */
const WORK = ['save.json', 'stored', 'plain', 'packed', 'blocks', 'evm', 'bitcoin', ...Object.keys(NETWORKS).flatMap((n) => [`${n}.log`, `back-${n}`])];

/**
 * Beside the data. Holds everything that is needed to go on after a stop at any moment. There are no keys in it.
 *
 * Such a folder can also come from another person, together with the data and a key. So three things hold for it. A wallet counts only when it was given by hand on
 * this computer. Every network carries a seal that is made with the key of its wallet and covers all of save.json, and so does each line of the lists, which grow
 * all the time. And what it says about the chain is only where to look, so the chain is always asked. Until all seals were checked no node is asked, and nothing in
 * the folder is opened for writing or deleted.
 */
export class Folder {
  readonly path: string;
  private readonly seals = new Map<NetworkId, Uint8Array>();
  private sum?: string;
  constructor(readonly data: string) { this.path = `${resolve(data)}.tarfun`; }
  at(name: string): string { return join(this.path, name); }
  make(): void { mkdirSync(this.path, { recursive: true, mode: 0o700 }); }
  private sync(): void { const d = openSync(this.path, 'r'); try { fsyncSync(d); } catch { /* not every system can */ } finally { closeSync(d); } }

  /** `plain`: nothing is read before the whole folder was looked through for links. */
  read(plain = false): State | null {
    const own = lstatSync(this.path, { throwIfNoEntry: false });
    if (own && !own.isDirectory()) throw new Stop(`${this.path} is a link or no folder, and the notes of a save belong there. Move it away first`);
    const notes = lstatSync(this.at('save.json'), { throwIfNoEntry: false });
    if (!notes) return null;
    if (plain) this.checkPlain();
    try { const s: unknown = notes.isFile() && JSON.parse(readFileSync(this.at('save.json'), 'utf8')); if (isState(s)) return s; } catch { /* said below */ }
    throw new Stop(`This version cannot read the notes of a save in ${this.path}. Nothing was paid and nothing was deleted. Move that folder away when you do not need it`);
  }
  private seal(state: State, network: NetworkId, key: Uint8Array): Buffer {
    this.sum ??= createHash('sha256').update(this.blocks).digest('hex');
    const parts = Object.fromEntries(Object.entries(state.parts).map(([name, part]) => [name, { ...part, seal: undefined }]));
    return createHmac('sha256', key).update(JSON.stringify([state.v, state.item, state.agreed, network, parts, this.sum])).digest();
  }
  /** From now on the notes are also sealed with the key of this wallet. */
  sealWith(network: NetworkId, secret: Uint8Array): void { this.seals.set(network, new Uint8Array(hkdfSync('sha256', secret, '', 'tarfun notes', 32))); }
  /** The notes were written with this wallet, and nobody changed them since. */
  isSealed(state: State, network: NetworkId): boolean {
    const said = Buffer.from(String(state.parts[network]!.seal), 'hex');
    try { const right = this.seal(state, network, this.seals.get(network)!); return said.length === right.length && timingSafeEqual(said, right); } catch { return false; }
  }
  /** The key for the lists of one network. Lists of another save with the same wallet have another one. */
  listKey(network: NetworkId, item: string): Uint8Array { return new Uint8Array(createHmac('sha256', this.seals.get(network)!).update(JSON.stringify(['lists', item, network])).digest()); }
  /** Every list that going on with this network would believe was written here. */
  checkLists({ item, parts }: State, id: NetworkId): void {
    const n = network(id), key = this.listKey(id, item), { writers } = parts[id]!.opening;
    const lists = n.family === 'evm' ? writers.map((w) => join('evm', String(chainId(n)), `${w.toLowerCase()}.log`)) : n.family === 'bitcoin' ? writers.map((w) => join('bitcoin', `${id}-${w}.jsonl`)) : [];
    for (const name of [...lists, `${id}.log`]) try { readList(this.at(name), key); } catch (e) {
      if (!(e instanceof Changed)) throw e;
      throw new Stop(`The list ${this.at(name)} was changed after this tool wrote it. Nothing was paid and nothing was deleted. When you did not begin this save, move ${this.path} away. When it is yours and the disk was at fault, move that list away, and tarfun resume looks on the network for what was sent`);
    }
  }
  /** Keys are never in the notes, so one that is came with them. */
  checkOutside(path: string): void {
    if (isInside(path, this.path)) throw new Stop(`The key at ${path} lies in the notes of this save, and this tool never puts one there. Nothing was paid and nothing was deleted. When you did not begin this save, move ${this.path} away`);
  }
  /** This tool makes no links. One that came from somewhere else could lead it to any other place, and a second name can be the name of other data. */
  private checkPlain(): void {
    const look = (folder: string): void => { for (const name of readdirSync(folder)) {
      const path = join(folder, name), s = lstatSync(path);
      if (s.isDirectory()) look(path);
      else if (!s.isFile()) throw new Stop(`${path} is a link, which this tool never puts into the notes of a save. Nothing was paid and nothing was deleted. When you did not begin this save, move ${this.path} away`);
      else if (s.nlink > 1) throw new Stop(`${path} has a second name on this disk, and changing it could change other data of yours. Nothing was paid and nothing was deleted. When you did not begin this save, move ${this.path} away. When it is yours, put a copy of that folder in its place`);
    } };
    look(this.path);
  }
  /** A network that is done already and was not opened again keeps its old seal, which is not needed any more. */
  write(state: State): void {
    for (const [network, key] of this.seals) state.parts[network]!.seal = this.seal(state, network, key).toString('hex');
    put(this.at('save.json'), Buffer.from(JSON.stringify(state, null, 1)));
    this.sync();
  }
  get blocks(): Uint8Array { return new Uint8Array(readFileSync(this.at('blocks'))); }
  set blocks(b: Uint8Array) { put(this.at('blocks'), b); this.sum = undefined; }

  /** What landed, one line each. The chain is always asked as well, so a lost line costs nothing. */
  landed(network: NetworkId, item: string): { old: Landed[]; add(l: Landed): void; close(): void } {
    const list = new List(this.at(`${network}.log`), this.listKey(network, item)), old = list.lines.map((text) => { const l = JSON.parse(text); return { ...l, fee: BigInt(l.fee) } as Landed; });
    let waiting: string[] = [], timer: ReturnType<typeof setTimeout> | null = null;
    const flush = () => { if (timer) clearTimeout(timer); timer = null; if (waiting.length) { const texts = waiting; waiting = []; list.add(texts, false); } };
    return { old, add: (l) => { waiting.push(JSON.stringify({ ...l, fee: String(l.fee) })); if (waiting.length > 1_000) flush(); else timer ??= setTimeout(flush, 300); }, close: () => { flush(); list.close(); } };
  }

  /** The IDs of every save of this data that was finished. */
  get saved(): string[] { return lstatSync(this.at('saved.txt'), { throwIfNoEntry: false })?.isFile() ? readFileSync(this.at('saved.txt'), 'utf8').split('\n').filter(isId) : []; }
  remember(id: string): void { if (!this.saved.includes(id)) { put(this.at('saved.txt'), Buffer.from([...this.saved, id].join('\n') + '\n')); this.sync(); } }
  /** Takes away what this tool made, except the IDs. What others put there stays. */
  clear(): void {
    if (!existsSync(this.path)) return;
    for (const name of WORK) for (const path of [this.at(name), this.at(`${name}.new`)]) rmSync(path, { recursive: true, force: true });
    if (!this.saved.length) try { rmdirSync(this.path); } catch { /* something else is in it */ }
  }
}
