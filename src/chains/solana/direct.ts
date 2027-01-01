import { spawn, type ChildProcess } from 'node:child_process';
import type { Signed } from './codec';
import { pause, type Route } from './outbox';
import { first, Rpc } from './rpc';

export interface DirectSettings {
  /** Where the built program is. Its source is in the folder `direct`; the built one is kept outside the source. */
  program?: string;
  /** How many leaders get each transaction, the current one first. Each has four slots in a row and keeps early ones for its turn. */
  leaders?: number;
  /** How many leaders ahead a line is opened. */
  ahead?: number;
}

/** Only addresses on the open internet. A node that lies could otherwise point the sender at machines beside it. */
export function openAddress(address: string): boolean {
  const v4 = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}:\d{1,5}$/.exec(address);
  if (!v4) return /^\[[23][0-9a-f]{3}:[0-9a-f:]+\]:\d{1,5}$/i.test(address);
  const a = Number(v4[1]), b = Number(v4[2]);
  return a > 0 && a < 224 && a !== 10 && a !== 127 && !(a === 100 && b >= 64 && b < 128) && !(a === 169 && b === 254) && !(a === 172 && b >= 16 && b < 32) && !(a === 192 && b === 168) && !(a === 198 && (b === 18 || b === 19));
}

const TURN = 4;

/** Sends to the validators that make the next blocks. Knows whose turn it is; the program beside it holds the lines. */
export class DirectRoute implements Route {
  readonly name = 'direct';
  private child?: ChildProcess;
  private starting?: Promise<void>;
  private closed = false;
  private addresses = new Map<string, string>();
  private leaders: string[] = [];
  private leadersFrom = 0;
  private clock = { slot: 0, at: 0, ms: 200 };
  private plan = '';
  private timers: ReturnType<typeof setInterval>[] = [];
  /** The last counts the program gave. */
  state = { open: 0, ready: 0, waiting: 0, given: 0, streams: 0, failed: 0, noLine: 0, dropped: 0, dials: 0, dialFail: 0 };

  constructor(private nodes: Rpc[], private settings: DirectSettings & { program: string; local: boolean }) {}

  async send(tx: Signed): Promise<boolean> {
    await this.start();
    if (!this.child || !this.state.ready || !this.child.stdin!.writable) return false;
    this.frame('T', tx.wire);
    return true;
  }

  private frame(letter: string, body: Uint8Array) {
    const head = Buffer.alloc(5);
    head.writeUInt32LE(body.length + 1); head.write(letter, 4, 'latin1');
    this.child?.stdin!.write(Buffer.concat([head, body]));
  }

  private start(): Promise<void> {
    return this.starting ??= this.begin().catch(e => { this.stop(); this.starting = undefined; throw e; });
  }

  private async begin() {
    if (this.closed) throw new Error('The direct route is closed');
    await Promise.all([this.loadAddresses(), this.tick()]);
    await this.loadLeaders();
    const child = spawn(this.settings.program, [], { stdio: ['pipe', 'pipe', 'ignore'], env: {} });
    this.child = child;
    child.stdin!.on('error', () => {});
    let rest = '';
    child.stdout!.on('data', d => {
      const lines = (rest + d).split('\n');
      rest = lines.pop()!;
      try { if (lines.length) this.state = JSON.parse(lines.at(-1)!); } catch {}
    });
    const gone = () => { if (this.child !== child) return; this.stop(); this.starting = undefined; };
    child.on('error', gone); child.on('exit', gone);
    this.aim();
    this.timers = [
      setInterval(() => this.aim(), 50),
      setInterval(() => void this.tick().catch(() => {}), 1000),
      setInterval(() => void this.loadAddresses().catch(() => {}), 600_000),
    ];
    // The first lines need a moment. Without one, the caller tries again.
    for (let i = 0; i < 30 && !this.state.ready && this.child; i++) await pause(100);
  }

  private stop() {
    for (const t of this.timers) clearInterval(t);
    this.timers = []; this.plan = '';
    this.state = { ...this.state, ready: 0, open: 0 };
    this.child?.stdin?.end();
    this.child = undefined;
  }

  private async loadAddresses() {
    const nodes: { pubkey: string; tpuQuic: string | null }[] = await first(this.nodes, 'getClusterNodes', []);
    this.addresses = new Map(nodes.flatMap(n => (n.tpuQuic && (this.settings.local || openAddress(n.tpuQuic)) ? [[n.pubkey, n.tpuQuic] as const] : [])));
  }

  private async tick() {
    const before = performance.now();
    const slot: number = await first(this.nodes, 'getSlot', [{ commitment: 'processed' }], 1);
    const at = (before + performance.now()) / 2, last = this.clock;
    if (last.at && at - last.at > 5000 && slot > last.slot) this.clock = { slot, at, ms: Math.min(450, Math.max(150, last.ms * 0.7 + ((at - last.at) / (slot - last.slot)) * 0.3)) };
    // An answer from a node that is behind must not turn the clock back.
    else if (!last.at || slot >= this.now()) this.clock = { ...last, slot, at };
    if (this.leaders.length && this.now() + 200 > this.leadersFrom + this.leaders.length) await this.loadLeaders();
  }

  private now() { return this.clock.slot + (performance.now() - this.clock.at) / this.clock.ms; }

  private async loadLeaders() {
    const from = Math.floor(this.now()) - 10;
    const list: string[] = await first(this.nodes, 'getSlotLeaders', [Math.max(0, from), 1000]);
    this.leaders = list; this.leadersFrom = Math.max(0, from);
  }

  private aim() {
    // What is sent now arrives about one slot later.
    const slot = Math.floor(this.now()) + 1, turn = slot - (slot % TURN);
    const next = (turns: number) => {
      const out: string[] = [];
      for (let i = 0; i < turns; i++) {
        const leader = this.leaders[Math.max(slot, turn + i * TURN) - this.leadersFrom];
        const address = leader && this.addresses.get(leader);
        if (address && !out.includes(address)) out.push(address);
      }
      return out;
    };
    const plan = JSON.stringify({ send: next(this.settings.leaders ?? 3), keep: next(this.settings.ahead ?? 12) });
    // Repeated now and then even when unchanged, so a lost line is opened again.
    if (plan === this.plan && Math.random() > 0.05) return;
    this.plan = plan;
    this.frame('P', Buffer.from(plan));
  }

  async close() {
    this.closed = true;
    const child = this.child;
    this.stop();
    if (!child || child.exitCode !== null) return;
    await Promise.race([new Promise<void>(done => child.once('exit', () => done())), pause(3000)]);
    if (child.exitCode === null) child.kill('SIGKILL');
  }
}
