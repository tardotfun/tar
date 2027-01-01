import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { hold } from '../chains/lock';
import { NeedsMoney, OverLimit, type Connector, type Landed, type NetworkId, type Rates, type RecordBytes, type Wallet } from '../connector';
import { checkDraft, CopyIndex, dataRecords, fromHex, KIND, newItemNumber, pathSource, pieceCount, sameBytes, toHex, type Opening } from '../format';
import { hashOf, makeReady, room, withKey, type Ready, type Words } from './data';
import { markEarlier, newestBalance, sentBy } from './earlier';
import { Helpers, helpersOf } from './helpers';
import { keyText } from './key';
import { isKnown, know } from './known';
import { allOf, coins, parseCoins, priceOf, recordsOf, type Left } from './money';
import { connect, network, nodesOf, type Network, type Nodes } from './networks';
import { NotFound, NotValid, readItem, readPieces } from './reader';
import { ask, count, many, progress, say, Stop, table, time, whisper } from './say';
import { Folder, isInside, type Part, type State } from './state';
import { temporary } from './temporary';
import { exists, readWallet } from './wallets';

export interface Choices {
  on: string[]; nodes: Map<string, string[]>; wallets: Map<string, string>;
  /** Highest price for each network, or under '' when there is one network. */
  most: Map<string, string>;
  yes: boolean; locked: boolean; keyTo?: string; words: Words; perSecond?: number; direct?: string;
  /** Wallets that write side by side on an EVM network. */
  writers?: number;
  /** Also saves what looks like a key. */
  withKeys?: boolean;
  /** Ends a save that was stopped and brings back what is set aside for it. */
  giveUp?: boolean;
}
/** One network, ready to be used. */
interface Way { n: Network; nodes: Nodes; c: Connector; rates: Rates }

const more = (a: bigint, b: bigint): bigint => (a > b ? a : b), less = (a: bigint, b: bigint): bigint => (a < b ? a : b);
const one = async function* (records: Iterable<RecordBytes>): AsyncGenerator<RecordBytes> { yield* records; };
/** Each request of a public Solana node counts, and it answers only so many of one person. */
const PUBLIC_PER_SECOND = 5;
const ADDRESS: Record<Network['family'], number> = { solana: 44, evm: 42, bitcoin: 62 };

/** `notes` are missing while nothing is saved. */
async function ways(list: Network[], ch: Choices, folder: string, notes?: { folder: Folder; state: State }, writers = (_: Network): number => ch.writers ?? 1): Promise<Way[]> {
  const built = join(import.meta.dir, '../../bin/tar-direct'), direct = ch.direct ?? (existsSync(built) ? built : undefined);
  if (ch.direct && !await exists(ch.direct)) throw new Stop(`There is no program at ${ch.direct}`);
  const opened: Connector[] = [];
  try {
    return await Promise.all(list.map(async (n) => {
      const nodes = nodesOf(n, ch.nodes.get(n.id) ?? [], notes !== undefined), c: Connector = await connect(n, nodes, { folder, ...(notes && { seal: notes.folder.listKey(n.id, notes.state.item), left: () => leftOf(c, notes.state, n.id) }), direct, writers: n.family === 'evm' ? writers(n) : 1, perSecond: ch.perSecond ?? (n.family === 'solana' && !nodes.given ? PUBLIC_PER_SECOND : undefined), onWait: (text) => say(`${n.title}: ${why(new Error(text))} You can also press Ctrl-C twice, and tarfun resume goes on later. Another node can be named then with --node ${n.id}=<address>.`) });
      opened.push(c);
      return { n, nodes, c, rates: await c.rates().catch((e: Error) => { throw new Stop(`${n.title} cannot be used now. ${why(e)}`); }) };
    }));
  } catch (e) { await Promise.all(opened.map((c) => c.close?.())); throw e; }
}
/** What payments between the own wallets can still cost. Everything that was signed for this save counts, and what waits counts at its highest. */
const leftOf = (c: Connector, { item, parts }: State, id: NetworkId): bigint => { const part = parts[id]; return part ? BigInt(part.most) - c.costs!(part.opening.writers, fromHex(item)).all : 0n; };
const close = (list: Way[]): Promise<unknown> => Promise.all(list.map((w) => w.c.close?.().catch(() => {})));
const chosen = (ch: Choices): Network[] => {
  if (!ch.on.length) throw new Stop('Say where to save with --on solana, or name several networks with a comma between them');
  return [...new Set(ch.on)].map(network);
};

