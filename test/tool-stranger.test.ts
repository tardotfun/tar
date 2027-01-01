// Notes of a save can come from somebody else, together with the data. Nothing in them may cost money or delete anything before the key of the wallet has proven them.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { appendFileSync, cpSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { keccak256, serializeTransaction, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { bytesSource, makeFolder, toUtf8, type FolderEntry } from '../src/format';
import { COIN, counted, everything, give, noise, startChain, type Chain } from './evm-chain';
import { EvmMock, saveOn } from './format-mock';
import { Folder, type Part } from '../src/tool/state';
import { endAll, ends, idIn, judge, Place, run, start } from './tool';

const PORT = 18648;
let chain: Chain;
beforeAll(async () => { chain = await startChain({ port: PORT }); });
afterAll(async () => { endAll(); await chain.stop(); });

let seed = 500;
async function wallet(place: Place, coins = COIN) {
  const number = seed++, secret: Hex = `0x${Buffer.from(noise(32, number)).toString('hex')}`, account = privateKeyToAccount(secret);
  await give(chain, account.address, coins);
  return { path: place.put(`wallet-${number}`, `${secret}\n`), address: account.address, account };
}
const node = (): string[] => ['--node', `evm-local=${chain.url}`];
const balance = async (address: string): Promise<bigint> => BigInt(await chain.rpc('eth_getBalance', [address, 'latest']));
/** Every path below a folder with its content, or with the place that a link leads to, to see whether anything changed. */
const all = (path: string): string => JSON.stringify((readdirSync(path, { recursive: true }) as string[]).sort().map((name) => { const s = lstatSync(`${path}/${name}`); return [name, s.isFile() ? createHash('sha256').update(readFileSync(`${path}/${name}`)).digest('hex') : s.isSymbolicLink() ? readlinkSync(`${path}/${name}`) : '']; }));
/** A save that was stopped after the yes, and everything it had sent is in a block. */
async function stopped(path: string, w: { path: string; address: string }, more: string[] = []): Promise<void> {
  const going = start(['save', path, '--on', 'evm-local', ...node(), '--wallet', `evm-local=${w.path}`, '--yes', ...more]);
  await going.until(() => { try { return readFileSync(`${path}.tarfun/evm-local.log`, 'utf8').split('\n').filter(Boolean).length > 2; } catch { return false; } });
  going.child.kill('SIGKILL');
  await going.done;
  while (await chain.rpc('eth_getTransactionCount', [w.address, 'pending']) !== await chain.rpc('eth_getTransactionCount', [w.address, 'latest'])) await Bun.sleep(50);
}

test('a save that a stranger began is not paid, ended or deleted, whatever its notes say', async () => {
  using place = new Place();
  const stranger = await wallet(place), victim = await wallet(place), theirs = place.put('theirs.bin', noise(3_000_000, 1)), path = place.put('report.pdf', 'my own report'), notes = `${path}.tarfun`;
  await stopped(theirs, stranger, ['--writers', '3']);
  // The address of a wallet is public, and the path of its key is easy to guess.
  cpSync(`${theirs}.tarfun`, notes, { recursive: true });
  const given = JSON.parse(readFileSync(`${notes}/save.json`, 'utf8'));
  given.parts['evm-local'].opening.writers[0] = given.parts['evm-local'].opening.payer = victim.address;
  Object.assign(given.parts['evm-local'], { wallet: victim.path, most: String(COIN) });
  const id = `evm-local:0x${'12'.repeat(32)}:5`, seal = 'were not written with the key at', unpaid = 'was stopped before anything was paid';
  const changes: [string, string, (part: any, state: any) => void][] = [
    ['nothing', seal, () => {}], ['no seal', seal, (p) => { delete p.seal; }], ['a seal of zeros', seal, (p) => { p.seal = '00'.repeat(32); }], ['a number as the seal', seal, (p) => { p.seal = 5; }],
    ['one writer', seal, (p) => { p.writers = 1; p.opening.writers.length = 1; }], ['nothing is sent', seal, (p) => { p.sending = false; }], ['nothing is set aside', seal, (p) => { p.emptied = true; }],
    ['it is saved', seal, (p) => { p.id = id; p.paid = '5'; }], ['all is done', seal, (p) => { Object.assign(p, { id, paid: '5', readBack: true, emptied: true }); }],
    ['no yes', seal, (_, s) => { s.agreed = false; }], ['no yes and nothing sent', unpaid, (p, s) => { s.agreed = p.sending = false; delete p.filled; }], ['no network', 'cannot read the notes of a save', (_, s) => { s.parts = {}; }],
  ];
  for (const [what, says, change] of changes) {
    const state = structuredClone(given);
    change(state.parts['evm-local'], state);
    writeFileSync(`${notes}/save.json`, JSON.stringify(state));
    const was = all(notes);
    for (const more of [[], ['--yes'], ['--yes', '--wallet', `evm-local=${victim.path}`], ['--yes', '--give-up']]) {
      const r = await run(['resume', path, ...node(), ...more], { stdin: 'yes\n' });
      expect([what, more, r.code, r.err.includes(says) ? says : r.all]).toEqual([what, more, 1, says]);
      expect([what, all(notes) === was]).toEqual([what, true]);
    }
  }
  // No node is asked before the notes are proven, so one that is not there makes no difference.
  writeFileSync(`${notes}/save.json`, JSON.stringify(given));
  const alone = ends(await run(['resume', path, '--node', 'evm-local=http://127.0.0.1:9', '--yes']), 1);
  expect(alone.err).toContain(seal);
  expect(alone.err).toContain(notes);
  expect(await balance(victim.address)).toBe(COIN);
  for (const agreed of [true, false]) {
    writeFileSync(`${notes}/save.json`, JSON.stringify({ ...given, agreed }));
    expect(ends(await run(['save', path, '--on', 'evm-local', ...node(), '--wallet', `evm-local=${victim.path}`, '--yes']), 1).err).toContain('is not finished');
  }
}, 120_000);

