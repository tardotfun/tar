import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { List } from '../list';
import { hex, place, type BitcoinNetwork, type Coin, type Outpoint } from './tx';

/** An amount set aside for one record. The first outputs of a preparing transaction are these, in order. */
export interface Note { q: string; value: bigint; /** The output's script, when it was read from the chain and may be a payment. */ to?: string; leaf?: string; item?: string; kind?: number; order?: number; /** Bytes of the record. */ size?: number }
export interface Version { tx: string; raw: string; fee: bigint; ins: Coin[]; change: bigint; at: number }
export interface Try { tx: string; commit: string; fee: bigint; extra: Coin[]; back: bigint; at: number }
export interface Slot { group: Group; vout: number; note: Note; tries: Try[]; landed?: { tx: string; block: number; fee: bigint } }
/** One preparing transaction with all its replacements. They use the same inputs, so only one of them can ever land. */
export interface Group { id: string; versions: Version[]; slots: Slot[]; won?: Version; height?: number; settled?: boolean; dead?: boolean }
export interface Move { tx: string; raw: string; to: string; amount: string; /** What is written beside the payment, in hex. */ data?: string; fee: bigint; sent: bigint; ins: Coin[]; at: number; returned?: boolean; landed?: boolean; lost?: boolean; replaces?: string }

export type Line =
  /** Everything up to this block was read from the chain. */
  | { t: 'whole'; at?: number }
  /** Money from somebody else. Its transaction was looked at, so the amount is proven. */
  | ({ t: 'coin' } & Coin)
  | ({ t: 'prepare'; of: string; notes: Note[] } & Version)
  | { t: 'note'; of: string; vout: number; leaf: string; item: string; kind: number; order: number; size?: number }
  | ({ t: 'write'; of: string; vout: number } & Try)
  | { t: 'landed'; of: string; vout: number; tx: string; block: number; fee: bigint }
  | { t: 'settled'; of: string; tx: string; block: number }
  | { t: 'dead'; of: string }
  | ({ t: 'move' } & Move)
  | { t: 'returned' | 'moved' | 'lost'; tx: string };

const write = (l: Line): string => JSON.stringify(l, (_, v) => (typeof v === 'bigint' ? `${v}n` : v));
const parse = (text: string): Line => JSON.parse(text, (_, v) => (typeof v === 'string' && /^\d+n$/.test(v) ? BigInt(v.slice(0, -1)) : v));
export const recordKey = (item: string, kind: number, order: number): string => `${item}:${kind}:${order}`;

/** What one wallet has sent, written down and forced to disk before it goes out. Holds no keys. */
export class Book {
  /** False until everything the wallet did before this log existed was read from the chain. */
  whole = false;
  /** The block up to which that is so. */
  at = 0;
  /** Money from others that was seen here, spent or not. */
  readonly gifts = new Map<string, Coin>();
  readonly groups = new Map<string, Group>();
  readonly moves: Move[] = [];
  private byQ = new Map<string, Slot[]>();
  private byKey = new Map<string, Slot[]>();
  private spentByMoves = new Map<string, Move[]>();
  private byTx = new Map<string, Group>();
  private txs = new Set<string>();
  private list?: List;

  static exists(address: string, folder: string | undefined, network: BitcoinNetwork): boolean { return folder !== undefined && existsSync(join(folder, `${network}-${address}.jsonl`)); }
  /** `seal` is a key that nobody else has. Then lines of somebody else are noticed, and the log is not opened. */
  constructor(readonly address: string, folder: string | undefined, network: BitcoinNetwork, seal?: Uint8Array) {
    if (folder === undefined) return;
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    this.list = new List(join(folder, `${network}-${address}.jsonl`), seal);
    const lines = this.list.lines.map(parse);
    this.list.lines.length = 0;
    // Reading the past was interrupted, and nothing is ever sent before it is done, so it starts over.
    if (lines.length && !lines.some((l) => l.t === 'whole')) this.list.clear();
    else lines.forEach((l) => this.apply(l));
  }
  get kept(): boolean { return this.list !== undefined; }
  close(): void { this.list?.close(); this.list = undefined; }

  add(...lines: Line[]): void {
    this.list?.add(lines.map(write));
    for (const l of lines) this.apply(l);
  }