/** What the network takes for these records. Bitcoin also prepares them in transactions of their own, and helping wallets are filled and emptied. */
const expected = (w: Way, o: Opening, left: Left): bigint => priceOf(w.n.id, w.rates, o, left) + (w.n.family === 'bitcoin' || o.writers.length > 1 ? w.rates.fixedCost - w.rates.returned : 0n);
/** Has to be in the wallet while this runs, and is not spent. */
const held = (w: Way): bigint => w.rates.returned;
/** The opening and the pieces, the index and the closing each wait until they are final, and so do filling and emptying the helpers. */
const seconds = (w: Way, o: Opening, left: Left): number => Math.ceil(recordsOf(left) / w.rates.piecesPerSecond * 1.25) + (o.writers.length > 1 ? 5 : 3) * w.rates.finalSeconds;
/** More wallets than pieces would have nothing to do. */
const writersOf = (w: { n: Network; rates: Rates }, ch: Choices, size: number): number => (w.n.family === 'evm' ? Math.max(1, Math.min(ch.writers ?? 1, Math.ceil(size / w.rates.maxContent))) : 1);
/** Everything that can be spent. While a save runs, Bitcoin keeps a part of it in amounts that are set aside for records and in change that is not final. */
async function holds(w: Way, address: string, running = false): Promise<bigint> {
  if (w.n.family === 'evm') return newestBalance(w.n, w.nodes.all, address);
  const { final, pending } = await w.c.balance(address);
  return running && w.n.family === 'bitcoin' ? final + pending + (await w.c.inWork!(address)).ready : final;
}
/** Money of this save that is somewhere else than in the wallet of the person. */
const aside = (id: string, p: Part): boolean => ((p.writers ?? 1) > 1 ? !p.emptied : network(id).family === 'bitcoin' && !p.gathered);
const isDone = (id: string, p: Part): boolean => !!p.readBack && !aside(id, p);
/** Money can be on its way for it. This is asked before the seal is checked, so a single sign of it is enough. The notes can also be an older copy, so from the yes on everything can have happened. */
const isOpen = ({ agreed, parts }: State): boolean => Object.entries(parts).some(([id, p]) => (agreed || p.sending || p.filled !== undefined || p.id !== undefined) && !isDone(id, p));

const about = (data: string, r: Ready): [string, string | null][] => {
  const { draft: d, real } = r;
  return [
    ['Data', `${data}, ${count(real.size)} bytes, ${real.type}${real.parts ? ` with ${many(real.parts, 'entry', 'entries')}` : ''}`],
    ['Left out', real.left.length ? real.left.slice(0, 5).join(', ') + (real.left.length > 5 ? ` and ${real.left.length - 5} more` : '') : null],
    ['Stored', `${count(d.size)} bytes${d.pack === 'zstd' ? ', packed' : ''}${d.lock ? ', locked' : ''}`],
    ['Public name', d.name || 'none'],
    ['Careful', real.keys.length ? `${withKey(real.keys)}, and ${d.lock ? 'whoever has the key of this data can use it' : 'anyone could use it'}` : null],
  ];
};

export async function price(data: string, ch: Choices): Promise<void> {
  const list = chosen(ch), work = temporary.add(await mkdtemp(`${resolve(data)}.tarfun-`).catch(() => { throw new Stop(`There is nothing at ${data}, or nothing can be written beside it`); }));
  let open: Way[] = [];
  try {
    const [ready, all] = await Promise.all([makeReady(data, work, ch.words, ch.locked, true), ways(list, ch, work).then((x) => (open = x))]);
    table(about(data, ready));
    for (const w of all) {
      const o: Opening = { ...ready.draft, net: w.n.id, writers: Array.from({ length: writersOf(w, ch, ready.draft.size) }, (_, i) => `${i}`.padEnd(ADDRESS[w.n.family], 'x')), payer: 'x'.repeat(ADDRESS[w.n.family]), piece: w.rates.maxContent }, left = allOf(w.n.id, o);
      checkDraft(w.n.id, o, { maxContent: o.piece, writers: o.writers.length });
      say();
      table([['Network', w.n.title], ['Pieces', `${count(left.pieces)} of up to ${count(o.piece)} bytes`], ['Price', coins(expected(w, o, left), w.n)], ['Also needed', held(w) ? `${coins(held(w), w.n)}, which stays in the wallet` : null], ['Ready in', `about ${time(seconds(w, o, left))}`]]);
    }
  } finally { await close(open); temporary.clear(); }
}