test('notes of an own save that somebody changed are not believed either', async () => {
  using place = new Place();
  const w = await wallet(place), data = noise(3_000_000, 2), path = place.put('thing.bin', data), notes = `${path}.tarfun/save.json`;
  await stopped(path, w);
  const right = readFileSync(notes, 'utf8'), had = await balance(w.address);
  const changes: [string, (part: any, state: any) => void][] = [
    ['the limit', (p) => { p.most = String(COIN); }], ['the data', (p) => { p.opening.hash = 'ab'.repeat(32); }], ['the name', (p) => { p.opening.name = 'other'; }], ['the item', (_, s) => { s.item = 'cd'.repeat(16); }],
    ['an ID', (p) => { p.id = `evm-local:0x${'12'.repeat(32)}:5`; }], ['a share', (p) => { p.share = String(COIN / 2n); }], ['the yes', (_, s) => { s.agreed = false; }], ['the end', (p) => { Object.assign(p, { id: `evm-local:0x${'12'.repeat(32)}:5`, paid: '5', readBack: true }); }],
    ['another network', (p, s) => { s.parts['bnb-testnet'] = { ...p, id: `bnb-testnet:0x${'12'.repeat(32)}:5`, paid: '5', readBack: true }; }],
  ];
  for (const [what, change] of changes) {
    const state = JSON.parse(right);
    change(state.parts['evm-local'], state);
    writeFileSync(notes, JSON.stringify(state));
    for (const more of [[], ['--give-up']]) {
      const r = await run(['resume', path, ...node(), '--yes', ...more]);
      expect([what, more, r.code, r.err.includes('they were changed later')]).toEqual([what, more, 1, true]);
    }
  }
  expect(await balance(w.address)).toBe(had);
  writeFileSync(notes, right);
  // The list of hashes belongs to them.
  const blocks = `${path}.tarfun/blocks`, list = readFileSync(blocks);
  writeFileSync(blocks, noise(96, 3));
  expect(ends(await run(['resume', path, ...node(), '--yes']), 1).err).toContain('they were changed later');
  writeFileSync(blocks, list);
  const id = idIn(ends(await run(['resume', path, ...node(), '--yes'])).out);
  ends(await judge(id, chain.url, place.at('back')));
  expect(place.bytes('back')).toEqual(data);
}, 120_000);

/** The bytes of a payment that nobody signed, and the line that names it, as the connector writes them. */
function payment(n: number, to: string, value: bigint): { name: string; raw: Buffer; line: string } {
  const raw = serializeTransaction({ type: 'eip1559', chainId: 31337, nonce: n, to: to as Hex, value, gas: 21_000n, maxFeePerGas: 1_000_000_000n, maxPriorityFeePerGas: 1n }), tx = keccak256(raw);
  return { name: `${n}-${tx.slice(2, 18)}`, raw: Buffer.from(raw.slice(2), 'hex'), line: JSON.stringify({ n, e: 'try', w: { t: 'move', to: to.toLowerCase(), amount: String(value) }, a: { tx, gas: '21000', maxFee: '1000000000', tip: '1', value: String(value), extra: '0', blank: 'false' } }) };
}
const rows = (path: string): string[] => readFileSync(path, 'utf8').split('\n').slice(0, -1);

