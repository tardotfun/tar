// A list on disk, with and without a seal: what a stop in the middle of a line, another person or an older copy does to it.
import { afterAll, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBitcoin } from '../src/chains/bitcoin';
import { createEvm } from '../src/chains/evm';
import { Changed, List, readList } from '../src/chains/list';
import { hold, holdLists } from '../src/chains/lock';

const folder = mkdtempSync(join(tmpdir(), 'list-')), key = new Uint8Array(32).fill(7), texts = (from: number, count: number): string[] => Array.from({ length: count }, (_, i) => JSON.stringify({ n: from + i, e: 'try', text: 'a "quoted" line\nand a break' }));
afterAll(() => rmSync(folder, { recursive: true, force: true }));
let names = 0;
/** A list that was closed in order, and its lines as they lie on the disk. */
function made(seal?: Uint8Array): { path: string; rows: string[]; all: string[] } {
  const path = join(folder, `${names++}.log`), list = new List(path, seal), all = texts(0, 5);
  list.add(all.slice(0, 2)); list.add(all.slice(2), false); list.close();
  return { path, all, rows: readFileSync(path, 'utf8').split('\n').slice(0, -1) };
}
const put = (path: string, rows: string[]): void => writeFileSync(path, rows.map((r) => `${r}\n`).join(''));

test('without a key the disk holds the lines and nothing else', () => {
  const { path, all } = made();
  expect(readFileSync(path, 'utf8')).toBe(all.map((t) => `${t}\n`).join(''));
  expect(readList(path).lines).toEqual(all);
});

for (const [name, seal] of [['with a seal', key], ['without one', undefined]] as const) test(`it goes on after a stop in the middle of a line, ${name}`, () => {
  const { path, rows, all } = made(seal), whole = readFileSync(path);
  for (const cut of [1, 9, rows[4]!.length]) {
    writeFileSync(path, whole.subarray(0, whole.length - cut));
    // Looking changes nothing. Opening takes the half line away, and the next one is right again.
    expect(readList(path, seal).lines).toEqual(all.slice(0, 4));
    const list = new List(path, seal);
    expect(list.lines).toEqual(all.slice(0, 4));
    list.add(texts(4, 1)); list.close();
    expect(readFileSync(path).equals(whole)).toBe(true);
  }
});

test('lines that are missing at the end, or all of them, are the same as a shorter list', () => {
  const { path, rows, all } = made(key);
  for (const left of [3, 1, 0]) {
    put(path, rows.slice(0, left));
    expect(readList(path, key).lines).toEqual(all.slice(0, left));
  }
  rmSync(path);
  expect(readList(path, key).lines).toEqual([]);
});

test('a sealed list of this program is opened, and one that was changed is not', () => {
  const { path, rows } = made(key), other = made(new Uint8Array(32).fill(8)).rows, elsewhere = made(key).rows, line = JSON.stringify({ n: 5, e: 'try' });
  const changes: [string, string[]][] = [
    ['a line without a seal', [...rows, line]], ['only such lines', [line]], ['a line with a made-up seal', [...rows, `${line.slice(0, -1)},"seal":"${'0'.repeat(64)}"}`]], ['a line with the seal of another one', [...rows, `${line.slice(0, -1)}${rows[4]!.slice(-75)}`]],
    ['another number in a line', rows.map((r, n) => (n === 2 ? r.replace('"n":2', '"n":3') : r))], ['two lines the other way round', [rows[0]!, rows[2]!, rows[1]!, rows[3]!, rows[4]!]], ['one that is there twice', [...rows, rows[4]!]],
    ['one missing at the start', rows.slice(1)], ['one missing in the middle', rows.filter((_, n) => n !== 2)], ['a list with another key', other], ['a list with another name', elsewhere], ['no line at all', ['{}']],
  ];
  for (const [what, now] of changes) {
    put(path, now);
    const before = readFileSync(path);
    for (const open of [() => readList(path, key), () => new List(path, key)]) { let e: unknown = null; try { open(); } catch (x) { e = x; } expect([what, e instanceof Changed]).toEqual([what, true]); }
    expect([what, readFileSync(path).equals(before)]).toEqual([what, true]);
  }
  put(path, rows);
  expect(readList(path, key).lines).toHaveLength(5);
});

test('an empty start: all lines go, and the seal begins anew', () => {
  const { path, all } = made(key), list = new List(path, key);
  list.clear();
  list.add(all.slice(0, 1)); list.close();
  expect(readList(path, key).lines).toEqual(all.slice(0, 1));
});