/** Says that something is in use. The mark is in the home folder, where nobody else can put one. */
function mark(name: string, what: string): () => void {
  let undo: (() => void) | null;
  try { undo = hold(join(homedir(), '.tarfun', name)); } catch (e) { throw new Stop(`The tool marks what it uses in the folder .tarfun of your home folder, and that failed. ${why(e as Error)}`); }
  if (!undo) throw new Stop(`Another save ${what} right now. Wait until it is done`);
  return undo;
}
/** From now on `resume` may use these wallets when the notes name them. */
function remember(secrets: Iterable<Uint8Array>): void {
  try { for (const s of secrets) know(s); } catch (e) { throw new Stop(`Nothing was paid. The tool remembers which wallets are yours in the folder .tarfun of your home folder, and that failed. ${why(e as Error)}`); }
}
/** Two saves with one wallet would take each other's numbers. */
function lockWallets(list: { n: Network; address: string }[]): () => void {
  const all: (() => void)[] = [], undo = () => { for (const u of all) u(); };
  try { for (const { n, address } of list) all.push(mark(`${n.id}-${address.toLowerCase()}`, 'uses this wallet')); } catch (e) { undo(); throw e; }
  return undo;
}
/** Two commands for the same data would take each other's notes, and with locked data one of them would pay for what the other one locked. */
async function alone(data: string, work: () => Promise<void>): Promise<void> {
  let path = resolve(data);
  try { path = realpathSync.native(path); } catch { /* it is gone, and its notes may still be there */ }
  const undo = mark(`data-${createHash('sha256').update(path).digest('hex').slice(0, 32)}`, 'of this data runs');
  try { await work(); } finally { undo(); }
}
async function walletOf(w: { n: Network; c: Connector }, path: string, secret: Uint8Array): Promise<Wallet> {
  try { return await w.c.fromSecret(secret); } catch { throw new Stop(`The key for ${w.n.title} at ${path} is not a working key`); }
}
const mostOf = (ch: Choices, n: Network, all: number): bigint | null => {
  const text = ch.most.get(n.id) ?? ch.most.get('');
  if (text === undefined) return null;
  if (!ch.most.has(n.id) && all > 1) throw new Stop('Several networks need their own highest price, such as --most solana=0.5 --most bnb=0.01');
  return parseCoins(text, n);
};

export const save = (data: string, ch: Choices, signal: AbortSignal): Promise<void> => alone(data, () => begin(data, ch, signal));
export const resume = (data: string, ch: Choices, signal: AbortSignal): Promise<void> => alone(data, () => goOn(data, ch, signal));

async function begin(data: string, ch: Choices, signal: AbortSignal): Promise<void> {
  const list = chosen(ch), folder = new Folder(data), old = folder.read();
  if (old && isOpen(old)) throw new Stop(`A save of this data is not finished. Go on with  tarfun resume ${data}  or end it with  tarfun resume ${data} --give-up`);
  const missing = list.find((n) => !ch.wallets.has(n.id));
  if (missing) throw new Stop(`${missing.title} needs a wallet that pays, so add --wallet ${missing.id}=<path of its key>`);
  if (ch.keyTo && !ch.locked) throw new Stop('--key-to is for the key of locked data. Add --lock');
  if (ch.keyTo && await exists(ch.keyTo)) throw new Stop(`There is already something at ${ch.keyTo}`);
  if (!await exists(data)) throw new Stop(`There is nothing at ${data}`);

  const secrets = new Map<NetworkId, Uint8Array>();
  for (const n of list) {
    const path = ch.wallets.get(n.id)!;
    secrets.set(n.id, await readWallet(n, path));
    // Nobody can take it back later.
    if (isInside(path, data)) throw new Stop(`The key at ${path} lies in ${data}. Nothing was paid. Put the key in another place first`);
  }
  const state: State = { v: 1, item: toHex(newItemNumber()), agreed: false, parts: {} }, poor: string[] = [];
  for (const [id, secret] of secrets) folder.sealWith(id, secret);
  let open: Way[] = [], unlock = () => {}, agreed = false;
  // Whatever lies there is from an earlier try, or came from a stranger together with the data.
  folder.clear();
  folder.make();
  try {
    const [ready] = await Promise.all([makeReady(data, folder.path, ch.words, ch.locked, ch.withKeys ?? false), ways(list, ch, folder.path, { folder, state }).then((x) => (open = x))]);
    signal.throwIfAborted();
    const wallets = new Map<NetworkId, Wallet>();
    for (const w of open) wallets.set(w.n.id, await walletOf(w, ch.wallets.get(w.n.id)!, secrets.get(w.n.id)!));
    unlock = lockWallets(open.map((w) => ({ n: w.n, address: wallets.get(w.n.id)!.address })));

    table(about(data, ready));
    for (const w of open) {
      const { n } = w, wallet = wallets.get(n.id)!, { address } = wallet, writers = writersOf(w, ch, ready.draft.size), helpers = await helpersOf(w.c, n, wallet, fromHex(state.item), writers);
      const opening: Opening = { ...ready.draft, net: n.id, writers: [address, ...helpers.map((h) => h.address)], payer: address, piece: w.rates.maxContent }, left = allOf(n.id, opening);
      checkDraft(n.id, opening, { maxContent: opening.piece, writers });
      const cost = expected(w, opening, left), need = cost + held(w), have = await holds(w, address), most = mostOf(ch, n, list.length) ?? (cost * 3n) / 2n, before = folder.saved.filter((id) => id.startsWith(`${n.id}:`));
      say();
      table([
        ['Network', n.title], ['Wallet', address], ['Balance', coins(have, n)], ['Pieces', `${count(left.pieces)} of up to ${count(opening.piece)} bytes`], ['Price', coins(cost, n)],
        ['Highest', `${coins(most, n)}, and it stops before it costs more`], ['Also needed', held(w) ? `${coins(held(w), n)}, which stays in the wallet` : null], ['Ready in', `about ${time(seconds(w, opening, left))}`],
        ['Helpers', helpers.length ? `${many(helpers.length, 'more wallet')}, made from your key, write beside it. Their rest comes back at the end` : null], ['Saved before', before.length ? `${before.join(', ')}, as the notes beside it say` : null], ['Nodes', w.nodes.note],
        ['Careful', n.family === 'bitcoin' ? 'every coin at this address can be spent, also one that carries an inscription' : null],
      ]);
      if (have < need) poor.push(`The wallet ${address} on ${n.title} holds ${coins(have, n)} and needs ${coins(need, n)}${have ? '' : '. That is the address of the key that you gave'}`);
      if (most < cost) poor.push(`${n.title} costs ${coins(cost, n)}, which is more than --most allows`);
      state.parts[n.id] = { opening, wallet: resolve(ch.wallets.get(n.id)!), most: String(most), price: String(cost), sending: false, ownNodes: w.nodes.given > 0, writers, ...(n.family === 'evm' && { before: await sentBy(n, w.nodes.all, address) }) };
    }
    if (poor.length) throw new Stop(`Nothing was paid. ${poor.join('. ')}`);

    say();
    if (ready.key) {
      whisper('This key opens the data, and it is shown once. Nobody can replace a lost key.');
      whisper(`\n  ${keyText(ready.key)}\n\nThe same key for other programs:\n\n  ${toHex(ready.key)}\n`);
    }
    say(ready.key ? `This save is permanent. Anyone can see ${ready.draft.name ? 'its public name, ' : ''}its size and your wallet, and nobody can read the rest without the key.` : 'This save is permanent, and anyone can read it and see your wallet.');
    folder.blocks = ready.blocks;
    folder.write(state);
    if (!ch.yes && (await ask('Type yes to pay and save: '))?.toLowerCase() !== 'yes') throw new Stop('Nothing was paid.');
    signal.throwIfAborted();
    if (ready.key && ch.keyTo) {
      await writeFile(ch.keyTo, keyText(ready.key) + '\n', { mode: 0o600, flag: 'wx' }).catch((e: Error) => { throw new Stop(`Nothing was paid, because the key cannot be written to ${ch.keyTo}. ${why(e)}`); });
      say(`The key of the data is also in ${ch.keyTo}, as you asked.`);
    }
    remember(secrets.values());
    state.agreed = agreed = true;
    folder.write(state);
    await finish(data, folder, state, open, wallets, signal, false);
  } finally {
    await close(open);
    unlock();
    if (!agreed) folder.clear();
  }
}