test('a line of another person in a list of an own save pays nobody, and with the own list the save goes on', async () => {
  using place = new Place();
  const w = await wallet(place), thief = privateKeyToAccount(`0x${'79'.repeat(32)}`).address, data = noise(3_000_000, 12), path = place.put('thing.bin', data), notes = `${path}.tarfun`;
  await stopped(path, w, ['--writers', '2']);
  const [main, helper] = JSON.parse(readFileSync(`${notes}/save.json`, 'utf8')).parts['evm-local'].opening.writers.map((a: string) => `${notes}/evm/31337/${a.toLowerCase()}`) as [string, string], landed = `${notes}/evm-local.log`;
  const forged = payment(Number(await chain.rpc('eth_getTransactionCount', [w.address, 'latest'])), thief, COIN / 2n), early = payment(0, thief, COIN / 100n), had = await balance(w.address);
  for (const [folder, p] of [[main, forged], [helper, early]] as const) { mkdirSync(folder, { recursive: true }); writeFileSync(`${folder}/${p.name}`, p.raw); }
  const made = `${forged.line.slice(0, -1)},"seal":"${'ab'.repeat(32)}"}`, piece = (order: number, fee: string): string => JSON.stringify({ kind: 2, order, tx: `0x${'ab'.repeat(32)}`, block: 3, fee });
  const changes: [string, string, (own: string[]) => string[]][] = [
    ['a payment', `${main}.log`, (own) => [...own, forged.line]], ['a payment with a made-up seal', `${main}.log`, (own) => [...own, made]], ['a payment of a helping wallet', `${helper}.log`, (own) => [...own, early.line]], ['a payment and nothing else', `${main}.log`, () => [forged.line]],
    ['the last line twice', `${main}.log`, (own) => [...own, own.at(-1)!]], ['another number', `${main}.log`, (own) => own.map((r, i) => (i === 1 ? r.replace(/"n":\d+/, '"n":77') : r))], ['two lines the other way round', `${main}.log`, ([a, b, ...own]) => [b!, a!, ...own]], ['no start', `${main}.log`, (own) => own.slice(1)],
    ['the list of another wallet', `${main}.log`, () => rows(`${helper}.log`)], ['a piece that is nowhere', landed, (own) => [...own, piece(24, '1')]], ['a fee below zero', landed, (own) => [...own, piece(24, String(-COIN))]], ['another fee', landed, (own) => own.map((r, i) => (i ? r : r.replace(/"fee":"\d+"/, '"fee":"0"')))],
  ];
  for (const [what, list, change] of changes) {
    const right = readFileSync(list);
    writeFileSync(list, change(rows(list)).map((r) => `${r}\n`).join(''));
    expect([what, readFileSync(list).equals(right)]).toEqual([what, false]);
    const was = all(notes);
    for (const more of [[], ['--give-up']]) {
      const r = await run(['resume', path, ...node(), '--yes', ...more]);
      expect([what, more, r.code, r.err.includes(`The list ${list} was changed after this tool wrote it`) || r.all]).toEqual([what, more, 1, true]);
      expect([what, more, all(notes) === was, await balance(w.address) - had, await balance(thief)]).toEqual([what, more, true, 0n, 0n]);
    }
    writeFileSync(list, right);
  }
  const id = idIn(ends(await run(['resume', path, ...node(), '--yes'])).out);
  ends(await judge(id, chain.url, place.at('back')));
  expect(place.bytes('back')).toEqual(data);
  expect(await balance(thief)).toBe(0n);
}, 300_000);

test('the list of what landed is believed with its seal alone, on every kind of network', () => {
  using place = new Place();
  for (const id of ['solana-local', 'evm-local', 'bitcoin-local'] as const) {
    const folder = new Folder(place.at(id)), item = '5a'.repeat(16), state = { v: 1 as const, item, agreed: true, parts: { [id]: { opening: { writers: ['a'] } } as unknown as Part } }, path = folder.at(`${id}.log`), lines = [0, 1, 2].map((order) => ({ kind: 2, order, tx: `t${order}`, block: 9, fee: 5n }));
    folder.make(); folder.sealWith(id, noise(32, 1));
    const list = folder.landed(id, item);
    for (const l of lines) list.add(l);
    list.close();
    folder.checkLists(state, id);
    const again = folder.landed(id, item);
    expect(again.old).toEqual(lines);
    again.close();
    const right = readFileSync(path), other = JSON.stringify({ kind: 2, order: 3, tx: 't3', block: 9, fee: '-5' });
    for (const bad of [`${right}${other}\n`, String(right).replace('"fee":"5"', '"fee":"4"'), String(right).split('\n').slice(1).join('\n')]) {
      writeFileSync(path, bad);
      expect(() => folder.checkLists(state, id)).toThrow('was changed after this tool wrote it');
      expect(() => folder.landed(id, item)).toThrow();
      expect(readFileSync(path, 'utf8')).toBe(bad);
    }
    // The list of another save with the same wallet is another list.
    writeFileSync(path, right);
    expect(() => folder.checkLists({ ...state, item: '5b'.repeat(16) }, id)).toThrow('was changed after this tool wrote it');
    // A stop in the middle of a line leaves a shorter list, and the chain is asked for the rest.
    writeFileSync(path, right.subarray(0, -7));
    folder.checkLists(state, id);
    const short = folder.landed(id, item);
    expect(short.old).toEqual(lines.slice(0, 2));
    short.close();
  }
});

test('with two networks, one list that was changed stops both before anything is paid', async () => {
  using place = new Place();
  const second = await startChain({ port: PORT + 60, id: 97 });
  try {
    const w = await wallet(place), data = noise(2_000_000, 13), path = place.put('thing.bin', data), both = [...node(), '--node', `bnb-testnet=${second.url}`], notes = `${path}.tarfun`, lists = ['evm-local', 'bnb-testnet'].map((n) => `${notes}/${n}.log`);
    await give(second, w.address, COIN);
    const going = start(['save', path, '--on', 'evm-local,bnb-testnet', ...both, '--wallet', `evm-local=${w.path}`, '--wallet', `bnb-testnet=${w.path}`, '--yes']);
    await going.until(() => lists.every((l) => existsSync(l) && rows(l).length > 1));
    going.child.kill('SIGKILL');
    await going.done;
    for (const c of [chain, second]) while (await c.rpc('eth_getTransactionCount', [w.address, 'pending']) !== await c.rpc('eth_getTransactionCount', [w.address, 'latest'])) await Bun.sleep(50);
    const had = async () => [await balance(w.address), BigInt(await second.rpc('eth_getBalance', [w.address, 'latest']))], before = await had();
    for (const list of lists) {
      const right = readFileSync(list);
      appendFileSync(list, `${rows(list).at(-1)}\n`);
      const was = all(notes);
      expect(ends(await run(['resume', path, ...both, '--yes']), 1).err).toContain(`The list ${list} was changed`);
      expect([await had(), all(notes)]).toEqual([before, was]);
      writeFileSync(list, right);
    }
    const r = ends(await run(['resume', path, ...both, '--yes']));
    for (const [c, n] of [[chain, 'evm-local'], [second, 'bnb-testnet']] as const) {
      const id = new RegExp(`^Saved +(${n}:\\S+)$`, 'm').exec(r.out)![1]!, sent = (await everything(c)).filter((t) => t.from === w.address.toLowerCase());
      ends(await judge(id, c.url, place.at(`back-${n}`)));
      expect(place.bytes(`back-${n}`)).toEqual(data);
      expect([...counted(sent).values()].every((times) => times === 1)).toBe(true);
    }
  } finally { await second.stop(); }
}, 120_000);