  private index(slot: Slot): void {
    const put = (map: Map<string, Slot[]>, key: string) => { const list = map.get(key); if (!list) map.set(key, [slot]); else if (!list.includes(slot)) list.push(slot); };
    const { q, item, kind, order } = slot.note;
    put(this.byQ, q);
    if (item !== undefined) put(this.byKey, recordKey(item, kind!, order!));
  }
  private apply(l: Line): void {
    if (l.t === 'whole') { this.whole = true; this.at = Math.max(this.at, l.at ?? 0); return; }
    if (l.t === 'coin') { this.gifts.set(place(l), { tx: l.tx, vout: l.vout, value: l.value }); return; }
    if (l.t === 'move') {
      const { t: _, ...m } = l;
      this.moves.push(m); this.txs.add(m.tx);
      for (const c of m.ins) { const k = place(c), list = this.spentByMoves.get(k); if (list) list.push(m); else this.spentByMoves.set(k, [m]); }
      return;
    }
    if ('tx' in l && !('of' in l)) {
      const m = this.moves.find((x) => x.tx === l.tx)!;
      m[l.t === 'moved' ? 'landed' : l.t] = true;
      if (l.t === 'moved') for (const o of this.moves) if (o !== m && !o.landed && o.ins.some((c) => m.ins.some((d) => place(c) === place(d)))) o.lost = true;
      return;
    }
    let g = this.groups.get(l.of);
    if (l.t === 'prepare') {
      const { t: _, of, notes, ...v } = l;
      if (!g) {
        g = { id: of, versions: [], slots: [] };
        g.slots = notes.map((note, vout) => ({ group: g!, vout, note, tries: [] }));
        this.groups.set(of, g);
        g.slots.forEach((s) => this.index(s));
      }
      g.versions.push(v);
      this.byTx.set(v.tx, g); this.txs.add(v.tx);
      return;
    }
    if (!g) throw new Error('The log of this wallet is damaged');
    if (l.t === 'dead') { g.dead = true; return; }
    if (l.t === 'settled') { g.settled = true; g.height = l.block; g.won = g.versions.find((v) => v.tx === l.tx); return; }
    const s = g.slots[l.vout]!;
    if (l.t === 'note') { Object.assign(s.note, { leaf: l.leaf, item: l.item, kind: l.kind, order: l.order, ...(l.size !== undefined && { size: l.size }) }); this.index(s); }
    else if (l.t === 'write') { const { t: _, of: __, vout: ___, ...a } = l; if (!this.txs.has(a.tx)) s.tries.push(a); this.txs.add(a.tx); }
    else s.landed = { tx: l.tx, block: l.block, fee: l.fee };
  }

  /** The preparing transaction that this output belongs to, in any of its versions. */
  owner(o: Outpoint): Slot | undefined { return this.byTx.get(o.tx)?.slots[o.vout]; }
  groupOf(tx: string): Group | undefined { return this.byTx.get(tx); }
  /** Everything this log has seen of the wallet. */
  knows(tx: string): boolean { return this.txs.has(tx); }
  /** Amounts still set aside for exactly this record: same wallet, same bytes. */
  for(q: string): Slot[] { return (this.byQ.get(q) ?? []).filter((s) => this.usable(s)); }
  sameNumber(key: string): Slot[] { return (this.byKey.get(key) ?? []).filter((s) => this.usable(s)); }
  private usable(s: Slot): boolean { return !s.group.dead && (s.landed !== undefined || !s.group.versions.some((v) => this.movedAway({ tx: v.tx, vout: s.vout }))); }
  movedAway(o: Outpoint): boolean { return (this.spentByMoves.get(place(o)) ?? []).some((m) => !m.lost); }

  /** Coins that should lie on the address by this log alone: its own change, what records gave back, and money from others. Not every one has landed. */
  expected(): Coin[] {
    const out = [...this.gifts.values()], own = (tx: string, vout: number, value: bigint) => { if (value > 0n) out.push({ tx, vout, value }); };
    for (const g of this.groups.values()) {
      if (g.dead) continue;
      for (const v of g.won ? [g.won] : g.versions) own(v.tx, g.slots.length, v.change);
      for (const s of g.slots) for (const t of s.tries) if (!s.landed || t.tx === s.landed.tx) own(t.tx, 0, t.back);
    }
    for (const m of this.moves) if (!m.lost) {
      if (m.to === this.address) own(m.tx, 0, m.sent);
      own(m.tx, m.data === undefined ? 1 : 2, m.ins.reduce((n, c) => n + c.value, 0n) - m.sent - m.fee);
    }
    // A payment that was read from the chain is there twice, as a group and as a payment.
    const taken = this.taken();
    return [...new Map(out.map((c) => [place(c), c])).values()].filter((c) => !taken.has(place(c)));
  }
  /** Every coin that something in this log uses, whether or not it landed yet. */
  taken(): Set<string> {
    const out = new Set<string>();
    for (const g of this.groups.values()) {
      if (g.dead) continue;
      // Once one version has landed for good, coins that only another version used are free again.
      for (const v of g.won ? [g.won] : g.versions) for (const c of v.ins) out.add(place(c));
      for (const s of g.slots) for (const t of s.tries) if (!s.landed || t.tx === s.landed.tx) for (const c of t.extra) out.add(place(c));
    }
    for (const m of this.moves) if (!m.lost) for (const c of m.ins) out.add(place(c));
    return out;
  }
}
/** Each record's part of the preparing fee. The parts add up to exactly that fee, and anyone can work them out from the chain. */
export const share = (fee: bigint, count: number, vout: number): bigint => fee / BigInt(count) + (vout === 0 ? fee % BigInt(count) : 0n);