/** What lies beside the notes, compared with what the save began with. Locked data has another hash than the original, so nothing can be said about it. */
async function dataNow(data: string, { hash, lock }: Opening): Promise<[string, string]> {
  if (lock) return ['Data', 'locked, so the notes do not show what it is'];
  const copy = 'This save holds the copy that it made when it began';
  if (!await exists(data)) return ['Careful', `${data} is not there any more. ${copy}`];
  progress('data', 'comparing it with what this save began with');
  const now = await hashOf(data).catch(() => null);
  progress('data', null);
  return now === hash ? ['Data', `${data}, the same as when this save began`] : ['Careful', `${data} is something else now. ${copy}`];
}
async function goOn(data: string, ch: Choices, signal: AbortSignal): Promise<void> {
  const folder = new Folder(data), state = folder.read(true);
  if (!state) throw new Stop(folder.saved.length ? `Nothing is open for ${data}. The notes beside it name these finished saves, and each holds the data as it was then\n${folder.saved.join('\n')}` : `There is nothing to go on with for ${data}`);
  // Nothing is deleted here, because these notes can be those of another person. The next save takes them away.
  if (!state.agreed && !isOpen(state)) throw new Stop(`The notes of ${data} say that its save was stopped before anything was paid. Start it again with  tarfun save`);
  const ids = Object.keys(state.parts) as NetworkId[], rest = ids.filter((id) => !isDone(id, state.parts[id]!)), keys = new Map<NetworkId, { path: string; secret: Uint8Array; given: boolean }>();
  const wrong = (id: NetworkId): Stop => new Stop(`The notes in ${folder.path} name the wallet ${state.parts[id]!.opening.writers[0]} on ${network(id).title}. They were not written with the key at ${keys.get(id)?.path ?? state.parts[id]!.wallet}, or they were changed later. Nothing was paid and nothing was deleted. When this save is yours, give its key with --wallet ${id}=<path>. When you did not begin it, move that folder away`);
  const isOurs = async (id: NetworkId): Promise<boolean> => {
    const given = ch.wallets.get(id), path = given ?? state.parts[id]!.wallet, secret = await readWallet(network(id), path);
    folder.checkOutside(path);
    keys.set(id, { path: resolve(path), secret, given: given !== undefined });
    folder.sealWith(id, secret);
    return folder.isSealed(state, id);
  };
  // The notes alone do not say whose they are. A key can have come with them, and the seal is right then as well.
  const isNew = (id: NetworkId): boolean => !keys.get(id)!.given && !isKnown(keys.get(id)!.secret);
  const unknown = (id: NetworkId): Stop => new Stop(`The notes in ${folder.path} name the wallet ${state.parts[id]!.opening.writers[0]} on ${network(id).title}, and no wallet with this key was given to tarfun on this computer before. Nothing was paid and nothing was deleted. When this save is yours, give the key once more with --wallet ${id}=<path>. When you did not begin it, move that folder away`);
  // Every network that is not done needs its key. When all of them are done, one key shows that the notes are right.
  for (const id of rest) if (!await isOurs(id)) throw wrong(id); else if (isNew(id)) throw unknown(id);
  const ours = [...rest];
  if (!rest.length) for (const id of ids) if (await isOurs(id).catch(() => false)) ours.push(id);
  if (!ours.length) throw wrong(ids[0]!);
  if (!rest.length && ours.every(isNew)) throw unknown(ours[0]!);
  for (const id of rest) folder.checkLists(state, id);

  const list = (ch.giveUp ? rest.filter((id) => aside(id, state.parts[id]!)) : rest).map(network);
  for (const n of list) if (state.parts[n.id]!.ownNodes && !ch.nodes.has(n.id)) say(`${n.title}: no node was named this time, so public ones are used.`);
  let open: Way[] = [], unlock = () => {};
  try {
    open = await ways(list, ch, folder.path, { folder, state }, (n) => state.parts[n.id]!.writers ?? 1);
    const wallets = new Map<NetworkId, Wallet>(), own = new Map<NetworkId, { path: string; most: string }>();
    for (const w of open) {
      const { path, secret } = keys.get(w.n.id)!, most = mostOf(ch, w.n, list.length);
      wallets.set(w.n.id, await walletOf(w, path, secret));
      own.set(w.n.id, { path, most: most === null ? state.parts[w.n.id]!.most : String(most) });
    }
    unlock = lockWallets([...wallets].map(([id, { address }]) => ({ n: network(id), address })));

    const spending = open.filter((w) => !state.parts[w.n.id]!.id || aside(w.n.id, state.parts[w.n.id]!)), { opening: first } = state.parts[ours[0]!]!;
    table([await dataNow(data, first), ['Stored', `${count(first.size)} bytes${first.pack === 'zstd' ? ', packed' : ''}${first.lock ? ', locked' : ''}`], ['Public name', first.name || 'none']]);
    if (ch.giveUp || !spending.length) table(ours.map((id) => ['Wallet', `${state.parts[id]!.opening.writers[0]} on ${network(id).title}, with the key at ${keys.get(id)!.path}`]));
    if (ch.giveUp) table(open.map((w) => ['Highest', `${coins(BigInt(own.get(w.n.id)!.most), w.n)} on ${w.n.title} for all of this save, with the fees for bringing the rest back`]));
    if (ch.giveUp) {
      say(ids.every((id) => state.parts[id]!.id) ? 'All of this data is saved already. This brings back what was set aside for it.' : 'This ends the save. What is on the network already stays there, and a new save pays for all of it again.');
      if (!ch.yes && (await ask('Type yes to end it: '))?.toLowerCase() !== 'yes') throw new Stop('Nothing was changed.');
    } else if (spending.length) {
      for (const w of spending) {
        const { opening, writers } = state.parts[w.n.id]!, { path, most } = own.get(w.n.id)!;
        say();
        table([
          ['Network', w.n.title], ['Wallet', `${wallets.get(w.n.id)!.address}, with the key at ${path}`], ['Price', `up to ${coins(expected(w, opening, allOf(w.n.id, opening)), w.n)} at the price of now. What is on the network already is not paid again`],
          ['Highest', `${coins(BigInt(most), w.n)} for the whole save, ${most === state.parts[w.n.id]!.most ? 'as its notes say' : 'as you say now'}`], ['Helpers', (writers ?? 1) > 1 ? `${many(writers! - 1, 'more wallet')}, made from your key` : null], ['Nodes', w.nodes.note],
        ]);
      }
      say();
      if (!ch.yes && (await ask('Type yes to go on: '))?.toLowerCase() !== 'yes') throw new Stop(`Nothing was paid this time. The save waits until you run  tarfun resume ${data}  again`);
    }
    signal.throwIfAborted();
    if (own.size) remember([...own.keys()].filter((id) => keys.get(id)!.given).map((id) => keys.get(id)!.secret));
    for (const [id, { path, most }] of own) Object.assign(state.parts[id]!, { wallet: path, most });
    if (own.size) folder.write(state);
    if (!ch.giveUp) return await finish(data, folder, state, open, wallets, signal, true);
    for (const w of open) {
      const part = state.parts[w.n.id]!;
      try { await comeBack(folder, state, w, part, wallets.get(w.n.id)!, await helpersFor(folder, state, w, part, wallets.get(w.n.id)!), signal); } catch (e) { throw e instanceof OverLimit ? tooDear(w, state, part, e) : e; } finally { progress(w.n.id, null); }
    }
    folder.clear();
    say('This save has ended, and nothing is set aside for it any more.');
    const saved = Object.values(state.parts).flatMap((p) => (p.id ? [p.id] : []));
    if (saved.length) say(`You can read the data of this save under\n${saved.join('\n')}`);
  } finally { await close(open); unlock(); }
}
const helpersFor = async (folder: Folder, state: State, w: Way, part: Part, wallet: Wallet): Promise<Helpers> =>
  new Helpers(w.c, w.n, w.nodes.all, wallet, await helpersOf(w.c, w.n, wallet, fromHex(state.item), part.writers ?? 1), part, () => keep(folder, state, w, part));
