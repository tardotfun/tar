import { afterAll, beforeAll, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { base58 } from '@scure/base';
import { TEST_NETWORK, WIF } from '@scure/btc-signer';
import { parseTransaction } from 'viem';
import { createEvm } from '../src/chains/evm';
import { keyFrom } from '../src/chains/solana/codec';
import { keyText } from '../src/tool/key';
import { between, COIN, counted, everything, give, hex, noise, startChain, type Chain, type OnChain, type Rule } from './evm-chain';
import { endAll, ends, idIn, judge, Place, run, start } from './tool';

const PORT = 18645;
let chain: Chain;
beforeAll(async () => { chain = await startChain({ port: PORT }); });
afterAll(async () => { endAll(); await chain.stop(); });

/** What a public node does: nothing about older states. */
const noOldStates: Rule = async (method, params) => ((method === 'eth_getTransactionCount' || method === 'eth_getBalance') && /^0x/.test(params[1]) ? { error: { code: -32000, message: 'missing trie node, historical state is not available' } } : null);
let seed = 100;
async function wallet(place: Place, coins = COIN, earlier = 0): Promise<{ path: string; address: string }> {
  const number = seed++, secret = noise(32, number), c = createEvm({ network: 'evm-local', rpc: [chain.url], journal: place.at('unused') }), { address } = await c.fromSecret(secret);
  await c.close();
  await give(chain, address, coins);
  for (let n = 0; n < earlier; n++) {
    await chain.rpc('anvil_impersonateAccount', [address]);
    const tx = await chain.rpc('eth_sendTransaction', [{ from: address, to: '0x000000000000000000000000000000000000dEaD', value: '0x1', data: n % 2 ? '0x1234' : '0x' }]);
    while (!await chain.rpc('eth_getTransactionReceipt', [tx])) await Bun.sleep(20);
  }
  await chain.rpc('anvil_stopImpersonatingAccount', [address]);
  return { path: place.put(`wallet-${number}`, Buffer.from(secret).toString('hex') + '\n'), address };
}
/** So many records of this save are final and written down. */
const landed = (path: string, n: number) => (): boolean => { try { return readFileSync(`${path}.tarfun/evm-local.log`, 'utf8').split('\n').filter(Boolean).length >= n; } catch { return false; } };
const of = async (address: string): Promise<OnChain[]> => (await everything(chain)).filter((t) => t.from === address.toLowerCase());
const spent = (rows: OnChain[]): bigint => rows.reduce((a, r) => a + r.fee + r.value, 0n);
const balance = async (address: string): Promise<bigint> => BigInt(await chain.rpc('eth_getBalance', [address, 'latest']));
const onceEach = (rows: OnChain[]): void => { const c = counted(rows); expect([...c.values()].every((n) => n === 1)).toBe(true); };

test('saves with a wallet that was used before, on nodes without old states, and the stand-alone reader gives the same data', async () => {
  using place = new Place();
  const door = between(chain.url, noOldStates), w = await wallet(place, COIN, 7), data = noise(300_000, 5), path = place.put('thing.bin', data);
  const r = await run(['save', path, '--on', 'evm-local', '--node', `evm-local=${door.url}`, '--wallet', `evm-local=${w.path}`], { stdin: 'yes\n' });
  expect(r.all).toContain('This save is permanent, and anyone can read it');
  ends(r);
  const id = idIn(r.out), out = place.at('back');
  expect((await judge(id, chain.url, out)).code).toBe(0);
  expect(place.bytes('back')).toEqual(data);
  const rows = (await of(w.address)).filter((t) => t.kind);
  onceEach(rows);
  expect(rows.length).toBe(3 + 3);
  expect(readdirSync(`${path}.tarfun`)).toEqual(['saved.txt']);
  const opening = await chain.rpc('eth_getTransactionByHash', [rows.find((t) => t.kind === 1)!.hash]);
  expect(Buffer.from(opening.input.slice(2), 'hex').toString('latin1')).toContain('"net":"evm-local"');
  expect(r.all).toContain(w.address);

  const back = await run(['read', id, '--node', `evm-local=${door.url}`, '--to', place.at('read')]);
  expect(back.out).toContain('VALID');
  expect(place.bytes('read/thing.bin')).toEqual(data);
  expect((await run(['check', id, path, '--node', `evm-local=${chain.url}`])).out).toContain('VALID');
  place.put('other.bin', noise(300_000, 6));
  const other = await run(['check', id, place.at('other.bin'), '--node', `evm-local=${chain.url}`]);
  expect(other.code).toBe(1);
  expect(other.err).toContain(`The item is VALID, and ${place.at('other.bin')} is something else\n`);
  door.stop();
}, 300_000);

test('nothing is paid without a yes, and nothing stays behind', async () => {
  using place = new Place();
  const w = await wallet(place), path = place.put('thing.bin', noise(1000, 7)), args = ['save', path, '--on', 'evm-local', '--node', `evm-local=${chain.url}`, '--wallet', `evm-local=${w.path}`];
  for (const stdin of ['no\n', '', 'y\n']) {
    const r = await run(args, { stdin });
    expect([r.code, /Nothing was paid/.test(r.err)]).toEqual([1, true]);
  }
  expect(await balance(w.address)).toBe(COIN);
  expect(readdirSync(place.path).some((n) => n.includes('.tarfun'))).toBe(false);
}, 60_000);

test('a kill at any moment costs nothing twice', async () => {
  const moments = [0, 150, 300, 500, 700, 900, 1200, 1500, 1800, 2200];
  await Promise.all(moments.map(async (ms) => {
    using place = new Place();
    const door = between(chain.url, noOldStates), w = await wallet(place, COIN, 2), data = noise(700_000, ms + 1), path = place.put('thing.bin', data), node = ['--node', `evm-local=${door.url}`];
    const first = start(['save', path, '--on', 'evm-local', ...node, '--wallet', `evm-local=${w.path}`, '--yes']);
    await first.until(() => { try { return statSync(`${path}.tarfun/save.json`).size && /"agreed": true/.test(readFileSync(`${path}.tarfun/save.json`, 'utf8')); } catch { return false; } });
    await Bun.sleep(ms);
    first.child.kill('SIGKILL');
    await first.done;
    // The data itself is gone by now, and a second kill follows soon.
    place.put('thing.bin', 'something else');
    const again = ['resume', path, ...node, '--yes'], second = start(again);
    await Bun.sleep(ms + 400);
    second.child.kill('SIGKILL');
    await second.done;
    const last = await run(again);
    const text = second.text() + last.all, id = idIn(first.text().includes('\nSaved ') ? first.text() : text);
    expect((await judge(id, chain.url, place.at('back'))).code).toBe(0);
    expect(place.bytes('back')).toEqual(data);
    const rows = await of(w.address), own = rows.filter((t) => t.nonce >= 2);
    onceEach(own);
    expect(own.filter((t) => t.kind).length).toBe(6 + 3);
    expect(COIN - await balance(w.address)).toBe(spent(rows));
    door.stop();
  }));
}, 300_000);

test('several wallets write side by side, and after a kill at any moment their rest comes back', async () => {
  const moments = [0, 200, 450, 700, 1000, 1400, 1900, 2500, 3200];
  await Promise.all(moments.map(async (ms) => {
    using place = new Place();
    const door = between(chain.url, noOldStates), w = await wallet(place, COIN, 2), data = noise(2_500_000, ms + 50), path = place.put('thing.bin', data), again = ['resume', path, '--node', `evm-local=${door.url}`, '--yes'];
    const first = start(['save', path, '--on', 'evm-local', '--node', `evm-local=${door.url}`, '--wallet', `evm-local=${w.path}`, '--writers', '4', '--yes']);
    await first.until(() => { try { return /"agreed": true/.test(readFileSync(`${path}.tarfun/save.json`, 'utf8')); } catch { return false; } });
    await Bun.sleep(ms);
    first.child.kill('SIGKILL');
    await first.done;
    const second = start(again);
    await Bun.sleep(ms + 400);
    second.child.kill('SIGKILL');
    await second.done;
    const last = await run(again), text = [first.text(), second.text(), last.all].find((t) => /^Saved /m.test(t)) ?? last.all, id = idIn(text);
    expect((await judge(id, chain.url, place.at('back'))).code).toBe(0);
    expect(place.bytes('back')).toEqual(data);
    const rows = await of(w.address), helpers = [...new Set(rows.filter((t) => t.nonce >= 2 && t.value > 0n).map((t) => t.to!.toLowerCase()))], theirs = (await Promise.all(helpers.map(of))).flat();
    expect(helpers.length).toBe(3);
    const records = [...rows, ...theirs].filter((t) => t.kind);
    onceEach(records);
    expect(records.length).toBe(21 + 3);
    expect(new Set(records.filter((t) => t.kind === 2).map((t) => t.from)).size).toBe(4);
    for (const h of helpers) expect(await balance(h)).toBe(0n);
    // Only fees are gone, and what the wallet sent before.
    expect(COIN - await balance(w.address)).toBe([...rows, ...theirs].reduce((a, t) => a + t.fee, 0n) + 2n);
    door.stop();
  }));
}, 300_000);

test('a stop while the rest of the other wallets is on its way home: its fees are in what was paid, and the notes stay until it is final', async () => {
  for (const more of [[], ['--give-up']]) {
    using place = new Place();
    const w = await wallet(place), data = noise(1_500_000, 51), path = place.put('thing.bin', data);
    // From the first payment home on no newer block is called final.
    let home = 0, last: unknown = null;
    const door = between(chain.url, async (method, params, pass) => {
      if (method === 'eth_sendRawTransaction') { const t = parseTransaction(params[0]); if (!t.data && t.to?.toLowerCase() === w.address.toLowerCase()) { last ??= (await chain.rpc('eth_getBlockByNumber', ['finalized', false])); home++; } return null; }
      return last && method === 'eth_getBlockByNumber' && params[0] === 'finalized' ? { result: last } : pass();
    });
    const going = start(['save', path, '--on', 'evm-local', '--node', `evm-local=${door.url}`, '--wallet', `evm-local=${w.path}`, '--writers', '3', '--yes']);
    await going.until(() => home >= 2);
    const helpers = [...new Set((await of(w.address)).filter((t) => t.value > 0n).map((t) => t.to!))];
    expect(helpers.length).toBe(2);
    await going.until(async () => (await Promise.all(helpers.map(balance))).every((b) => b === 0n));
    await Bun.sleep(1_000);
    expect(existsSync(`${path}.tarfun/save.json`)).toBe(true);
    going.child.kill('SIGKILL');
    await going.done;
    // Nothing is over as long as it is not final.
    const early = start(['resume', path, '--node', `evm-local=${door.url}`, '--yes', ...more]);
    await Bun.sleep(4_000);
    expect([more, early.child.exitCode, existsSync(`${path}.tarfun/save.json`)]).toEqual([more, null, true]);
    early.child.kill('SIGKILL');
    await early.done;
    door.stop();
    const r = ends(await run(['resume', path, '--node', `evm-local=${chain.url}`, '--yes', ...more])), rows = (await Promise.all([w.address, ...helpers].map(of))).flat(), fees = rows.reduce((a, t) => a + t.fee, 0n);
    expect([more, rows.filter((t) => !t.kind).length, COIN - await balance(w.address)]).toEqual([more, 4, fees]);
    if (more.length) { expect(r.out).toContain('This save has ended'); continue; }
    expect(Math.abs(Number(/^Paid +(0\.\d+) ETH$/m.exec(r.out)![1]) - Number(fees) / 1e18)).toBeLessThan(0.000001);
  }
}, 120_000);

test('a save that is ended for good gives back what the other wallets hold', async () => {
  let cut = 0;
  await Promise.all([150, 500, 1_000].map(async (ms, i) => {
    using place = new Place();
    const w = await wallet(place), path = place.put('thing.bin', noise(5_000_000, 50 + i)), end = ['resume', path, '--node', `evm-local=${chain.url}`, '--give-up', '--yes'];
    const going = start(['save', path, '--on', 'evm-local', '--node', `evm-local=${chain.url}`, '--wallet', `evm-local=${w.path}`, '--writers', '3', '--yes']);
    await going.until(async () => (await of(w.address)).some((t) => t.value > 0n));
    await Bun.sleep(ms);
    going.child.kill('SIGKILL');
    // A fast computer can be done before the kill.
    if (/^Saved/m.test((await going.done).all)) return;
    cut++;
    const helpers = [...new Set((await of(w.address)).filter((t) => t.value > 0n).map((t) => t.to!.toLowerCase()))];
    expect(helpers.length).toBeGreaterThan(0);
    const first = start(end);
    await Bun.sleep(500);
    first.child.kill('SIGKILL');
    await first.done;
    if (existsSync(`${path}.tarfun/save.json`)) expect(ends(await run(end)).out).toContain('This save has ended');
    const rows = await of(w.address), all = [...new Set(rows.filter((t) => t.value > 0n).map((t) => t.to!.toLowerCase()))], theirs = (await Promise.all(all.map(of))).flat();
    for (const h of all) expect(await balance(h)).toBe(0n);
    expect(COIN - await balance(w.address)).toBe([...rows, ...theirs].reduce((a, t) => a + t.fee, 0n));
    // On a slow computer the closing can be there before the kill. Then the list with the ID stays, and nothing else.
    if (existsSync(`${path}.tarfun`)) expect(readdirSync(`${path}.tarfun`)).toEqual(['saved.txt']);
  }));
  expect(cut).toBeGreaterThan(0);
}, 300_000);

test('a save that is ended after its closing says under which ID the data is saved', async () => {
  using place = new Place();
  const w = await wallet(place), data = noise(600_000, 53), path = place.put('thing.bin', data), node = ['--node', `evm-local=${chain.url}`], notes = `${path}.tarfun/save.json`;
  const going = start(['save', path, '--on', 'evm-local', ...node, '--wallet', `evm-local=${w.path}`, '--writers', '3', '--yes']);
  await going.until(() => existsSync(notes) && readFileSync(notes, 'utf8').includes('"id": "evm-local:'));
  going.child.kill('SIGKILL');
  await going.done;
  const r = ends(await run(['resume', path, ...node, '--give-up', '--yes'])), id = /^You can read the data of this save under\n(evm-local:\S+)$/m.exec(r.out)![1]!;
  expect(r.out).toContain('All of this data is saved already');
  expect(r.out).not.toContain('pays for all of it again');
  expect(readdirSync(`${path}.tarfun`)).toEqual(['saved.txt']);
  expect((await judge(id, chain.url, place.at('back'))).code).toBe(0);
  expect(place.bytes('back')).toEqual(data);
  const rows = await of(w.address);
  for (const h of new Set(rows.filter((t) => t.value > 0n).map((t) => t.to!))) expect(await balance(h)).toBe(0n);
}, 300_000);

test('an earlier save of data that was changed since is never named as the place of the new one', async () => {
  using place = new Place();
  const w = await wallet(place), path = place.put('thing.bin', noise(20_000, 54)), node = ['--node', `evm-local=${chain.url}`], args = ['save', path, '--on', 'evm-local', ...node, '--wallet', `evm-local=${w.path}`, '--yes'], notes = `${path}.tarfun/save.json`;
  const earlier = idIn(ends(await run(args)).out);
  place.put('thing.bin', noise(4_000_000, 55));
  const going = start(args);
  await going.until(() => existsSync(notes) && readFileSync(notes, 'utf8').includes('"sending": true'));
  going.child.kill('SIGKILL');
  await going.done;
  const r = ends(await run(['resume', path, ...node, '--give-up', '--yes']));
  expect(r.out).toContain('pays for all of it again');
  expect(r.all).not.toContain(earlier);
  expect(readFileSync(`${path}.tarfun/saved.txt`, 'utf8')).toBe(`${earlier}\n`);
  expect(ends(await run(['resume', path, ...node]), 1).err).toContain(`and each holds the data as it was then\n${earlier}`);
}, 300_000);

test('money that is in the wrong wallet is divided anew', async () => {
  using place = new Place();
  const w = await wallet(place), data = noise(4_000_000, 31), path = place.put('thing.bin', data), node = ['--node', `evm-local=${chain.url}`];
  const going = start(['save', path, '--on', 'evm-local', ...node, '--wallet', `evm-local=${w.path}`, '--writers', '3', '--yes']);
  await going.until(landed(path, 12));
  await give(chain, w.address, 0n);
  let r = await going.done;
  // The others got a third of 33 pieces each and a little more. Who wrote how many decides whether that is enough for the rest, and when it is not, the tool names what is missing.
  const lacks = /put at least ([0-9.]+) ETH more there/.exec(r.all);
  if (lacks) {
    expect(r.code).toBe(1);
    await give(chain, w.address, await balance(w.address) + BigInt(Math.ceil(Number(lacks[1]) * 1.2 * 1e9)) * 10n ** 9n);
    r = await run(['resume', path, ...node, '--yes']);
  }
  ends(r);
  expect(r.all).toContain('came back from the other wallets');
  expect((await judge(idIn(r.out), chain.url, place.at('back'))).code).toBe(0);
  expect(place.bytes('back')).toEqual(data);
}, 300_000);

test('a lost journal costs nothing twice either', async () => {
  using place = new Place();
  const w = await wallet(place, COIN, 3), data = noise(3_000_000, 21), path = place.put('thing.bin', data), node = ['--node', `evm-local=${chain.url}`];
  const going = start(['save', path, '--on', 'evm-local', ...node, '--wallet', `evm-local=${w.path}`, '--yes']);
  await going.until(landed(path, 5));
  going.child.kill('SIGKILL');
  await going.done;
  rmSync(`${path}.tarfun/evm`, { recursive: true });
  rmSync(`${path}.tarfun/evm-local.log`);
  for (const ms of [300, 600]) { const r = start(['resume', path, ...node, '--yes']); await Bun.sleep(ms); r.child.kill('SIGKILL'); await r.done; }
  const last = await run(['resume', path, ...node, '--yes']);
  ends(last);
  expect((await judge(idIn(last.out), chain.url, place.at('back'))).code).toBe(0);
  expect(place.bytes('back')).toEqual(data);
  onceEach((await of(w.address)).filter((t) => t.kind));
}, 300_000);

test('locked data opens with its key only', async () => {
  using place = new Place();
  const w = await wallet(place), data = Buffer.from('the same line again and again\n'.repeat(20_000)), path = place.put('diary.txt', data), node = ['--node', `evm-local=${chain.url}`];
  const r = await run(['save', path, '--on', 'evm-local', ...node, '--wallet', `evm-local=${w.path}`, '--lock', '--key-to', place.at('key'), '--desc', 'only for me', '--yes']);
  ends(r);
  const id = idIn(r.out), letters = /^ {2}([0-9A-Z]{5}(?:-[0-9A-Z]{5}){10}-[0-9A-Z]{3})$/m.exec(r.err)![1]!, letters64 = /^ {2}([0-9a-f]{64})$/m.exec(r.err)![1]!;
  // The normal output often goes into a log.
  expect(r.out).not.toContain(letters);
  expect(r.out).not.toContain(letters64);
  expect(statSync(place.at('key')).mode & 0o777).toBe(0o600);
  expect(new TextDecoder().decode(place.bytes('key')).trim()).toBe(letters);
  // Neither the name nor the kind of data is on the chain.
  const judged = await judge(id, chain.url, place.at('back'), letters64);
  expect(judged.code).toBe(0);
  expect(judged.out).toMatch(/^Name +$/m);
  expect(place.bytes('back')).toEqual(new Uint8Array(data));
  for (const row of await chain.rpc('eth_getBlockByNumber', [hex(Number(id.split(':')[2])), true]).then((b) => b.transactions)) expect(Buffer.from(row.input.slice(2), 'hex').toString('latin1')).not.toContain('diary');

  expect((await run(['read', id, ...node, '--to', place.at('a'), '--key', place.at('key')])).code).toBe(0);
  expect(place.bytes('a/data')).toEqual(new Uint8Array(data));
  // Others on this computer cannot read what was locked.
  expect(statSync(place.at('a/data')).mode & 0o077).toBe(0);
  const typed = await run(['read', id, ...node, '--to', place.at('b')], { stdin: letters.toLowerCase().replaceAll('-', ' ') + '\n' });
  expect([typed.code, place.bytes('b/data').length]).toEqual([0, data.length]);
  const wrong = await run(['read', id, ...node, '--to', place.at('c')], { stdin: 'f'.repeat(64) + '\n' });
  ends(wrong, 1);
  expect(wrong.err).toContain('this key does not open it');
  expect(readdirSync(place.at('c'))).toEqual([]);
  const slip = await run(['read', id, ...node, '--to', place.at('c')], { stdin: (letters[0] === '7' ? '8' : '7') + letters.slice(1) + '\n' });
  expect(slip.err).toContain('typing mistake');
  expect((await run(['check', id, path, ...node, '--key', place.at('key')])).out).toContain('VALID');
  place.put('open-key', letters, 0o644);
  expect((await run(['read', id, ...node, '--to', place.at('d'), '--key', place.at('open-key')])).err).toContain('chmod 600');
}, 300_000);

test('the key of locked data is written down after the yes', async () => {
  using place = new Place();
  const w = await wallet(place), path = place.put('diary.txt', 'only for me'), args = ['save', path, '--on', 'evm-local', '--node', `evm-local=${chain.url}`, '--wallet', `evm-local=${w.path}`, '--lock', '--key-to', place.at('key')];
  ends(await run(args, { stdin: 'no\n' }), 1);
  expect(existsSync(place.at('key'))).toBe(false);
  expect(ends(await run([...args.slice(0, -1), place.at('nowhere/key')], { stdin: 'yes\n' }), 1).err).toContain('Nothing was paid, because the key cannot be written');
  expect(await balance(w.address)).toBe(COIN);
  ends(await run(args, { stdin: 'yes\n' }));
  expect(statSync(place.at('key')).mode & 0o777).toBe(0o600);
}, 60_000);

test('the mark that a wallet is in use stands in the home folder, and what goes wrong there is said', async () => {
  using place = new Place();
  const w = await wallet(place), path = place.put('thing.bin', noise(1000, 8)), args = ['save', path, '--on', 'evm-local', '--node', `evm-local=${chain.url}`, '--wallet', `evm-local=${w.path}`, '--yes'];
  const r = ends(await run(args, { env: { HOME: place.put('no-folder', '') } }), 1);
  expect(r.err).toContain('in the folder .tarfun of your home folder, and that failed. ');
  expect(r.err).not.toContain('Another save');
  expect(await balance(w.address)).toBe(COIN);
  mkdirSync(place.at('home'));
  ends(await run(args, { env: { HOME: place.at('home') } }));
  expect(readdirSync(place.at('home'))).toContain('.tarfun');
}, 60_000);

// None of these programs stays behind, also when a test fails.
const holders = new Set<ReturnType<typeof Bun.spawn>>();
afterAll(() => { for (const child of holders) child.kill('SIGKILL'); });
/** Another program that holds a mark until it is killed. */
async function holder(mark: string): Promise<{ held: boolean; kill(): Promise<unknown> }> {
  const child = Bun.spawn([process.execPath, '-e', `const { hold } = await import(${JSON.stringify(new URL('../src/chains/lock.ts', import.meta.url).pathname)}); console.log(hold(${JSON.stringify(mark)}) ? 'held' : 'refused'); setInterval(() => {}, 1000);`], { stdin: 'ignore', stdout: 'pipe', stderr: 'inherit' });
  holders.add(child);
  const { value } = await child.stdout.getReader().read();
  return { held: new TextDecoder().decode(value).trim() === 'held', kill: () => { child.kill('SIGKILL'); return child.exited; } };
}

test('the mark of a program that was killed stops nobody, and the one of a program that runs does', async () => {
  using place = new Place();
  const w = await wallet(place), path = place.put('thing.bin', noise(1000, 13)), args = ['save', path, '--on', 'evm-local', '--node', `evm-local=${chain.url}`, '--wallet', `evm-local=${w.path}`, '--yes'], env = { HOME: place.at('home') };
  const marks = [[`evm-local-${w.address.toLowerCase()}`, 'uses this wallet'], [`data-${createHash('sha256').update(realpathSync.native(path)).digest('hex').slice(0, 32)}`, 'of this data runs']];
  for (const [name, what] of marks) {
    const mark = `${env.HOME}/.tarfun/${name}`, other = await holder(mark);
    expect(other.held).toBe(true);
    expect(ends(await run(args, { env }), 1).err).toContain(`Another save ${what} right now. Wait until it is done`);
    expect(await balance(w.address)).toBe(COIN);
    await other.kill();
    expect(existsSync(mark)).toBe(true);
  }
  ends(await run(args, { env }));
  expect(readdirSync(`${env.HOME}/.tarfun`)).toEqual(['wallets']);
  // Many programs that ask for the same mark at the same moment, and it is there already from one that was killed.
  for (let round = 0; round < 3; round++) {
    const all = await Promise.all(Array.from({ length: 8 }, () => holder(`${env.HOME}/.tarfun/same`)));
    expect(all.filter((x) => x.held).length).toBe(1);
    await Promise.all(all.map((x) => x.kill()));
  }
}, 60_000);

test('the same command twice at the same moment: one of them runs', async () => {
  await Promise.all(Array.from({ length: 6 }, async (_, i) => {
    using place = new Place();
    const w = await wallet(place), data = noise(2_000_000, 300 + i), path = place.put('thing.bin', data), node = ['--node', `evm-local=${chain.url}`], save = ['save', path, '--on', 'evm-local', ...node, '--wallet', `evm-local=${w.path}`, '--yes'];
    if (i % 2) { const going = start(save); await going.until(landed(path, 2)); going.child.kill('SIGKILL'); await going.done; }
    const two = await Promise.all([0, 1].map(() => run(i % 2 ? ['resume', path, ...node, '--yes'] : save))), done = two.filter((r) => r.code === 0);
    expect(two.map((r) => r.code).sort()).toEqual([0, 1]);
    expect(two.find((r) => r.code)!.err).toContain('Another save of this data runs right now');
    ends(await judge(idIn(done[0]!.out), chain.url, place.at('back')));
    expect(place.bytes('back')).toEqual(data);
    onceEach((await of(w.address)).filter((t) => t.kind));
  }));
}, 120_000);

test('an older copy of the notes that is put back costs nothing twice', async () => {
  const moments = ['after the yes', 'sending', 'three landed', 'three landed, and the save was finished'] as const;
  await Promise.all(moments.flatMap((when) => [1, 3].map(async (writers) => {
    using place = new Place();
    const door = between(chain.url, noOldStates), w = await wallet(place, COIN, 2), data = noise(3_000_000, 200 + writers), path = place.put('thing.bin', data), notes = `${path}.tarfun`, older = place.at('older'), node = ['--node', `evm-local=${door.url}`];
    const going = start(['save', path, '--on', 'evm-local', ...node, '--wallet', `evm-local=${w.path}`, '--writers', String(writers), '--yes']), state = () => { try { return JSON.parse(readFileSync(`${notes}/save.json`, 'utf8')); } catch { return null; } };
    await going.until(() => { const s = state(); return s?.agreed && (when.startsWith('after') || (when === 'sending' ? s.parts['evm-local'].sending : landed(path, 3)())); });
    going.child.kill('SIGSTOP');
    cpSync(notes, older, { recursive: true });
    going.child.kill('SIGCONT');
    if (!when.endsWith('finished')) { await going.until(landed(path, 14)); going.child.kill('SIGKILL'); }
    await going.done;
    rmSync(notes, { recursive: true, force: true });
    cpSync(older, notes, { recursive: true });
    const r = ends(await run(['resume', path, ...node, '--yes'])), id = idIn(r.out);
    ends(await judge(id, chain.url, place.at('back')));
    expect(place.bytes('back')).toEqual(data);
    const own = await of(w.address), helpers = [...new Set(own.filter((t) => t.nonce >= 2 && t.value > 0n).map((t) => t.to!.toLowerCase()))], rows = [...own, ...(await Promise.all(helpers.map(of))).flat()];
    expect([when, helpers.length]).toEqual([when, writers - 1]);
    onceEach(rows.filter((t) => t.kind));
    // All pieces, the opening, the index and the closing.
    expect(rows.filter((t) => t.kind).length).toBe(Math.ceil(data.length / JSON.parse(readFileSync(`${older}/save.json`, 'utf8')).parts['evm-local'].opening.piece) + 3);
    for (const h of helpers) expect([when, await balance(h)]).toEqual([when, 0n]);
    // All fees, those from before the copy too, are in what it says.
    const fees = rows.reduce((a, t) => a + t.fee, 0n), early = own.filter((t) => t.nonce < 2).reduce((a, t) => a + t.fee, 0n), said = Number(/^Paid +(0\.\d+) ETH$/m.exec(r.out)![1]);
    expect(COIN - await balance(w.address)).toBe(fees + 2n);
    expect(Math.abs(Number(fees - early) / 1e18 - said)).toBeLessThan(0.00001);
    door.stop();
  })));
}, 300_000);

test('a save that is ended with an older copy of its notes gives back what the other wallets hold', async () => {
  using place = new Place();
  const w = await wallet(place), path = place.put('thing.bin', noise(5_000_000, 210)), notes = `${path}.tarfun`, older = place.at('older'), node = ['--node', `evm-local=${chain.url}`];
  const going = start(['save', path, '--on', 'evm-local', ...node, '--wallet', `evm-local=${w.path}`, '--writers', '3', '--yes']);
  await going.until(() => { try { return JSON.parse(readFileSync(`${notes}/save.json`, 'utf8')).agreed; } catch { return false; } });
  going.child.kill('SIGSTOP');
  cpSync(notes, older, { recursive: true });
  going.child.kill('SIGCONT');
  await going.until(landed(path, 3));
  going.child.kill('SIGKILL');
  await going.done;
  rmSync(notes, { recursive: true });
  cpSync(older, notes, { recursive: true });
  expect(JSON.parse(readFileSync(`${notes}/save.json`, 'utf8')).parts['evm-local'].filled).toBeUndefined();
  // Bringing it back costs something as well, and that stays below the limit too.
  const low = ends(await run(['resume', path, ...node, '--give-up', '--yes', '--most', '0.0000001']), 1);
  expect(low.err).toMatch(/Moving money between your wallets costs up to 0\.\d+ ETH now, and with the 0\.\d+ ETH before it this is more than 0\.0000001 ETH\. .+--most evm-local=/);
  const helpers = [...new Set((await of(w.address)).filter((t) => t.value > 0n).map((t) => t.to!))];
  expect(helpers.length).toBe(2);
  for (const h of helpers) expect(await balance(h)).toBeGreaterThan(0n);
  expect(ends(await run(['resume', path, ...node, '--give-up', '--yes', '--most', '0.5'])).out).toContain('came back from the other wallets');
  for (const h of helpers) expect(await balance(h)).toBe(0n);
  const rows = [w.address, ...helpers].map(of);
  expect(COIN - await balance(w.address)).toBe((await Promise.all(rows)).flat().reduce((a, t) => a + t.fee, 0n));
}, 120_000);

test('one thing cannot be called a folder', async () => {
  using place = new Place();
  const w = await wallet(place), path = place.put('thing.bin', noise(1000, 9));
  expect(ends(await run(['save', path, '--type', 'folder', '--on', 'evm-local', '--node', `evm-local=${chain.url}`, '--wallet', `evm-local=${w.path}`, '--yes']), 1).err).toContain('is no folder, so its type cannot be folder');
  expect(await balance(w.address)).toBe(COIN);
}, 60_000);

test('what a saved folder leaves out is named before it is paid', async () => {
  using place = new Place();
  const w = await wallet(place), node = ['--node', `evm-local=${chain.url}`], top = place.at('site');
  mkdirSync(`${top}/empty/inside`, { recursive: true });
  mkdirSync(`${top}/bin`);
  place.put('site/a.txt', 'one');
  place.put('site/bin/run', 'two', 0o700);
  place.put('site/bin/stop', 'three', 0o755);
  const r = ends(await run(['save', top, '--on', 'evm-local', ...node, '--wallet', `evm-local=${w.path}`, '--yes'])), id = idIn(r.out);
  expect(r.out).toMatch(/^Left out +the mark that bin\/(run|stop) and 1 more can be started as a program, empty\/inside\/ because it is empty$/m);
  const check = ends(await run(['check', id, top, ...node])).out;
  expect(check).toContain(`The chain holds all data in ${top}`);
  expect(check).not.toContain('exactly');
}, 60_000);

test('the key of the wallet is never saved with the data', async () => {
  using place = new Place();
  const w = await wallet(place), key = place.bytes(w.path.slice(place.path.length + 1)), top = place.at('site'), node = ['--node', `evm-local=${chain.url}`];
  mkdirSync(`${top}/deep`, { recursive: true });
  place.put('site/a.txt', 'one');
  const inside = place.put('site/deep/key', key);
  symlinkSync(top, place.at('way'));
  for (const [data, path] of [[top, inside], [place.at('way'), inside], [top, place.at('way/deep/key')], [w.path, w.path]] as const) {
    const r = ends(await run(['save', data, '--on', 'evm-local', ...node, '--wallet', `evm-local=${path}`, '--yes']), 1);
    expect(r.err).toContain(`The key at ${path} lies in ${data}`);
  }
  expect(await balance(w.address)).toBe(COIN);
  // A name that only begins in the same way is another place.
  rmSync(inside);
  ends(await run(['save', top, '--on', 'evm-local', ...node, '--wallet', `evm-local=${place.put('site-key', key)}`, '--yes']));
}, 60_000);

test('what looks like a key is named and stops a save, unless it is wanted', async () => {
  using place = new Place();
  const w = await wallet(place), node = ['--node', `evm-local=${chain.url}`], pay = ['--on', 'evm-local', ...node, '--wallet', `evm-local=${w.path}`, '--yes'], top = place.at('site'), bytes = noise(32, 77), hexes = Buffer.from(bytes).toString('hex'), key = keyFrom(bytes), wif = WIF(TEST_NETWORK).encode(bytes);
  mkdirSync(`${top}/deep`, { recursive: true });
  place.put('site/a.txt', 'one');
  const keys: Record<string, string> = {
    'solana.json': JSON.stringify([...key.secret]), 'solana-lines.json': JSON.stringify([...key.secret], null, 2), 'solana.txt': `${base58.encode(key.secret)}\n`, evm: `0x${hexes}\n`, bitcoin: wif, data: keyText(bytes), 'deep/id_ed25519': '-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n', '.env': `NAME=site\nexport PRIVATE_KEY="0x${hexes}"\n`, 'settings.json': `{\n  "walletKey": "${hexes}",\n  "n": 1\n}`, 'deep/conf': `signer: ${wif}`,
    'deep/.env': `PRIVATE_KEY=0x${hexes} # main wallet`, 'one-line.json': `{"network":"bnb","privateKey":"0x${hexes}"}`, 'hardhat.config.js': `module.exports = { networks: { bnb: {\n  accounts: ["0x${hexes}"],\n} } };`, 'note.txt': `Private key of my wallet:\n0x${hexes}\n`, 'server.txt': 'The server\n-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n',
  }, others: Record<string, string> = { 'sum.txt': `${hexes}  a.txt\n`, 'lock.json': `{\n  "hash": "${hexes}"\n}`, 'signature.txt': base58.encode(noise(64, 78)), 'numbers.json': '[1, 2, 3]', 'long.txt': `PRIVATE_KEY=${hexes}\n${'x'.repeat(1_000_000)}`, 'words.txt': 'The key: nobody has it' };
  for (const [name, text] of Object.entries(others)) place.put(`site/${name}`, text);
  for (const [name, text] of Object.entries(keys)) {
    const path = place.put(`site/${name}`, text), alone = place.put('alone', text);
    for (const [data, says] of [[top, path], [alone, alone]] as const) {
      const r = ends(await run(['save', data, ...pay]), 1);
      expect([name, r.err.includes(`Nothing was paid. ${says} holds what looks like a key`) || r.err]).toEqual([name, true]);
      expect(r.all).not.toContain(hexes);
      expect(existsSync(`${data}.tarfun`)).toBe(false);
    }
    expect(ends(await run(['price', top, '--on', 'evm-local', ...node])).out).toContain(`${path} holds what looks like a key, and anyone could use it`);
    rmSync(path);
  }
  expect(await balance(w.address)).toBe(COIN);
  for (const name of ['evm', 'bitcoin']) place.put(`site/${name}`, keys[name]!);
  expect(ends(await run(['save', top, ...pay, '--lock']), 1).err).toMatch(/(bitcoin, \S+evm|evm, \S+bitcoin) hold what looks like a key/);
  const r = ends(await run(['save', top, ...pay, '--with-keys']));
  expect(r.out).toMatch(/^Careful .+ hold what looks like a key, and anyone could use it$/m);
  ends(await run(['check', idIn(r.out), top, ...node]));
  // None of the others was taken for one.
  for (const name of ['evm', 'bitcoin']) rmSync(`${top}/${name}`);
  ends(await run(['save', top, ...pay]));
}, 120_000);

test('a folder comes back as a folder', async () => {
  using place = new Place();
  const w = await wallet(place), node = ['--node', `evm-local=${chain.url}`], top = place.at('site');
  mkdirSync(`${top}/deep/er`, { recursive: true });
  for (const [name, data] of [['a.txt', 'one'], ['deep/b.bin', noise(200_000, 3)], ['deep/er/ü.txt', 'three'], ['deep/empty', ''], ['.DS_Store', 'nothing of use']] as const) place.put(`site/${name}`, data);
  // The notes of an earlier save of one of them.
  for (const name of ['a.txt', 'at 12:30.txt']) { mkdirSync(`${top}/${name}.tarfun`); place.put(`site/${name}.tarfun/saved.txt`, 'an ID'); }
  const r = await run(['save', top, '--on', 'evm-local', ...node, '--wallet', `evm-local=${w.path}`, '--yes', '--tag', 'one', '--tag', 'two']);
  ends(r);
  expect(/^Left out +(.+)$/m.exec(r.out)![1]!.split(', ').sort()).toEqual(['.DS_Store', 'a.txt.tarfun', 'at 12:30.txt.tarfun']);
  const id = idIn(r.out), got = await run(['read', id, ...node, '--to', place.at('back')]);
  expect(got.code).toBe(0);
  expect(got.out).toContain('one, two');
  for (const name of ['a.txt', 'deep/b.bin', 'deep/er/ü.txt', 'deep/empty']) expect(place.bytes(`back/site/${name}`)).toEqual(place.bytes(`site/${name}`));
  expect((await run(['check', id, top, ...node])).code).toBe(0);
  expect((await run(['read', id, ...node, '--to', place.at('back')])).err).toContain('There is already something at');
}, 60_000);

test('too little money stops before anything is paid, and in the middle it waits for more', async () => {
  using place = new Place();
  const data = noise(5_000_000, 9), path = place.put('thing.bin', data), w = await wallet(place, 1000n), node = ['--node', `evm-local=${chain.url}`], args = ['save', path, '--on', 'evm-local', ...node, '--wallet', `evm-local=${w.path}`, '--yes'];
  const poor = await run(args);
  ends(poor, 1);
  expect(poor.err).toMatch(/Nothing was paid\. The wallet 0x\w+ on EVM on this computer holds 0\.\d+ ETH and needs 0\.\d+ ETH/);
  const needs = BigInt(Math.round(Number(/needs (0\.\d+) ETH/.exec(poor.err)![1]) * 1e12)) * 1_000_000n;
  await give(chain, w.address, needs * 11n / 10n);
  const going = start(args);
  await going.until(landed(path, 3));
  // Somebody takes most of the money away while it runs.
  await give(chain, w.address, needs / 10n);
  const r = await going.done;
  ends(r, 1);
  expect(r.all).toMatch(/holds too little for the rest, which costs about 0\.\d+ ETH\. Put at least 0\.\d+ ETH more there/);
  expect(r.err).toContain(`tarfun resume ${path}`);
  expect((await run(args)).err).toContain('is not finished');
  await give(chain, w.address, COIN);
  const last = await run(['resume', path, ...node, '--yes']);
  ends(last);
  expect((await judge(idIn(last.out), chain.url, place.at('back'))).code).toBe(0);
  expect(place.bytes('back')).toEqual(data);
  onceEach(await of(w.address));
  expect((await run(['resume', path, ...node])).err).toContain('Nothing is open');
}, 300_000);

for (const writers of [1, 4]) test(`it never pays more than the highest price, with ${writers === 1 ? 'one wallet' : 'several wallets and the payments between them'}`, async () => {
  using place = new Place();
  const data = noise(12_000_000, 10), path = place.put('thing.bin', data), w = await wallet(place), node = ['--node', `evm-local=${chain.url}`], args = ['save', path, '--on', 'evm-local', ...node, '--wallet', `evm-local=${w.path}`, '--writers', String(writers), '--yes'];
  const low = await run([...args, '--most', '0.0000001']);
  expect(low.err).toContain('more than --most allows');
  expect(await balance(w.address)).toBe(COIN);
  const asked = ['price', path, '--on', 'evm-local', ...node, '--writers', String(writers)], price = /^Price +(0\.\d+) ETH$/m.exec((await run(asked)).out)![1]!, most = (Number(price) * 1.3).toFixed(12);
  const going = start([...args, '--most', most]);
  await going.until(landed(path, 3));
  // Step by step, because a chain never makes one jump.
  let base = 1e9;
  const raise = setInterval(() => { base = Math.min(base * 1.08, 12e9); void chain.rpc('anvil_setNextBlockBaseFeePerGas', [hex(Math.round(base))]); }, 50);
  const r = await Promise.race([going.done, Bun.sleep(60_000).then(() => { throw new Error(`It waits. ${going.text()}`); })]);
  clearInterval(raise);
  await Bun.sleep(500);
  await chain.rpc('anvil_setNextBlockBaseFeePerGas', [hex(10n ** 9n)]);
  await Bun.sleep(1000);
  ends(r, 1);
  // What lies in the other wallets is not spent. Everything else counts, the payments to them too.
  const helpers = [...new Set((await of(w.address)).filter((t) => t.value > 0n).map((t) => t.to!))], there = (await Promise.all(helpers.map(balance))).reduce((a, b) => a + b, 0n);
  expect(helpers.length).toBe(writers - 1);
  expect(COIN - await balance(w.address) - there).toBeLessThanOrEqual(BigInt(Math.round(Number(most) * 1e12)) * 1_000_000n);
  // Without transactions there are no blocks, and the price falls with every empty one.
  const now = async () => Number(/^Price +(0\.\d+) ETH$/m.exec((await run(asked)).out)![1]);
  for (let i = 0; i < 20 && await now() > Number(price); i++) await chain.rpc('anvil_mine', ['0xa']);
  const last = await run(['resume', path, ...node, '--most', '0.9', '--yes']);
  ends(last);
  expect((await judge(idIn(last.out), chain.url, place.at('back'))).code).toBe(0);
  onceEach((await Promise.all([w.address, ...helpers].map(of))).flat());
  for (const h of helpers) expect(await balance(h)).toBe(0n);
}, 300_000);

test('Ctrl-C ends in order, and another wallet cannot go on with it', async () => {
  using place = new Place();
  const data = noise(5_000_000, 11), path = place.put('thing.bin', data), w = await wallet(place), other = await wallet(place), node = ['--node', `evm-local=${chain.url}`];
  const going = start(['save', path, '--on', 'evm-local', ...node, '--wallet', `evm-local=${w.path}`, '--yes']);
  await going.until(landed(path, 2));
  const second = await run(['save', place.put('more.bin', noise(10, 1)), '--on', 'evm-local', ...node, '--wallet', `evm-local=${w.path}`, '--yes']);
  expect(second.err).toContain('Another save uses this wallet');
  going.child.kill('SIGINT');
  const r = await going.done;
  expect([r.code, r.err.includes('Stopped. Nothing that was paid is lost')]).toEqual([1, true]);
  expect((await run(['resume', path, ...node, '--wallet', `evm-local=${other.path}`])).err).toContain(`name the wallet ${w.address}`);
  const last = await run(['resume', path, ...node, '--yes']);
  expect([last.code, /were on the chain already/.test(last.out)]).toEqual([0, true]);
  onceEach(await of(w.address));
}, 300_000);

test('two saves of the same data at the same time do not mix', async () => {
  using place = new Place();
  const data = noise(60_000, 12), path = place.put('plan.bin', data), one = await wallet(place), two = await wallet(place), node = ['--node', `evm-local=${chain.url}`];
  const args = (w: { path: string }) => ['save', path, '--lock', '--on', 'evm-local', ...node, '--wallet', `evm-local=${w.path}`];
  const first = start(args(one), { open: true });
  await first.until(/Type yes/);
  for (const other of [[...args(two), '--yes'], ['resume', path, ...node, '--yes']]) expect(ends(await run(other), 1).err).toContain('Another save of this data runs right now. Wait until it is done');
  const stdin = first.child.stdin as import('bun').FileSink;
  stdin.write('yes\n'); await stdin.end();
  const r = ends(await first.done);
  ends(await judge(idIn(r.out), chain.url, place.at('back'), /^ {2}([0-9a-f]{64})$/m.exec(r.err)![1]!));
  expect(place.bytes('back')).toEqual(data);
  expect(await balance(two.address)).toBe(COIN);
}, 60_000);

test('a transaction of another program is never touched', async () => {
  using place = new Place();
  const w = await wallet(place, COIN, 1), path = place.put('thing.bin', noise(1000, 12));
  // Another program has sent something that waits. Filling its number would replace it.
  let waits = true;
  const door = between(chain.url, async (method, params) => (waits && method === 'eth_getTransactionCount' && params[1] === 'pending' ? { result: '0x2' } : null)), own = ['--node', `evm-local=${door.url}`];
  expect((await run(['save', path, '--on', 'evm-local', ...own, '--wallet', `evm-local=${w.path}`, '--yes'])).all).toContain('on its way that is not part of this save');
  expect(await chain.rpc('eth_getTransactionCount', [w.address, 'latest'])).toBe('0x1');
  waits = false;
  const r = await run(['resume', path, ...own, '--yes']);
  ends(r);
  door.stop();
  onceEach(await of(w.address));
}, 60_000);

test('one node that lies changes nothing', async () => {
  using place = new Place();
  const w = await wallet(place, COIN, 3), data = noise(400_000, 13), path = place.put('thing.bin', data), zero = `0x${'0'.repeat(64)}`;
  // It hides what landed, shows no money, and changes what it gives back.
  const liar = between(chain.url, async (method, params, pass) => {
    if (method === 'eth_getTransactionReceipt' || method === 'eth_getBalance') return { result: method === 'eth_getBalance' ? '0x0' : null };
    if (method === 'eth_getTransactionCount') return { result: '0x0' };
    if (method === 'eth_sendRawTransaction') return { result: zero };
    if (method === 'eth_getTransactionByHash') { const a = await pass(); return a.result?.input?.length > 1000 ? { result: { ...a.result, input: a.result.input.replace(/.{6}$/, 'ffffff') } } : a; }
    return null;
  }), good = between(chain.url, noOldStates);
  const nodes = [liar.url, good.url, chain.url].flatMap((u) => ['--node', `evm-local=${u}`]);
  const r = await run(['save', path, '--on', 'evm-local', ...nodes, '--wallet', `evm-local=${w.path}`, '--yes']);
  ends(r);
  const id = idIn(r.out);
  expect((await judge(id, chain.url, place.at('back'))).code).toBe(0);
  expect(place.bytes('back')).toEqual(data);
  onceEach(await of(w.address));
  const got = await run(['read', id, ...nodes, '--to', place.at('read')]);
  expect([got.code, got.out.includes('A node did not have all of it')]).toEqual([0, true]);
  const alone = await run(['read', id, '--node', `evm-local=${liar.url}`, '--to', place.at('read-2')]);
  expect([alone.code, alone.err.includes('NOT FOUND')]).toEqual([3, true]);
  liar.stop(); good.stop();
}, 180_000);
