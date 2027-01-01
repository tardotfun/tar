// A real Solana chain on this computer, for tests. VALIDATOR names the program solana-test-validator, 4.4 or newer. Without it the tests that need it are left out.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface Chain { url: string; genesis: string; rpc<T = any>(method: string, params?: unknown[]): Promise<T>; airdrop(address: string, lamports: bigint): Promise<void>; stop(): Promise<void> }
export async function startChain(port: number, more: string[] = []): Promise<Chain> {
  const dir = mkdtempSync(join(tmpdir(), 'chain-')), url = `http://127.0.0.1:${port}`;
  const child = Bun.spawn([process.env.VALIDATOR!, '--reset', '--quiet', '--ledger', join(dir, 'ledger'), '--rpc-port', String(port), '--faucet-port', String(port + 10), '--gossip-port', String(port + 11), '--dynamic-port-range', `${port + 20}-${port + 60}`, '--limit-ledger-size', '50000000', ...more], { stdout: 'ignore', stderr: 'ignore' });
  const rpc = async <T>(method: string, params: unknown[] = []): Promise<T> => {
    const r = await (await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json() as { result: T; error?: { message: string } };
    if (r.error) throw new Error(`${method}: ${r.error.message}`);
    return r.result;
  };
  const stop = async () => { child.kill('SIGTERM'); await Promise.race([child.exited, Bun.sleep(10_000)]); child.kill('SIGKILL'); rmSync(dir, { recursive: true, force: true }); };
  for (let i = 0; ; i++) {
    if (await rpc<number>('getBlockHeight', [{ commitment: 'finalized' }]).then((h) => h > 0, () => false)) break;
    if (i > 240 || child.exitCode !== null) { await stop(); throw new Error('The local chain did not start'); }
    await Bun.sleep(250);
  }
  return {
    url, rpc, stop, genesis: await rpc<string>('getGenesisHash'),
    async airdrop(address, lamports) { await rpc('requestAirdrop', [address, Number(lamports)]); for (let i = 0; i < 200; i++) { if (BigInt((await rpc<{ value: number }>('getBalance', [address, { commitment: 'finalized' }])).value) >= lamports) return; await Bun.sleep(300); } throw new Error('No coins came'); },
  };
}
