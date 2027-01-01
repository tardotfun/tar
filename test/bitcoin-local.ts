// A private Bitcoin chain for the tests. Set BITCOIND to the path of the node program.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBitcoin, type BitcoinSettings, type NodeSetting } from '../src/chains/bitcoin/index';

export const program = process.env.BITCOIND;
export const temporary = (name: string): string => mkdtempSync(join(tmpdir(), `bitcoin-${name}-`));
export const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
/** Fails after a while. A test that runs into its own time limit takes the local node with it, and then every later test fails too. */
export const within = <T>(work: Promise<T>, ms = 20_000): Promise<T> => Promise.race([work, wait(ms).then((): never => { throw new Error('It stands still'); })]);

export class LocalChain {
  private child?: ReturnType<typeof Bun.spawn>;
  private folder = temporary('node');
  private proxies: { stop(force?: boolean): unknown }[] = [];
  readonly node: NodeSetting;
  private constructor(private port: number) { this.node = { kind: 'core', url: `http://127.0.0.1:${port}`, user: 'local', password: 'local', wallets: true }; }

  static async start(port = 18443): Promise<LocalChain> {
    const c = new LocalChain(port);
    c.child = Bun.spawn([program!, '-regtest', `-datadir=${c.folder}`, '-server', '-txindex=1', '-acceptnonstdtxn=0', `-rpcport=${port}`, `-port=${port + 1}`, `-bind=127.0.0.1:${port + 1}`, '-rpcuser=local', '-rpcpassword=local', '-listenonion=0', '-fallbackfee=0.00001', '-rpcworkqueue=256'], { stdout: 'ignore', stderr: 'ignore' });
    for (let i = 0; ; i++) { try { await c.call('getblockchaininfo'); break; } catch (e) { if (i > 100) throw e; await wait(100); } }
    await c.call('createwallet', ['miner']);
    await c.mine(110);
    return c;
  }
  async call<T = any>(method: string, params: unknown[] = [], wallet?: string): Promise<T> {
    const r = await fetch(`http://127.0.0.1:${this.port}${wallet ? `/wallet/${wallet}` : ''}`, { method: 'POST', headers: { authorization: `Basic ${btoa('local:local')}` }, body: JSON.stringify({ id: 1, method, params }) });
    const json = (await r.json()) as { result: T; error: { message: string } | null };
    if (json.error) throw new Error(json.error.message);
    return json.result;
  }
  async mine(blocks = 1): Promise<void> { await this.call('generatetoaddress', [blocks, await this.call('getnewaddress', [], 'miner')]); }
  /** A block with exactly these transactions, given by ID or as bytes, and nothing else. */
  async only(...txs: string[]): Promise<void> { await this.call('generateblock', [await this.call('getnewaddress', [], 'miner'), txs]); }
  async give(address: string, satoshi: bigint, mine = true): Promise<void> {
    const text = satoshi.toString().padStart(9, '0');
    await this.call('sendtoaddress', [address, `${text.slice(0, -8)}.${text.slice(-8)}`], 'miner');
    if (mine) await this.mine();
  }
  pool(): Promise<string[]> { return this.call('getrawmempool'); }
  /** Mines a block whenever something waits, until the work is done. */
  async mining<T>(work: Promise<T>, everyMs = 150): Promise<T> {
    let done = false;
    const end = work.finally(() => { done = true; });
    end.catch(() => {});
    while (!done) { if ((await this.pool()).length) await this.mine(); await Promise.race([end.catch(() => {}), wait(everyMs)]); }
    return end;
  }
  /** The same node behind a door that can change or drop what goes through. Give null to hide the answer after the node has acted. */
  through(change: (method: string, params: any[], ask: () => Promise<any>) => Promise<any>): NodeSetting {
    const server = Bun.serve({
      port: 0, hostname: '127.0.0.1', maxRequestBodySize: 1 << 28,
      fetch: async (r) => {
        const body = await r.text(), { method, params } = JSON.parse(body);
        const ask = async () => (await fetch(`http://127.0.0.1:${this.port}${new URL(r.url).pathname}`, { method: 'POST', headers: { authorization: r.headers.get('authorization')! }, body })).json();
        const answer = await change(method, params, ask);
        return answer === null ? new Response('', { status: 500 }) : Response.json(answer);
      },
    });
    this.proxies.push(server);
    return { ...this.node, url: `http://127.0.0.1:${server.port}` } as NodeSetting;
  }
  /** Nodes whose price and lowest price the test decides, in satoshi for each vbyte. `sent` holds every transaction once, in order. While `offline`, none is taken. */
  market(rate: number, many = false): { rate: number; floor: number; offline: boolean; sent: string[]; nodes: NodeSetting[] } {
    const m = { rate, floor: 0, offline: false, sent: [] as string[], nodes: [] as NodeSetting[] };
    const core = { ...this.through(async (method, [raw], ask) => {
      if (method === 'estimatesmartfee') return { result: { feerate: m.rate / 1e5, blocks: 2 }, error: null };
      if (method === 'sendrawtransaction' && m.offline) return null;
      const answer = await ask();
      if (method === 'getmempoolinfo' && m.floor) answer.result.mempoolminfee = m.floor / 1e5;
      if (method === 'sendrawtransaction' && !m.sent.includes(raw)) m.sent.push(raw);
      return answer;
    }), wallets: !many } as NodeSetting;
    const open = () => this.esplora(async (path, r) => (path === '/fee-estimates' ? Response.json({ 1: Math.max(m.rate, m.floor), 2: Math.max(m.rate, m.floor) }) : m.offline && r.method === 'POST' ? new Response('', { status: 500 }) : null));
    m.nodes = many ? [core, open(), open()] : [core];
    return m;
  }
  /**
   * The same chain the way public Esplora servers show it, with their pages of 25, their limit of 500 coins for an address and their odd status codes.
   * `change` can answer first, to lie or to fail. Null lets a request through.
   */
  esplora(change: (path: string, r: Request, real: () => Promise<Response>) => Promise<Response | null> = async () => null): NodeSetting {
    type Row = any;
    const blocks: Row[][] = [];
    const sat = (n: number) => Math.round(n * 1e8);
    const hashes: string[] = [];
    const show = (t: Row, height: number | null): Row => ({
      txid: t.txid, version: t.version, locktime: t.locktime, status: height === null ? { confirmed: false } : { confirmed: true, block_height: height, block_hash: hashes[height] },
      vin: t.vin.map((v: Row) => ({ txid: v.txid ?? '0'.repeat(64), vout: v.vout ?? 0xffffffff, sequence: v.sequence, scriptsig: v.scriptSig?.hex ?? '', witness: v.txinwitness, prevout: v.prevout ? { value: sat(v.prevout.value), scriptpubkey: v.prevout.scriptPubKey.hex, address: v.prevout.scriptPubKey.address } : null })),
      vout: t.vout.map((o: Row) => ({ value: sat(o.value), scriptpubkey: o.scriptPubKey.hex, address: o.scriptPubKey.address })),
    });
    // One after the other. Two at once would leave holes after a reorganisation.
    let growing: Promise<void> = Promise.resolve();
    const grow = () => (growing = growing.catch(() => {}).then(catchUp));
    const catchUp = async () => {
      // Blocks that are not in the chain any more.
      while (blocks.length && hashes[blocks.length - 1] !== await this.call<string>('getblockhash', [blocks.length - 1]).catch(() => '')) blocks.length--;
      for (const tip = await this.call<number>('getblockcount'); blocks.length <= tip;) { const h = blocks.length, b = await this.call('getblock', [await this.call('getblockhash', [h]), 3]); hashes[h] = b.hash; blocks[h] = b.tx.map((t: Row) => show(t, h)); }
    };
    // Bitcoin Core does not say what a waiting transaction spends, and Esplora does.
    const spends = async (t: Row): Promise<Row> => { for (const v of t.vin) v.prevout ??= (await this.call('getrawtransaction', [v.txid, 1])).vout[v.vout]; return t; };
    const waiting = async () => (await Promise.all((await this.pool()).map((t) => this.call('getrawtransaction', [t, 2]).then(spends).catch(() => null)))).filter(Boolean).map((t) => show(t, null));
    const touches = (address: string) => (t: Row) => t.vin.some((v: Row) => v.prevout?.address === address) || t.vout.some((o: Row) => o.address === address);
    const missing = () => new Response('Transaction not found', { status: 404 });
    const answer = async (path: string, r: Request): Promise<Response> => {
      const [, kind, id, what, more, last] = path.split('/') as [string, string, string, string?, string?, string?];
      if (kind === 'tx' && r.method === 'POST') { try { return new Response(await this.call<string>('sendrawtransaction', [await r.text()])); } catch (e) { return new Response(`sendrawtransaction RPC error: {"code":-26,"message":"${(e as Error).message}"}`, { status: 400 }); } }
      await grow();
      if (kind === 'block-height') return new Response(await this.call<string>('getblockhash', [Number(id)]));
      if (path === '/blocks/tip/hash') return new Response(await this.call<string>('getbestblockhash'));
      if (kind === 'block') return Response.json({ height: (await this.call('getblockheader', [id])).height });
      if (kind === 'fee-estimates') return Response.json({ 1: 1.013, 2: 1, 144: 0.1 }, { status: 203 });
      if (kind === 'address') {
        const mine = touches(id), all = blocks.flat().filter(mine).reverse(), soon = (await waiting()).filter(mine);
        if (what === 'utxo') {
          const used = new Set([...all, ...soon].flatMap((t) => t.vin.map((v: Row) => `${v.txid}:${v.vout}`)));
          const coins = [...soon, ...all].flatMap((t) => t.vout.flatMap((o: Row, vout: number) => (o.address === id && !used.has(`${t.txid}:${vout}`) ? [{ txid: t.txid, vout, value: o.value, status: t.status }] : [])));
          return coins.length > 500 ? new Response('Too many unspent transaction outputs (>500). Contact support to raise limits.', { status: 400 }) : Response.json(coins);
        }
        if (more === 'mempool') return Response.json(soon.slice(0, 50));
        const at = last ? all.findIndex((t) => t.txid === last) + 1 : 0;
        return Response.json(all.slice(at, at + 25));
      }
      if (kind === 'tx') {
        // The node still shows what was only in a block that is not in the chain any more.
        const t = await this.call('getrawtransaction', [id, 1]).then((x) => (x.blockhash && !(x.confirmations > 0) ? null : x), () => null);
        if (what === 'status') return Response.json(t?.blockhash ? { confirmed: true, block_height: (await this.call('getblockheader', [t.blockhash])).height, block_hash: t.blockhash } : { confirmed: false });
        if (!t) return missing();
        if (what === 'raw') return new Response(Uint8Array.from(Buffer.from(t.hex, 'hex')));
        if (what === 'outspend' || what === 'outspends') {
          const all = [...blocks.flat(), ...(await waiting())], of = (vout: number) => { const by = all.find((x) => x.vin.some((v: Row) => v.txid === id && v.vout === vout)); return by ? { spent: true, status: by.status } : { spent: false }; };
          return Response.json(what === 'outspend' ? of(Number(more)) : t.vout.map((_: Row, n: number) => of(n)));
        }
      }
      return missing();
    };
    const server = Bun.serve({ port: 0, hostname: '127.0.0.1', maxRequestBodySize: 1 << 28, idleTimeout: 60, fetch: async (r) => { const path = new URL(r.url).pathname.replace(/^\/api/, ''), body = r.method === 'POST' ? await r.text() : undefined, again = () => new Request(r.url, { method: r.method, body }), real = () => answer(path, again()); return (await change(path, again(), real)) ?? real(); } });
    this.proxies.push(server);
    return { kind: 'esplora', url: `http://127.0.0.1:${server.port}/api` };
  }
  /** The kind of link a provider gives: every single transaction, but nothing about addresses. */
  get plain(): NodeSetting { return { ...this.node, wallets: false } as NodeSetting; }
  /** What the main network uses. With MANY set, all tests run that way. */
  many(): NodeSetting[] { return [this.plain, this.esplora(), this.esplora()]; }
  connector(logs: string | undefined, more: Partial<BitcoinSettings> = {}) { return createBitcoin({ network: 'bitcoin-local', nodes: process.env.MANY ? this.many() : [this.node], logs, pollMs: 40, ...more }); }
  async stop(): Promise<void> {
    for (const p of this.proxies) p.stop(true);
    this.child?.kill();
    await this.child?.exited;
    rmSync(this.folder, { recursive: true, force: true });
  }
}
