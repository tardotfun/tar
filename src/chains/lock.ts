import { Database } from 'bun:sqlite';
import { closeSync, mkdirSync, openSync, rmSync, statSync } from 'node:fs';
import { dirname } from 'node:path';

/** Without a place in here a lock that nobody gives back would be cleaned up by the runtime, and let go with that. */
const held = new Set<Database>();

/**
 * A lock that the system holds for as long as this program runs. It is gone when the program ends, however it ends, so none stays behind after a power cut,
 * and two programs that ask at the same moment never both get it. Null when another one has it.
 */
export function hold(path: string): (() => void) | null {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  for (;;) {
    closeSync(openSync(path, 'a', 0o600));
    const before = statSync(path, { throwIfNoEntry: false })?.ino, lock = new Database(path);
    try { lock.run('PRAGMA busy_timeout = 0'); lock.run('BEGIN EXCLUSIVE'); } catch (e) {
      lock.close();
      if (/^SQLITE_BUSY/.test(String((e as { code?: unknown }).code))) return null;
      throw e;
    }
    // Whoever had it before takes it away at the end. Then this one has no name any more, and another program could hold a new one.
    if (before !== undefined && statSync(path, { throwIfNoEntry: false })?.ino === before) {
      held.add(lock);
      return () => { if (held.delete(lock)) try { rmSync(path, { force: true }); } finally { lock.close(); } };
    }
    lock.close();
  }
}
/** For lists of what was signed. Two programs with the same lists would take each other's numbers and coins. */
export function holdLists(path: string): () => void {
  const free = hold(path);
  if (!free) throw new Error('Another program uses the lists in this folder');
  return free;
}