/** Writes the notes down, with what was paid for no record. The list that says so can be lost. */
function keep(folder: Folder, state: State, w: Way, part: Part): void {
  part.moved = String(movedOf(w, state, part));
  folder.write(state);
}
const movedOf = (w: Way, { item }: State, part: Part): bigint => more(BigInt(part.moved ?? 0), w.c.costs?.(part.opening.writers, fromHex(item)).other ?? 0n);
/** What is said when a payment would go over the limit that the person agreed to. */
const tooDear = (w: Way, { item }: State, part: Part, e: OverLimit): Stop => new Stop(`Moving money between your wallets costs up to ${coins(e.needed, w.n)} now, and with the ${coins(w.c.costs!(part.opening.writers, fromHex(item)).all, w.n)} before it this is more than ${coins(BigInt(part.most), w.n)}. Wait for a lower price, or allow more with --most ${w.n.id}=...`);
/** Everything that was moved out of the wallet for this save goes back there. Can be stopped and asked for again. */
async function comeBack(folder: Folder, state: State, w: Way, part: Part, wallet: Wallet, helpers: Helpers, signal: AbortSignal): Promise<void> {
  if (!aside(w.n.id, part)) return;
  signal.throwIfAborted();
  if (w.n.family === 'evm') {
    progress(w.n.id, 'sending the rest back from the other wallets');
    await helpers.empty();
    part.emptied = true;
    return keep(folder, state, w, part);
  }
  progress(w.n.id, 'looking for amounts that were set aside and not used');
  const stopped = new Promise<never>((_, no) => signal.addEventListener('abort', () => no(signal.reason), { once: true })), coming = w.c.gather!(wallet);
  for (const p of [stopped, coming]) p.catch(() => {});
  const back = await Promise.race([coming, stopped]);
  if (back) say(`${w.n.title}: what was set aside and not used is back in your wallet. That took ${coins(back.fee, w.n)}.`);
  part.gathered = true;
  keep(folder, state, w, part);
}

