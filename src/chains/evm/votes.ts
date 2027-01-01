// Nothing that moves money may hang on the word of one company. Who runs a node counts, not how many addresses it has.

/** Different names of one company. */
const SAME: Record<string, string> = {
  'okx.com': 'xlayer.tech', 'defibit.io': 'bnbchain.org', 'ninicoin.io': 'bnbchain.org', 'binance.org': 'bnbchain.org', 'nariox.org': 'bnbchain.org',
  'blockstream.com': 'blockstream.info', 'mempool.ninja': 'mempool.space', 'memepool.space': 'mempool.space', 'mempoo.space': 'mempool.space', 'liquid.network': 'mempool.space', 'quicknode.com': 'quiknode.pro', 'blockpi.io': 'blockpi.network', 'allnodes.com': 'publicnode.com',
};
/** The company behind an address. An address of only numbers is an own node, and each of those is asked for itself. */
export function company(url: string): string {
  const { hostname, host } = new URL(url), parts = hostname.toLowerCase().split('.');
  if (/^[\d.]+$/.test(hostname) || hostname.includes(':') || parts.length < 2) return host;
  const end = parts.slice(/^(co|com|net|org|ac|gov)$/.test(parts.at(-2)!) && parts.at(-1)!.length === 2 ? -3 : -2).join('.');
  return SAME[end] ?? end;
}
/** How many companies must say the same. With only one in the settings, that one is trusted. */
export const enough = (companies: Iterable<string>): number => Math.min(2, new Set(companies).size);

export interface Voice<T> { from: string; value: T }
/** The highest value that enough companies reach. One that says too much changes nothing, one that says too little only makes it lower. */
export function reached<T extends number | bigint>(voices: Voice<T>[], need: number): T | null {
  const best = new Map<string, T>();
  for (const { from, value } of voices) { const old = best.get(from); if (old === undefined || value > old) best.set(from, value); }
  return [...best.values()].sort((a, b) => (a > b ? -1 : a < b ? 1 : 0))[need - 1] ?? null;
}
export interface Group<T> { value: T; companies: Set<string> }
/** Who says the same, the largest group first. */
export function grouped<T>(voices: Voice<T>[], key: (value: T) => string): Group<T>[] {
  const out = new Map<string, Group<T>>();
  for (const { from, value } of voices) { const k = key(value), g = out.get(k); if (g) g.companies.add(from); else out.set(k, { value, companies: new Set([from]) }); }
  return [...out.values()].sort((a, b) => b.companies.size - a.companies.size);
}

/** Reads an answer up to a limit, so that no server decides how much memory it takes. Null when there is more. */
export async function readUpTo(response: Response, limit: number): Promise<Uint8Array | null> {
  if (Number(response.headers.get('content-length') ?? 0) > limit) { await response.body?.cancel().catch(() => {}); return null; }
  if (!response.body) return new Uint8Array(0);
  const parts: Uint8Array[] = [], reader = response.body.getReader();
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) { await reader.cancel().catch(() => {}); return null; }
    parts.push(value);
  }
  if (parts.length === 1) return parts[0]!;
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

/** A node that was too slow is not waited for during this time, as long as the others are enough. What it says still counts. */
export const LATE_MS = 60_000;
/** The answer, or the error of `over` when it takes too long. */
export function within<T>(answer: Promise<T>, ms: number, over: () => Error): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([answer, new Promise<never>((_, no) => { timer = setTimeout(() => no(over()), ms); })]).finally(() => clearTimeout(timer));
}
