// A list on disk that grows by whole lines. Each line is on the disk before what it speaks of is sent. No keys are in it.
import { createHmac } from 'node:crypto';
import { closeSync, constants, fsyncSync, ftruncateSync, openSync, readFileSync, writeSync } from 'node:fs';
import { basename, dirname } from 'node:path';

/** The list holds a line that was not written here, or one in its middle is missing. */
export class Changed extends Error {
  constructor(readonly path: string) { super(`${path} was changed after it was written, so nothing in it is believed`); }
}
/** A link in the place of a list leads nowhere. */
const { O_RDONLY, O_RDWR, O_APPEND, O_CREAT, O_NOFOLLOW = 0 } = constants;

const BEFORE = ',"seal":"', AFTER = '"}', LENGTH = BEFORE.length + 64 + AFTER.length;
const next = (key: Uint8Array, last: string, text: string): string => createHmac('sha256', key).update(last).update(text).digest('hex');
const first = (key: Uint8Array, path: string): string => next(key, '', basename(path));

/**
 * What a list holds. With a key each line ends with a seal over itself and the seal of the line before it, and the first one covers the name of the list.
 * So a line that was added, changed, moved or taken out is noticed. Lines that are missing at the end are not, and then the chain is asked as for a lost list.
 */
export function readList(path: string, key?: Uint8Array): { lines: string[]; whole: number; size: number; last: string } {
  let old: Buffer;
  try {
    const from = openSync(path, O_RDONLY | O_NOFOLLOW);
    try { old = readFileSync(from); } finally { closeSync(from); }
  } catch (e) { if ((e as { code?: string }).code !== 'ENOENT') throw e; old = Buffer.alloc(0); }
  // A line without its end was cut off while it was written, so nothing was sent for it yet.
  const whole = old.lastIndexOf(10) + 1, lines = old.subarray(0, whole).toString().split('\n').filter(Boolean);
  let last = key ? first(key, path) : '';
  if (key) lines.forEach((line, n) => {
    const text = `${line.slice(0, -LENGTH)}}`;
    last = next(key, last, text);
    if (line.slice(-LENGTH) !== `${BEFORE}${last}${AFTER}`) throw new Changed(path);
    lines[n] = text;
  });
  return { lines, whole, size: old.length, last };
}

export class List {
  /** What was in it when it was opened. */
  readonly lines: string[];
  private readonly to: number;
  private size: number;
  private last: string;
  /** Something in it was not forced to the disk yet. */
  private loose = false;

  /** Its folder has to be there. Without a key the lines carry no seal. */
  constructor(private readonly path: string, private readonly key?: Uint8Array) {
    const { lines, whole, size, last } = readList(path, key);
    this.lines = lines; this.size = whole; this.last = last;
    this.to = openSync(path, O_RDWR | O_APPEND | O_CREAT | O_NOFOLLOW, 0o600);
    if (whole < size) { ftruncateSync(this.to, whole); fsyncSync(this.to); }
    const folder = openSync(dirname(path), 'r');
    try { fsyncSync(folder); } finally { closeSync(folder); }
  }
  /** Each text is one JSON object without a line break. `now` forces it to the disk. */
  add(texts: string[], now = true): void {
    let last = this.last, out = '';
    for (const text of texts) {
      if (this.key) last = next(this.key, last, text);
      out += this.key ? `${text.slice(0, -1)}${BEFORE}${last}${AFTER}\n` : `${text}\n`;
    }
    const bytes = Buffer.from(out);
    try {
      for (let done = 0; done < bytes.length;) done += writeSync(this.to, bytes, done);
      if (now) fsyncSync(this.to);
      this.loose = !now;
    } catch (e) {
      // Half a line would spoil the next one.
      ftruncateSync(this.to, this.size);
      throw e;
    }
    this.size += bytes.length; this.last = last;
  }
  clear(): void { ftruncateSync(this.to, 0); this.size = 0; this.last = this.key ? first(this.key, this.path) : ''; this.lines.length = 0; }
  close(): void { try { if (this.loose) fsyncSync(this.to); } finally { closeSync(this.to); } }
}
