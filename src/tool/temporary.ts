import { rmSync } from 'node:fs';

/** What has to go when the command ends, also when it is stopped. */
const all = new Set<string>();
export const temporary = { add: (path: string): string => { all.add(path); return path; }, clear: (): void => { for (const path of all) rmSync(path, { recursive: true, force: true }); all.clear(); } };