/** All networks side by side. One that stops does not stop the others. `again` after a stop, and then the chain is asked first. */
async function finish(data: string, folder: Folder, state: State, open: Way[], wallets: Map<NetworkId, Wallet>, signal: AbortSignal, again: boolean): Promise<void> {
  const blocks = folder.blocks;
  const done = await Promise.allSettled(open.map(async (w) => {
    const part = state.parts[w.n.id]!;
    try {
      const wallet = wallets.get(w.n.id)!, helpers = await helpersFor(folder, state, w, part, wallet);
      if (!part.id) await write(folder, state, w, part, wallet, helpers, blocks, signal, again);
      await comeBack(folder, state, w, part, wallet, helpers, signal);
      await readBack(folder, state, w, part, blocks);
    } catch (e) { throw e instanceof OverLimit ? tooDear(w, state, part, e) : e; } finally { progress(w.n.id, null); }
  }));
  const ids = Object.values(state.parts).flatMap((p) => (p.id ? [p.id] : [])), failed = done.flatMap((d, i) => (d.status === 'rejected' ? [{ w: open[i]!, e: d.reason as Error }] : []));
  say();
  for (const p of Object.values(state.parts)) if (p.id) table([['Saved', p.id], ['Paid', coins(BigInt(p.paid!) + BigInt(p.moved ?? 0), network(p.id.split(':')[0]!))]]);
  if (!failed.length) { say(`\nRead it back from anywhere with  tarfun read ${ids[0]} --to <folder>`); folder.clear(); return; }
  // What is no sentence of this tool comes from the nodes of the network.
  for (const { w, e } of failed) if (!signal.aborted) say(`${w.n.title} stopped. ${fault(e, w.n.id)}`);
  const own = open.filter((w) => w.nodes.given);
  if (Object.entries(state.parts).some(([id, p]) => aside(id, p))) say(`A part of your money can be set aside for this save. It is used or comes back when you go on. To end the save and get it back now, run  tarfun resume ${data} --give-up`);
  throw new Stop(`${signal.aborted ? 'Stopped. ' : ''}Nothing that was paid is lost. Go on with  tarfun resume ${data}${own.length ? '  and give --node again' : ''}`);
}
/** What stopped a save, and what helps. */
export function fault(e: Error, id: string): string {
  if (/ENOSPC|EDQUOT|SQLITE_FULL/.test(`${(e as { code?: unknown }).code} ${e.message}`)) return 'The disk beside the data is full. Make room on it first.';
  return `${why(e)}${e instanceof Stop ? '' : ` If a node is at fault, name others with --node ${id}=<address>.`}`;
}
const why = (e: Error): string => `${e.message.replace(/[.\s]+$/, '')}.`;

