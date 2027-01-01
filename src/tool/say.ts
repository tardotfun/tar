import { createInterface } from 'node:readline';

/** Ends the command with one clear sentence. The code is 1, or 2 for NOT VALID and 3 for NOT FOUND. */
export class Stop extends Error { constructor(message: string, readonly code = 1) { super(message); } }

const live = process.stderr.isTTY === true;
const rows = new Map<string, string>();
let drawn = 0, drawnAt = 0;
const wipe = () => { if (drawn) process.stderr.write(`\x1b[${drawn}A\x1b[0J`); drawn = 0; };
const draw = () => { for (const r of rows.values()) process.stderr.write(r.slice(0, (process.stderr.columns || 80) - 1) + '\n'); drawn = rows.size; };

/** What counts goes to the normal output, one line at a time. */
export function say(text = ''): void { wipe(); console.log(text); if (live) draw(); }
/** What nobody wants in a log, because the normal output often goes into one. */
export function whisper(text: string): void { wipe(); console.error(text); if (live) draw(); }
export const table = (list: [string, string | null | undefined][]): void => { for (const [what, value] of list) if (value != null) say(`${what.padEnd(14)}${plain(value)}`); };
/** Where the work is. One moving line for each network on a terminal, and a line now and then elsewhere. */
export function progress(of: string, text: string | null): void {
  if (text === null) { if (rows.delete(of) && live) { wipe(); draw(); } return; }
  const line = `${of.padEnd(19)}${text}`, same = rows.get(of) === line, now = Date.now();
  rows.set(of, line);
  if (same || now - drawnAt < (live ? 100 : 10_000)) return;
  drawnAt = now;
  if (live) { wipe(); draw(); } else process.stderr.write(line + '\n');
}
/** Names and texts can come from anyone, so nothing in them may steer the terminal. */
export const plain = (text: string): string => text.replace(/[\p{Cc}\p{Cf}]/gu, ' ');

/** The next line that a person types, or null when there is none. */
export async function ask(question: string): Promise<string | null> {
  wipe();
  const line = createInterface({ input: process.stdin, output: process.stderr });
  try { return await new Promise<string | null>((done) => { line.on('close', () => done(null)); line.on('SIGINT', () => done(null)); line.question(question, (text) => done(text.trim())); }); } finally { line.close(); }
}

export const count = (n: number | bigint): string => n.toLocaleString('en-US');
export const many = (n: number, one: string, more = `${one}s`): string => `${count(n)} ${n === 1 ? one : more}`;
export function time(seconds: number): string {
  if (seconds < 90) return many(Math.max(1, Math.round(seconds)), 'second');
  return seconds < 5400 ? many(Math.round(seconds / 60), 'minute') : seconds < 172_800 ? many(Math.round(seconds / 3600), 'hour') : many(Math.round(seconds / 86_400), 'day');
}
/** What to do when the program that runs this is too old for it, or null. */
export const tooOld = (version: string, least = '1.4.4'): string | null => (Bun.semver.order(version, least) < 0 ? `This needs Bun ${least} or newer, and this is Bun ${version}. Run  bun upgrade  first` : null);
