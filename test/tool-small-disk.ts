// Loaded before the command, this lets it see a disk with SMALL_DISK bytes, less what lies in the folder that it asks about.
import { mock } from 'bun:test';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';

const real = { ...fs };
async function used(folder: string): Promise<number> {
  let all = 0;
  for (const e of await real.readdir(folder, { withFileTypes: true })) all += e.isDirectory() ? await used(join(folder, e.name)) : (await real.stat(join(folder, e.name))).size;
  return all;
}
mock.module('node:fs/promises', () => ({ ...real, statfs: async (folder: string) => ({ ...(await real.statfs(folder)), bsize: 1, bavail: Math.max(0, Number(process.env.SMALL_DISK) - await used(folder)) }) }));