test('a link in the place of a list is not followed', () => {
  const letter = join(folder, 'letter.txt'), path = join(folder, 'link.log');
  writeFileSync(letter, 'no line end in here');
  symlinkSync(letter, path);
  for (const seal of [key, undefined]) for (const open of [() => readList(path, seal), () => new List(path, seal)]) expect(open).toThrow();
  expect(readFileSync(letter, 'utf8')).toBe('no line end in here');
});

// None of these programs stays behind, also when a test fails.
const holders = new Set<ReturnType<typeof Bun.spawn>>();
afterAll(() => { for (const child of holders) child.kill('SIGKILL'); });
/** A program that holds this until it is killed. */
async function holder(path: string): Promise<{ held: boolean; kill(): Promise<unknown> }> {
  const child = Bun.spawn([process.execPath, '-e', `const { hold } = await import(${JSON.stringify(new URL('../src/chains/lock.ts', import.meta.url).pathname)}); console.log(hold(${JSON.stringify(path)}) ? 'held' : 'refused'); setInterval(() => {}, 1000);`], { stdin: 'ignore', stdout: 'pipe', stderr: 'inherit' });
  holders.add(child);
  const { value } = await child.stdout.getReader().read();
  return { held: new TextDecoder().decode(value).trim() === 'held', kill: () => { child.kill('SIGKILL'); return child.exited; } };
}

test('of many programs that ask for a lock at the same moment one gets it, and a killed one leaves nothing that counts', async () => {
  const path = join(folder, 'deep/running');
  for (let round = 0; round < 4; round++) {
    const all = await Promise.all(Array.from({ length: 8 }, () => holder(path)));
    expect(all.filter((x) => x.held).length).toBe(1);
    expect(() => holdLists(path)).toThrow('Another program uses the lists in this folder');
    await Promise.all(all.map((x) => x.kill()));
    expect(existsSync(path)).toBe(true);
  }
  // The same inside one program, and after it was given back in order.
  const free = hold(path)!;
  expect(hold(path)).toBeNull();
  free();
  expect(existsSync(path)).toBe(false);
  hold(path)!();
}, 30_000);

test('a mark that only holds the number of a program that runs stops neither kind of wallet', async () => {
  const evm = createEvm({ network: 'evm-local', rpc: ['http://127.0.0.1:9'], journal: join(folder, 'old-evm') }), bitcoin = createBitcoin({ network: 'bitcoin-local', nodes: [{ kind: 'core', url: 'http://127.0.0.1:9' }], logs: join(folder, 'old-bitcoin') });
  const one = (await evm.newWallet()).address, two = (await bitcoin.newWallet()).address, item = new Uint8Array(16);
  // Only the other program of this folder would stop them, and that one is asked by the system.
  mkdirSync(join(folder, 'old-evm/31337'), { recursive: true }); mkdirSync(join(folder, 'old-bitcoin'), { recursive: true });
  for (const path of ['old-evm/31337/lock', 'old-bitcoin/bitcoin-local.lock']) writeFileSync(join(folder, path), String(process.ppid));
  expect(evm.costs([one], item)).toEqual({ all: 0n, other: 0n });
  expect(bitcoin.costs([two], item)).toEqual({ all: 0n, other: 0n });
  for (const path of ['old-evm/31337/running', 'old-bitcoin/bitcoin-local.running']) expect(hold(join(folder, path))).toBeNull();
  // A second connector on the same folder is another program in every way that counts.
  expect(() => createEvm({ network: 'evm-local', rpc: ['http://127.0.0.1:9'], journal: join(folder, 'old-evm') }).costs([one], item)).toThrow('Another program uses');
  await evm.close(); await bitcoin.close();
  hold(join(folder, 'old-evm/31337/running'))!(); hold(join(folder, 'old-bitcoin/bitcoin-local.running'))!();
});

test('a caller that keeps others away itself gets no lock in its folder', async () => {
  const path = join(folder, 'alone'), c = createEvm({ network: 'evm-local', rpc: ['http://127.0.0.1:9'], journal: path, alone: true });
  c.costs([(await c.newWallet()).address], new Uint8Array(16));
  expect(existsSync(join(path, '31337'))).toBe(true);
  expect(existsSync(join(path, '31337/running'))).toBe(false);
  await c.close();
});