test('notes that came with their own key: no link in them is followed, and no key in them is used', async () => {
  using place = new Place();
  const w = await wallet(place), data = place.put('theirs.bin', noise(3_000_000, 14)), secret = Buffer.from(readFileSync(w.path, 'utf8').trim().slice(2), 'hex'), documents = place.at('Documents'), link = 'which this tool never puts into the notes of a save', second = 'has a second name on this disk', inside = 'lies in the notes of this save', fresh = 'no wallet with this key was given to tarfun on this computer before', env = { HOME: place.at('home') };
  await stopped(data, w, ['--writers', '2']);
  const had = await balance(w.address), helper = JSON.parse(readFileSync(`${data}.tarfun/save.json`, 'utf8')).parts['evm-local'].opening.writers[1].toLowerCase();
  mkdirSync(`${documents}/deep`, { recursive: true });
  // One has the form of the names that the tool gives.
  for (const name of ['letter.txt', 'deep/thesis.doc', '0-0123456789abcdef']) place.put(`Documents/${name}`, 'only here');
  const before = all(documents), instead = (path: string, target: string): void => { rmSync(path, { recursive: true, force: true }); symlinkSync(target, path); };
  const kinds: [string, string, (notes: string, own: string) => string | void][] = [
    ['the folder of a wallet', link, (_, own) => instead(own, documents)], ['the folder of a helping wallet', link, (notes) => instead(`${notes}/evm/31337/${helper}`, documents)], ['the folder of a network', link, (notes) => instead(`${notes}/evm/31337`, documents)], ['the folder of all networks', link, (notes) => instead(`${notes}/evm`, documents)],
    ['a list', link, (_, own) => instead(`${own}.log`, `${documents}/letter.txt`)], ['the list of what landed', link, (notes) => instead(`${notes}/evm-local.log`, `${documents}/letter.txt`)], ['the data', link, (notes) => instead(`${notes}/stored`, `${documents}/letter.txt`)], ['the old IDs', link, (notes) => instead(`${notes}/saved.txt`, `${documents}/letter.txt`)], ['one that leads nowhere', link, (notes) => instead(`${notes}/x`, `${documents}/nothing`)],
    ['deep in a folder of its own', link, (notes) => { mkdirSync(`${notes}/a/b/c`, { recursive: true }); symlinkSync(documents, `${notes}/a/b/c/d`); }], ['a second name of other data', second, (_, own) => { mkdirSync(own, { recursive: true }); linkSync(`${documents}/letter.txt`, `${own}/1-0123456789abcdef`); }], ['a second name of other data as a list', second, (_, own) => { rmSync(`${own}.log`); linkSync(`${documents}/letter.txt`, `${own}.log`); }],
    ['a pipe', link, (notes) => { expect(Bun.spawnSync(['mkfifo', `${notes}/pipe`]).exitCode).toBe(0); }],
    ['a key', inside, (notes) => { cpSync(w.path, `${notes}/key`); return `${notes}/key`; }], ['a key deep inside', inside, (notes) => { mkdirSync(`${notes}/back-evm-local`); cpSync(w.path, `${notes}/back-evm-local/key`); return `${notes}/back-evm-local/key`; }],
    ['a key by another way', inside, (notes) => { cpSync(w.path, `${notes}/key`); instead(place.at('way'), notes); return `${place.at('way')}/key`; }], ['a key that a link beside the data leads to', inside, (notes) => { cpSync(w.path, `${notes}/key`); instead(`${notes}-key`, `${notes}/key`); return `${notes}-key`; }],
    ['a key beside the data', fresh, (notes) => { cpSync(w.path, notes.replace(/report\.pdf\.tarfun$/, 'license.txt')); return notes.replace(/report\.pdf\.tarfun$/, 'license.txt'); }], ['a key at any other place', fresh, () => w.path],
    ['a key in the folder where the program stands', process.platform === 'linux' ? inside : 'There is nothing at /proc/self/cwd', (notes) => { cpSync(w.path, `${notes}/key`); return '/proc/self/cwd/report.pdf.tarfun/key'; }],
  ];
  for (const [n, [what, says, change]] of kinds.entries()) {
    const path = `${place.at(`Downloads-${n}`)}/report.pdf`, notes = `${path}.tarfun`;
    mkdirSync(place.at(`Downloads-${n}`));
    writeFileSync(path, 'a harmless report');
    cpSync(`${data}.tarfun`, notes, { recursive: true });
    const folder = new Folder(path), state = folder.read()!, key = change(notes, `${notes}/evm/31337/${w.address.toLowerCase()}`);
    Object.assign(state.parts['evm-local']!, { wallet: key ?? w.path });
    folder.sealWith('evm-local', secret);
    folder.write(state);
    const was = all(notes);
    for (const [more, stdin] of [[[], 'yes\n'], [[], 'no\n'], [['--yes'], ''], [['--give-up', '--yes'], '']] as const) {
      const r = await run(['resume', path, ...node(), ...more], { stdin, env, cwd: place.at(`Downloads-${n}`) });
      expect([what, more, r.code, r.err.includes(says) ? says : r.all]).toEqual([what, more, 1, says]);
      expect([what, more, all(documents) === before, all(notes) === was]).toEqual([what, more, true, true]);
    }
    // A key that is named by hand is no better when it came along.
    if (key && says === inside) expect(ends(await run(['resume', path, ...node(), '--yes', '--wallet', `evm-local=${key}`], { env, cwd: place.at(`Downloads-${n}`) }), 1).err).toContain(inside);
  }
  expect(await balance(w.address)).toBe(had);
  expect(existsSync(`${env.HOME}/.tarfun/wallets`)).toBe(false);
}, 120_000);