async function write(folder: Folder, state: State, w: Way, part: Part, wallet: Wallet, helpers: Helpers, blocks: Uint8Array, signal: AbortSignal, again: boolean): Promise<void> {
  const { n, c, nodes } = w, { opening } = part, item = fromHex(state.item), copy = new CopyIndex(n.id, item, opening, blocks), whole = pieceCount(opening);
  const most = BigInt(part.most), show = (text: string) => progress(n.id, text);
  if (n.family === 'evm') {
    const seal = folder.listKey(n.id, state.item);
    await markEarlier(n, nodes.all, wallet.address, folder.path, seal, { before: part.before!, begun: again });
    for (const h of helpers.all) await markEarlier(n, nodes.all, h.address, folder.path, seal, { before: 0, begun: again });
  }
  /** From before this run. The EVM connector would count them against the money once more. */
  const done: Landed[] = [];
  let paid = 0n, left = 0n, dear = whole > 1 ? w.rates.recordCost(opening.piece) : 0n, todo = whole;
  let moved = Date.now(), told = false;
  const quiet = Math.max(180, 3 * w.rates.finalSeconds), watch = setInterval(() => {
    if (told || Date.now() - moved < quiet * 1000) return;
    told = true;
    say(`${n.title}: nothing has landed for ${time(quiet)}. The network may be full or dearer than what was signed. It goes on by itself, and Ctrl-C stops it without a loss.`);
  }, 5_000);
  const log = folder.landed(n.id, state.item), take = (l: Landed, known = false) => {
    const had = copy.has(l.kind, l.order);
    copy.add(l);
    if (had) return;
    paid += l.fee; left -= l.fee;
    moved = Date.now(); told = false;
    if (l.kind === KIND.piece) { todo--; if (l.order < whole - 1) dear = l.fee; }
    if (!known) log.add(l);
    show(`${count(whole - todo)} of ${many(whole, 'piece')}, ${coins(paid, n)} paid`);
  };
  const spent = (): bigint => paid + movedOf(w, state, part);
  /** Kept back for the way home of what is in other wallets or set aside, because that costs something too. */
  const wayHome = (): bigint => (helpers.all.length ? w.rates.fixedCost : n.family === 'bitcoin' ? (w.rates.fixedCost - w.rates.returned) / 4n : 0n);
  const missing = (): Left => ({
    opening: !copy.has(KIND.opening, 0), pieces: todo, lastPiece: !copy.has(KIND.piece, whole - 1), closing: true,
    index: Array.from({ length: allOf(n.id, opening).index }, (_, i) => copy.has(KIND.index, i)).filter((x) => !x).length,
  });
  const lastSize = opening.size - (whole - 1) * opening.piece;
  /** Stops while the rest can still be paid at this price. Writing on until nothing is left would only waste what is there. */
  const budget = (): bigint => {
    const last = copy.has(KIND.piece, whole - 1) ? 0 : 1;
    return dear * BigInt(todo - last) + (dear * BigInt(last * lastSize)) / BigInt(opening.piece) > left ? 0n : left;
  };
  const all = [wallet, ...helpers.all], money = async (): Promise<bigint> => (await Promise.all(all.map((x) => holds(w, x.address, true)))).reduce((a, b) => a + b, 0n) - held(w);
  const send = async (records: AsyncIterable<RecordBytes>): Promise<void> => {
    left = less(await money() + (n.family === 'bitcoin' ? held(w) : 0n), most - spent() - wayHome());
    await c.send(records, { wallets: all, done, budget, signal, onLanded: (l) => take(l) });
  };
  try {
    for (const l of log.old) take(l, true);
    if (again) {
      show('looking at what is on the chain');
      const there = await c.landed(opening.writers, item);
      for (const l of there) take(l);
      if (n.family === 'evm') done.push(...there);
      say(`${n.title}: ${count(whole - todo)} of ${many(whole, 'piece')} were on the chain already, and they are not paid again.`);
    }
    if (!part.sending) { part.sending = true; folder.write(state); }
    for (let waits = 0; ; waits++) {
      signal.throwIfAborted();
      try {
        if (!copy.has(KIND.opening, 0) || copy.firstMissing() >= 0) {
          if (helpers.all.length && todo > 1) {
            show('filling the other wallets');
            // An equal part of the pieces each, with room for a higher price, and not more than an equal part of what is there.
            await helpers.fill(async () => {
              const rest = less(await holds(w, wallet.address), most - spent()) - expected(w, opening, { ...missing(), pieces: 0, lastPiece: false });
              return more(0n, less((dear * BigInt(Math.ceil(todo / all.length)) * 13n) / 10n, rest / BigInt(all.length)));
            });
          }
          show('writing');
          const data = await pathSource(folder.at('stored'));
          try { await send(dataRecords({ item, opening, data, blocks, skip: (k, i) => copy.has(k, i) })); } finally { await data.close(); }
        }
        show(`all pieces are final, now the index, ${coins(paid, n)} paid`);
        await send(one(copy.indexRecords()));
        show(`now the closing, ${coins(paid, n)} paid`);
        if (!copy.has(KIND.closing, 0)) await send(one([copy.closingRecord()]));
        break;
      } catch (e) {
        if (!(e instanceof NeedsMoney) || e instanceof OverLimit) throw e;
        w.rates = await c.rates();
        const rest = more(expected(w, opening, missing()), e.needed + wayHome()), have = await money();
        const goes = have >= rest && spent() + rest <= most && waits < 20;
        // What is in the wrong wallet is divided anew, and when this stops here all of it is back in one place.
        if (!goes || waits % 5 === 4) await helpers.empty();
        if (goes) {
          // It was dear for a moment, and the rest fits again at the price of now.
          show(`waiting, because the price jumps, ${coins(paid, n)} paid`);
          dear = todo > 1 ? w.rates.recordCost(opening.piece) : 0n;
          for (let ms = n.onThis ? 500 : 5_000; ms > 0 && !signal.aborted; ms -= 100) await Bun.sleep(100);
          continue;
        }
        if (have >= rest && spent() + rest <= most) throw new Stop(`What ${wallet.address} holds cannot be spent yet, because it is not final or the price jumps. Wait some minutes`);
        throw new Stop(have >= rest
          ? `The rest costs ${coins(rest, n)} now, and with the ${coins(spent(), n)} that is paid this is more than ${coins(most, n)}. Wait for a lower price, or allow more with --most ${n.id}=...`
          : `The wallet ${wallet.address} holds too little for the rest, which costs about ${coins(rest, n)}. Put at least ${coins(rest - have, n)} more there${spent() + rest > most ? ' and allow a higher price with --most' : ''}`);
      }
    }
    part.id = copy.id();
    part.paid = String(paid);
    folder.remember(part.id);
    folder.write(state);
    say(`${n.title}: saved. Now it is read back and compared.`);
  } finally { clearInterval(watch); log.close(); }
}

