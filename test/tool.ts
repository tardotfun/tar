// Runs the command the way a person does, in a process of its own, so that a test can really kill it.
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const MAIN = new URL('../src/tool/main.ts', import.meta.url).pathname, READER = new URL('../src/format/reader/tar-read.mjs', import.meta.url).pathname;
export interface Ran { code: number; out: string; err: string; all: string }
export interface Going { child: ReturnType<typeof Bun.spawn>; done: Promise<Ran>; text(): string; until(what: RegExp | (() => unknown), ms?: number): Promise<void> }

/** The tool marks what it uses in the home folder, and a test has one of its own. */
const HOME = join(tmpdir(), `tool-home-${process.pid}`);
const children = new Set<ReturnType<typeof Bun.spawn>>();
/** A test that failed may leave one behind. */
export const endAll = (): void => { for (const c of children) c.kill('SIGKILL'); rmSync(HOME, { recursive: true, force: true }); };
export function start(args: string[], { stdin = '', open = false, env = {} as Record<string, string>, program = [process.execPath, MAIN], cwd = undefined as string | undefined } = {}): Going {
  mkdirSync(HOME, { recursive: true });
  const child = Bun.spawn([...program, ...args], { stdin: open ? 'pipe' : stdin ? Buffer.from(stdin) : 'ignore', stdout: 'pipe', stderr: 'pipe', cwd, env: { ...process.env, HOME, ...env } });
  children.add(child);
  void child.exited.then(() => children.delete(child));
  const parts = { out: '', err: '' };
  const drain = async (name: 'out' | 'err', from: ReadableStream<Uint8Array>) => { const d = new TextDecoder(); for await (const p of from) parts[name] += d.decode(p, { stream: true }); };
  const ends = Promise.all([drain('out', child.stdout), drain('err', child.stderr), child.exited]);
  const text = () => parts.out + parts.err;
  return {
    child, text, done: ends.then(() => ({ code: child.exitCode ?? -1, ...parts, all: text() })),
    async until(what, ms = 60_000) {
      const end = Date.now() + ms, right = async () => (typeof what === 'function' ? await what() : what.test(text()));
      while (!await right()) { if (Date.now() > end || child.exitCode !== null) throw new Error(`It did not come to ${what}. ${text()}`); await Bun.sleep(5); }
    },
  };
}
export const run = (args: string[], more = {}): Promise<Ran> => start(args, more).done;

export class Place {
  readonly path = realpathSync(mkdtempSync(join(tmpdir(), 'tool-')));
  [Symbol.dispose](): void { rmSync(this.path, { recursive: true, force: true }); }
  at(name: string): string { return join(this.path, name); }
  put(name: string, data: Uint8Array | string, mode = 0o600): string { const path = this.at(name); writeFileSync(path, data); chmodSync(path, mode); return path; }
  bytes(name: string): Uint8Array { return new Uint8Array(readFileSync(this.at(name))); }
}
export const idIn = (text: string): string => /^Saved +(\S+)$/m.exec(text)?.[1] ?? (() => { throw new Error(`No ID in: ${text}`); })();
const node = Bun.which('node');
/** Older versions of Node hand over packed data as it is. */
const judgeIn = node && Bun.spawnSync([node, '-e', 'process.exit(require("zlib").createZstdDecompress ? 0 : 1)']).exitCode === 0 ? node : process.execPath;
/** The judge: the program that stands alone, in Node when there is a new one. */
export const judge = (id: string, node: string, to: string, key?: string): Promise<Ran> => run([id, '--node', node, '--out', to], { program: [judgeIn, READER], env: key ? { TAR_KEY: key } : {} });
/** The answer when it ended with this code, and everything it said when it did not. */
export const ends = (r: Ran, code = 0): Ran => { if (r.code !== code) throw new Error(`It ended with ${r.code}, not ${code}. ${r.all}`); return r; };