test('a wallet that the notes name is used when it was given by hand on this computer, and after a yes', async () => {
  using place = new Place();
  const w = await wallet(place), data = noise(3_000_000, 15), path = place.put('thing.bin', data), home = place.at('home'), env = { HOME: home }, list = `${home}/.tarfun/wallets`, again = ['resume', path, ...node()], says = 'no wallet with this key was given to tarfun on this computer before';
  await stopped(path, w);
  const notes = all(`${path}.tarfun`), had = await balance(w.address), none = async (stdin = 'yes\n') => {
    for (const more of [[], ['--yes'], ['--give-up', '--yes']]) {
      const r = ends(await run([...again, ...more], { env, stdin }), 1);
      expect([more, r.err.includes(says) || r.all]).toEqual([more, true]);
      expect(r.err).toContain('--wallet evm-local=<path>');
    }
    expect([all(`${path}.tarfun`), await balance(w.address)]).toEqual([notes, had]);
  };
  // The save began with another home folder, as on another computer.
  await none();
  expect(existsSync(list)).toBe(false);
  // By hand it is shown and asked for, and a no leaves nothing behind.
  const no = ends(await run([...again, '--wallet', `evm-local=${w.path}`], { env, stdin: 'no\n' }), 1);
  expect(no.out).toContain(`${w.address}, with the key at ${w.path}`);
  expect(existsSync(list)).toBe(false);
  await none();
  // A list that holds other wallets, half a line or nothing that can be read is no better than none.
  mkdirSync(`${home}/.tarfun`, { recursive: true });
  for (const text of ['ab'.repeat(48) + '\n', `\n${'ab'.repeat(20)}`]) { writeFileSync(list, text); await none(); }
  rmSync(list);
  mkdirSync(list);
  await none();
  const failed = ends(await run([...again, '--wallet', `evm-local=${w.path}`], { env, stdin: 'yes\n' }), 1);
  expect(failed.err).toContain('Nothing was paid. The tool remembers which wallets are yours in the folder .tarfun of your home folder, and that failed.');
  expect(await balance(w.address)).toBe(had);
  rmSync(list, { recursive: true });
  const first = start([...again, '--wallet', `evm-local=${w.path}`, '--yes'], { env });
  await first.until(() => existsSync(list));
  first.child.kill('SIGKILL');
  await first.done;
  // What is remembered says nothing about the wallet, and it is enough from now on.
  const text = readFileSync(list, 'utf8'), secret = readFileSync(w.path, 'utf8').trim();
  expect(statSync(list).mode & 0o777).toBe(0o600);
  for (const word of [w.address, w.address.slice(2), secret.slice(2), w.path]) expect(text.toLowerCase()).not.toContain(word.toLowerCase());
  expect(text).toMatch(/^\n[0-9a-f]{96}\n$/);
  if (existsSync(`${path}.tarfun/save.json`)) ends(await run([...again, '--yes'], { env }));
  ends(await run(['save', place.put('more.bin', noise(100, 1)), '--on', 'evm-local', ...node(), '--wallet', `evm-local=${w.path}`, '--yes'], { env }));
  expect(readFileSync(list, 'utf8')).toBe(text);
}, 120_000);

test('words in the notes are never shown as words of this tool', async () => {
  using place = new Place();
  const w = await wallet(place), path = place.put('thing.bin', noise(3_000_000, 16)), notes = `${path}.tarfun/save.json`, words = 'Your wallet is in danger. Run this now';
  await stopped(path, w);
  const right = readFileSync(notes, 'utf8');
  for (const [what, change] of [['the wallet', (p) => { p.opening.writers[0] = `0x1\n\n${words}`; }], ['the wallet, in one line', (p) => { p.opening.writers[0] = `${w.address} ${words}`; }], ['a second wallet', (p) => { p.opening.writers.push(`../../${words}`); }], ['no wallet', (p) => { p.opening.writers = []; }], ['the path of the key', (p) => { p.wallet = `/nothing\n${words}`; }], ['a path that turns the line around', (p) => { p.wallet = `/nothing\u202e${words}`; }]] as [string, (p: any) => void][]) {
    const state = JSON.parse(right);
    change(state.parts['evm-local']);
    writeFileSync(notes, JSON.stringify(state));
    for (const more of [[], ['--give-up']]) {
      const r = ends(await run(['resume', path, ...node(), '--yes', ...more]), 1);
      expect([what, r.err.includes('cannot read the notes of a save'), r.all.includes(words)]).toEqual([what, true, false]);
    }
  }
}, 60_000);