/** Reads all of it back with the stand-alone reader. Nodes need a moment before they show what they have just taken. */
async function readBack(folder: Folder, state: State, w: Way, part: Part, blocks: Uint8Array): Promise<void> {
  if (part.readBack) return;
  const { n, nodes } = w, path = folder.at(`back-${n.id}`);
  let last: Error = new NotFound('No node has it');
  await room(path, part.opening.size);
  for (let round = 0; round < 6; round++) {
    if (round) await Bun.sleep(n.onThis ? 1_000 : 10_000);
    for (const node of nodes.all) {
      await rm(path, { force: true });
      const disk = await open(path, 'wx+', 0o600);
      try {
        progress(n.id, 'reading it back');
        const item = await readItem(part.id!, node, 4), same = item.id === state.item && item.blocks * 32 === blocks.length && Array.from({ length: item.blocks }, (_, i) => i).every((i) => sameBytes(new Uint8Array(item.block(i)), blocks.subarray(32 * i, 32 * i + 32)));
        if (!same || item.opening.hash !== part.opening.hash) throw new NotValid('What came back is not what was sent');
        await readPieces(item, disk, (done, all) => progress(n.id, `reading it back, ${count(done)} of ${many(all, 'piece')}`));
        part.readBack = true;
        folder.write(state);
        return;
      } catch (e) { if (!(e instanceof NotFound)) throw e; last = e; } finally { await disk.close(); await rm(path, { force: true }); }
    }
  }
  throw new Stop(`It is saved, and no node gives it back yet. ${last.message}`);
}