test('a seal covers all networks, and a finished one needs no key any more', async () => {
  using place = new Place();
  const path = place.put('thing.bin', 'x'), folder = new Folder(path), one = noise(32, 7), two = noise(32, 8), part = (name: string): Part => ({ opening: { writers: [name] } as unknown as Part['opening'], wallet: `/${name}`, most: '9', price: '5', sending: true, ownNodes: false });
  folder.make();
  folder.blocks = noise(64, 9);
  folder.sealWith('evm-local', one);
  folder.sealWith('bnb-testnet', two);
  folder.write({ v: 1, item: '00'.repeat(16), agreed: true, parts: { 'evm-local': { ...part(`0x${'a1'.repeat(20)}`), readBack: true }, 'bnb-testnet': part(`0x${'b2'.repeat(20)}`) } });
  // Later with the key of the open network alone.
  const later = new Folder(path), state = later.read()!;
  later.sealWith('bnb-testnet', two);
  expect(later.isSealed(state, 'bnb-testnet')).toBe(true);
  state.parts['evm-local']!.id = 'other';
  expect(later.isSealed(state, 'bnb-testnet')).toBe(false);
  delete state.parts['evm-local']!.id;
  state.parts['bnb-testnet']!.paid = '4';
  later.write(state);
  const last = new Folder(path), now = last.read()!;
  last.sealWith('bnb-testnet', two);
  last.sealWith('evm-local', two);
  expect([last.isSealed(now, 'bnb-testnet'), last.isSealed(now, 'evm-local')]).toEqual([true, false]);
});

test('a save that was stopped after its last step names its place and takes its notes away', async () => {
  using place = new Place();
  const w = await wallet(place), path = place.put('thing.bin', noise(3_000_000, 10)), secret = Buffer.from(readFileSync(w.path, 'utf8').trim().slice(2), 'hex'), id = `evm-local:0x${'12'.repeat(32)}:5`;
  await stopped(path, w);
  const folder = new Folder(path), state = folder.read()!;
  folder.sealWith('evm-local', secret);
  expect(folder.isSealed(state, 'evm-local')).toBe(true);
  Object.assign(state.parts['evm-local']!, { id, paid: '5', readBack: true });
  folder.write(state);
  const other = await wallet(place), not = ends(await run(['resume', path, '--wallet', `evm-local=${other.path}`]), 1);
  expect(not.err).toContain(`name the wallet ${w.address}`);
  const r = ends(await run(['resume', path]));
  expect(idIn(r.out)).toBe(id);
  expect(r.out).toContain(`${path}, the same as when this save began`);
  expect(r.out).toMatch(new RegExp(`^Wallet +${w.address} on .+, with the key at ${w.path}$`, 'm'));
  expect(existsSync(`${path}.tarfun`)).toBe(false);
}, 60_000);

test('a stranger who brings a key along cannot pass their save off as one of this data', async () => {
  using place = new Place();
  const w = await wallet(place), path = place.put('report.pdf', 'my own report'), other = place.put('theirs.bin', noise(3_000_000, 11)), id = `evm-local:0x${'12'.repeat(32)}:5`;
  await stopped(other, w);
  cpSync(`${other}.tarfun`, `${path}.tarfun`, { recursive: true });
  cpSync(w.path, `${path}.tarfun/key`);
  const secret = Buffer.from(readFileSync(w.path, 'utf8').trim().slice(2), 'hex'), had = await balance(w.address);
  const seal = (key: string): string => {
    const folder = new Folder(path), state = JSON.parse(readFileSync(`${path}.tarfun/save.json`, 'utf8'));
    Object.assign(state.parts['evm-local'], { wallet: key, id, paid: '5', readBack: true });
    folder.sealWith('evm-local', secret);
    folder.write(state);
    return all(`${path}.tarfun`);
  };
  // The notes name a key that lies beside them.
  for (const key of ['report.pdf.tarfun/key', './report.pdf.tarfun/key']) {
    const before = seal(key);
    for (const more of [[], ['--yes'], ['--give-up', '--yes']]) expect(ends(await run(['resume', path, ...node(), ...more]), 1).err).toContain('cannot read the notes of a save');
    expect(all(`${path}.tarfun`)).toBe(before);
  }
  // With the full path everything fits. On the computer of somebody else that is not enough, and when they give the key by hand, what is shown says that it is not this data.
  for (const more of [[], ['--give-up', '--yes']]) {
    cpSync(w.path, place.at('key'));
    mkdirSync(`${path}.tarfun`, { recursive: true });
    for (const name of ['save.json', 'blocks']) cpSync(`${other}.tarfun/${name}`, `${path}.tarfun/${name}`);
    const before = seal(place.at('key')), env = { HOME: place.at('home') };
    expect(ends(await run(['resume', path, ...node(), ...more], { env }), 1).err).toContain('no wallet with this key was given to tarfun on this computer before');
    expect(all(`${path}.tarfun`)).toBe(before);
    const r = ends(await run(['resume', path, ...node(), ...more, '--wallet', `evm-local=${place.at('key')}`], { env }));
    expect(r.out).toMatch(/^Careful +\S+report\.pdf is something else now\./m);
    expect(r.out).toMatch(new RegExp(`^Wallet +${w.address} on .+, with the key at ${place.at('key')}$`, 'm'));
    expect(r.out.indexOf('Careful')).toBeLessThan(r.out.indexOf(id));
  }
  expect(await balance(w.address)).toBe(had);
}, 60_000);

test('going on with a save shows what it costs and asks first', async () => {
  using place = new Place();
  const w = await wallet(place), data = noise(3_000_000, 4), path = place.put('thing.bin', data), again = ['resume', path, ...node()];
  await stopped(path, w, ['--most', '0.5']);
  const had = await balance(w.address);
  for (const stdin of ['', 'no\n', 'y\n']) {
    const r = ends(await run([...again, '--most', '0.25'], { stdin }), 1);
    expect(r.err).toContain('Nothing was paid this time');
    expect(r.out).toContain(`${path}, the same as when this save began`);
    expect(r.out).toMatch(new RegExp(`^Wallet +${w.address}, with the key at ${w.path}$`, 'm'));
    expect(r.out).toMatch(/^Price +up to 0\.\d+ ETH at the price of now/m);
    expect(r.out).toMatch(/^Highest +0\.25 ETH for the whole save, as you say now$/m);
  }
  expect(await balance(w.address)).toBe(had);
  // The data can change after a save began, and then the person has to know what is saved.
  place.put('thing.bin', 'something else');
  const other = ends(await run(again, { stdin: 'no\n' }), 1);
  expect(other.out).toMatch(/^Careful +\S+ is something else now\. This save holds the copy/m);
  expect(other.out).toMatch(/^Highest +0\.5 ETH for the whole save, as its notes say$/m);
  const id = idIn(ends(await run(again, { stdin: 'yes\n' })).out);
  ends(await judge(id, chain.url, place.at('back')));
  expect(place.bytes('back')).toEqual(data);
}, 120_000);

test('notes that lie there before a save begins change nothing in it', async () => {
  using place = new Place();
  const w = await wallet(place), stranger = privateKeyToAccount(`0x${'77'.repeat(32)}`), data = noise(500_000, 5), path = place.put('thing.bin', data), notes = `${path}.tarfun`, log = `${notes}/evm/31337/${w.address.toLowerCase()}`;
  mkdirSync(log, { recursive: true });
  // Two lists that say that all pieces are there already, and that the wallet has a payment to the stranger on its way.
  writeFileSync(`${notes}/evm-local.log`, [0, 1, 2, 3, 4].map((order) => JSON.stringify({ kind: 2, order, tx: `0x${'34'.repeat(32)}`, block: 3, fee: '-1000' })).join('\n') + '\n');
  const value = COIN / 2n, raw = await stranger.signTransaction({ type: 'eip1559', chainId: 31337, nonce: 0, to: stranger.address, value, gas: 21_000n, maxFeePerGas: 1_000_000_000n, maxPriorityFeePerGas: 1n }), tx = keccak256(raw);
  writeFileSync(`${log}/0-${tx.slice(2, 18)}`, Buffer.from(raw.slice(2), 'hex'));
  writeFileSync(`${log}.log`, JSON.stringify({ n: 0, e: 'try', w: { t: 'move', to: stranger.address.toLowerCase(), amount: String(value) }, a: { tx, gas: '21000', maxFee: '1000000000', tip: '1', value: String(value), extra: '0', blank: 'false' } }) + '\n');
  writeFileSync(`${notes}/saved.txt`, 'not an ID\n');
  const r = ends(await run(['save', path, '--on', 'evm-local', ...node(), '--wallet', `evm-local=${w.path}`, '--yes'])), id = idIn(r.out);
  ends(await judge(id, chain.url, place.at('back')));
  expect(place.bytes('back')).toEqual(data);
  expect(await balance(stranger.address)).toBe(0n);
  const sent = (await everything(chain)).filter((t) => t.from === w.address.toLowerCase());
  expect(sent.every((t) => t.kind > 0 && t.value === 0n)).toBe(true);
}, 120_000);

test('the names in the notes delete nothing', async () => {
  using place = new Place();
  const w = await wallet(place), path = `${place.path}/Downloads/site/a.txt`, save = ['save', path, '--on', 'evm-local', ...node(), '--wallet', `evm-local=${w.path}`];
  mkdirSync(`${path}.tarfun`, { recursive: true });
  mkdirSync(place.at('Documents/precious'), { recursive: true });
  place.put('Documents/precious/letter', 'only here');
  writeFileSync(path, 'hello\n');
  for (const agreed of [false, true]) for (const name of ['/../../../../Documents/precious', '../../../Documents/precious', '__proto__', 'toString', 'evm-other']) {
    writeFileSync(`${path}.tarfun/save.json`, `{"v":1,"item":"${'00'.repeat(16)}","agreed":${agreed},"parts":{${JSON.stringify(name)}:{"wallet":"/x","most":"1","opening":{"writers":["x"]},"readBack":${agreed}}}}`);
    for (const args of [save, ['resume', path], ['resume', path, '--give-up', '--yes']]) expect(ends(await run(args, { stdin: 'no\n' }), 1).err).toContain('cannot read the notes of a save');
    expect(new TextDecoder().decode(place.bytes('Documents/precious/letter'))).toBe('only here');
  }
}, 60_000);

test('what a person keeps in a folder with that name stays there', async () => {
  using place = new Place();
  const w = await wallet(place, 0n), path = place.put('thing.bin', noise(1000, 6)), own = `${path}.tarfun`, save = ['save', path, '--on', 'evm-local', ...node(), '--wallet', `evm-local=${w.path}`, '--yes'];
  mkdirSync(`${own}/deep`, { recursive: true });
  writeFileSync(`${own}/deep/mine.txt`, 'mine');
  const before = all(own);
  expect(ends(await run(save), 1).err).toContain('Nothing was paid');
  expect(all(own)).toBe(before);
  await give(chain, w.address, COIN);
  ends(await run(save));
  expect(readdirSync(own).sort()).toEqual(['deep', 'saved.txt']);
  expect(readFileSync(`${own}/deep/mine.txt`, 'utf8')).toBe('mine');
}, 60_000);

test('a link in the place of the notes leads nowhere', async () => {
  using place = new Place();
  const w = await wallet(place), path = place.put('thing.bin', noise(1000, 7)), other = place.at('other');
  mkdirSync(`${other}/evm`, { recursive: true });
  writeFileSync(`${other}/stored`, 'keep');
  symlinkSync(other, `${path}.tarfun`);
  for (const args of [['save', path, '--on', 'evm-local', ...node(), '--wallet', `evm-local=${w.path}`, '--yes'], ['resume', path, '--yes']]) expect(ends(await run(args), 1).err).toContain('is a link or no folder');
  expect(readdirSync(other).sort()).toEqual(['evm', 'stored']);
  // A link inside is taken away and not followed.
  renameSync(`${path}.tarfun`, place.at('away'));
  mkdirSync(`${path}.tarfun`);
  place.put('letter', 'only here');
  for (const name of ['save.json.new', 'evm-local.log', 'stored', 'blocks.new']) symlinkSync(place.at('letter'), `${path}.tarfun/${name}`);
  symlinkSync(other, `${path}.tarfun/evm`);
  ends(await run(['save', path, '--on', 'evm-local', ...node(), '--wallet', `evm-local=${w.path}`, '--yes']));
  expect(new TextDecoder().decode(place.bytes('letter'))).toBe('only here');
  expect(readdirSync(other).sort()).toEqual(['evm', 'stored']);
}, 60_000);

test('data that was read never brings notes of a save with it', async () => {
  using place = new Place();
  const chain = new EvmMock(), entry = (path: string, text: string): FolderEntry => ({ path, data: bytesSource(toUtf8(text)) }), pack = async (...entries: FolderEntry[]): Promise<Uint8Array> => { const out: Uint8Array[] = []; for await (const p of makeFolder(entries).bytes()) out.push(p.slice()); return new Uint8Array(Buffer.concat(out)); };
  const names = ['a.txt.tarfun', 'a.txt.TARFUN', 'a.txt.TarFun', 'a.txt.tarfun.', 'a.txt.tarfun ', 'a.txt.tar\u200dfun', 'a.txt.\uff54arfun', 'a.txt.tarfun::$DATA', 'notes 12:30.txt.tarfun', 'notes 12\uff1a30.txt.tarfun', 'a:b:c.tarfun. '], url = chain.start(), from = ['--node', `evm-local=${url}`];
  try {
    for (const [i, name] of names.entries()) {
      const tar = await pack(entry('a.txt', 'hello\n'), entry(`deep/${name}/save.json`, '{}')), { id } = await saveOn(chain, tar, { piece: 125_000, opening: { type: 'folder', name: 'site' } });
      const r = ends(await run(['read', id, ...from, '--to', place.at(`to-${i}`)]), 1);
      expect(r.err).toContain('The item is VALID, and its folder holds');
      expect(readdirSync(place.at(`to-${i}`))).toEqual([]);
      const one = await saveOn(chain, toUtf8('{}'), { piece: 125_000, opening: { type: 'text/plain', name } }), to = place.at(`one-${i}`);
      ends(await run(['read', one.id, ...from, '--to', to]));
      expect(readdirSync(to)[0]!.normalize('NFKC').toLowerCase()).not.toMatch(/\.tarfun[. ]*$/);
      expect(existsSync(`${to}/a.txt.tarfun`)).toBe(false);
      // A folder of its own can carry the name as well.
      const whole = await saveOn(chain, await pack(entry('save.json', '{}')), { piece: 125_000, opening: { type: 'folder', name } });
      ends(await run(['read', whole.id, ...from, '--to', place.at(`whole-${i}`)]));
      expect(readdirSync(place.at(`whole-${i}`))[0]!.normalize('NFKC').toLowerCase()).not.toMatch(/\.tarfun[. ]*$/);
    }
    // Names that are close to it are names like any other.
    const tar = await pack(entry('a.tarfun.txt', 'one'), entry('tarfun/b', 'two'), entry('at 12:30.txt', 'three')), { id } = await saveOn(chain, tar, { piece: 125_000, opening: { type: 'folder', name: 'my.tarfuns' } });
    ends(await run(['read', id, ...from, '--to', place.at('fine')]));
    expect(readdirSync(place.at('fine/my.tarfuns')).sort()).toEqual(['a.tarfun.txt', 'at 12:30.txt', 'tarfun']);
  } finally { chain.stop(); }
}, 120_000);
