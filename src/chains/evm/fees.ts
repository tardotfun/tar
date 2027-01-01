import { decodeFunctionResult, encodeFunctionData, parseAbi } from 'viem';
import { big, hash, head, hex, num, Refused, sleep, Unreachable, voices, type Hex, type Node, type Nodes } from './nodes';
import type { EvmSettings } from './settings';
import { reached } from './votes';

const ORACLE = '0x420000000000000000000000000000000000000F';
const NITRO = '0x000000000000000000000000000000000000006C';
const ABI = parseAbi([
  'function getL1FeeUpperBound(uint256 size) view returns (uint256)',
  'function getOperatorFee(uint256 gas) view returns (uint256)',
  'function getGasAccountingParams() view returns (uint256 speed, uint256 pool, uint256 most)',
  'function getGasPricingConstraints() view returns (uint64[3][])',
]);
const SMALL = 100;
/** Any two wallets without code will do. Two, because a transaction to oneself can cost less, and the other writers of an item send to its main wallet. */
const ANYONE = '0x1111111111111111111111111111111111111111', SOMEBODY = '0x2222222222222222222222222222222222222222';

export interface Price {
  /** What the next block asks for each gas, without the tip. */
  base: bigint;
  tip: bigint;
  /** The tip for something that already waited too long. */
  quick: bigint;
  /** The same by the word of only one company. A raise goes there in steps, never at once. */
  high?: bigint;
  blockGas: bigint;
}
export interface Pace { at: number; blockSeconds: number; finalSeconds: number }
export interface Offer { maxFee: bigint; tip: bigint }
export interface Receipt { tx: Hex; block: number; blockHash: Hex; ok: boolean; gasUsed: bigint; price: bigint; dataFee: bigint; operator: boolean }
/** Null when the node does not know the transaction. Throws for a receipt of something else. */
export function receipt(r: any, tx: string): Receipt | null {
  if (r === null) return null;
  const out: Receipt = { tx: hash(r.transactionHash), block: num(r.blockNumber), blockHash: hash(r.blockHash), ok: num(r.status) === 1, gasUsed: big(r.gasUsed), price: big(r.effectiveGasPrice), dataFee: big(r.l1Fee ?? '0x0'), operator: big(r.operatorFeeScalar ?? '0x0') > 0n || big(r.operatorFeeConstant ?? '0x0') > 0n };
  if (out.tx !== tx) throw new Unreachable('A node gave the wrong receipt');
  return out;
}
export const receiptKey = (r: Receipt): string => [r.blockHash, r.block, r.ok, r.gasUsed, r.price, r.dataFee, r.operator].join(':');

/** a line through two measured points, rounded up */
const line = (x: number, x1: number, y1: bigint, x2: number, y2: bigint): bigint => {
  const run = BigInt(x2 - x1), rise = (y2 - y1) * BigInt(x - x1);
  const step = rise >= 0n ? (rise + run - 1n) / run : -(-rise / run);
  return y1 + step < 0n ? 0n : y1 + step;
};
export const plus = (n: bigint, percent: number): bigint => (n * BigInt(100 + percent) + 99n) / 100n;

/** The last agreed price is used this long when too few nodes answer. */
const PRICE_HOLDS = 600_000;
/** Far above anything a network here asks for. */
const GAS_FOR_BYTE = 120n, GAS_FOR_MOVE = 1_000_000n;
/** Below this an answer makes no sense. What a payment costs is asked from the chain, because upgrades change it in both directions. */
export const LEAST_GAS = 1_000n;
/** What a node says when the contract itself does not take it. Anything else a node refuses says nothing about the payment. */
const FAILS = /revert|out of gas|gas required exceeds|invalid opcode|invalid jump|stack (under|over)flow/i;
export class TooDear extends Error {}

/** Everything about price comes from the chain itself. Nothing here knows how much a byte costs. */
export class Fees {
  private price: { value: Price; at: number } | null = null;
  private asking: Promise<Price> | null = null;
  private gas: { small: bigint; large: bigint; at: number } | null = null;
  private data: { small: bigint; large: bigint; at: number } = { small: 0n, large: 0n, at: 0 };
  private toNew: { gas: bigint; at: number } | null = null;
  private known: Pace | null = null;
  private built: { gas: bigint; at: number } | null = null;
  private measuring: Promise<void> | null = null;
  private stale = false;
  private agreedAt = 0;
  constructor(private readonly nodes: Nodes, private readonly s: EvmSettings) {}

  async now(maxAge = Math.min(4_000, Math.max(1_000, this.s.pollMs * 10))): Promise<Price> {
    if (this.price && Date.now() - this.price.at < maxAge) return this.price.value;
    return (this.asking ??= this.read().finally(() => { this.asking = null; }));
  }
  private async at(n: Node): Promise<Price> {
    const [block, gasPrice, tip, paid] = await Promise.all([
      n.call('eth_getBlockByNumber', ['latest', false]), n.call('eth_gasPrice', []).then(big),
      n.call('eth_maxPriorityFeePerGas', []).then(big, (e) => { if (e instanceof Refused) return 0n; throw e; }),
      this.s.kind === 'plain' ? n.call('eth_feeHistory', ['0x5', 'latest', [25, 50]]).catch(() => null) : null,
    ]);
    head(block);
    const base = big(block.baseFeePerGas ?? '0x0'), over = gasPrice - base, rows: unknown[] = Array.isArray(paid?.reward) ? paid.reward.slice(0, 5) : [];
    // What a node suggests can be far too little, so what others really paid counts too.
    const others = (place: number): bigint => (base > 0n ? rows.map((r) => (Array.isArray(r) && r[place] ? big(r[place]) : 0n)).sort((a, b) => (a < b ? -1 : 1))[2] ?? 0n : 0n);
    const best = (...list: bigint[]): bigint => (this.s.kind === 'nitro' ? 0n : list.reduce((a, b) => (a > b ? a : b), 0n));
    // Where the base is zero, as on BNB, the whole price is the tip.
    return { base, tip: best(tip, over, others(0)), quick: best(tip, over, others(0), others(1)), blockGas: big(block.gasLimit) };
  }
  /** Each node works out its own price. What counts is what two companies reach, so that one alone cannot make it dear. */
  private async read(round = 0): Promise<Price> {
    const said = voices(await this.nodes.all((n) => this.at(n))), part = (of: keyof Price): bigint | null => reached(said.map(({ from, value }) => ({ from, value: value[of]! })), this.nodes.need);
    const base = part('base'), tip = part('tip'), quick = part('quick'), blockGas = part('blockGas');
    if (base === null || tip === null || quick === null || blockGas === null) {
      // The word of one company is no price. The last one that was agreed holds for a while.
      if (this.agreedAt > Date.now() - PRICE_HOLDS) { this.price = { value: this.price!.value, at: Date.now() }; return this.price.value; }
      if (round >= 3) throw new Unreachable('Too few nodes answer about the price');
      await sleep(400 * 2 ** round);
      return this.read(round + 1);
    }
    if (blockGas <= 0n) throw new Unreachable('A node gave a block without room');
    const value: Price = { base, tip, quick, high: said.reduce((m, v) => (v.value.quick > m ? v.value.quick : m), 0n), blockGas };
    this.price = { value, at: Date.now() };
    this.agreedAt = Date.now();
    return value;
  }
  /** Fine to pay, or an error. It says nothing about the money of the wallet, because more of it would not help. */
  private sane(p: Price): Price {
    if (p.base + p.tip > this.s.mostFee || p.tip > this.s.mostTip) throw new TooDear('The price on this network is above the limit that is set for it, so nothing is sent now');
    return p;
  }
  private low(a: bigint, b: bigint): bigint { return a < b ? a : b; }
  async offer(): Promise<Offer> {
    const p = this.sane(await this.now());
    return { maxFee: this.low(plus(p.base, this.s.headroomPercent) + p.tip, this.s.mostFee), tip: p.tip };
  }
  /** For sending everything. With both parts the same, the price that is paid is known before, and nothing is left behind. */
  flat(o: Offer): Offer { return this.s.kind === 'nitro' ? o : { maxFee: o.maxFee, tip: o.maxFee }; }
  /** Same number, a higher fee. Nodes refuse less than 10% on either part. Null when that would go over the limit of this network. */
  async raise(old: Offer): Promise<Offer | null> {
    const p = await this.now(0), most = (a: bigint, b: bigint): bigint => (a > b ? a : b), { s } = this;
    // At most twice as much in one step, also when a node names more.
    const step = this.low(p.high ?? 0n, most(old.tip * 2n, s.mostTip / 100n)), quick = most(p.quick, step), base = plus(p.base, s.headroomPercent);
    const all = old.tip === old.maxFee, tip = most(this.low(quick, s.mostTip), plus(old.tip, 10) + 1n), maxFee = most(this.low(base + tip, s.mostFee), plus(old.maxFee, 10) + 1n);
    if (maxFee > s.mostFee || (!all && tip > s.mostTip)) return null;
    return all ? { maxFee, tip: maxFee } : { maxFee, tip };
  }

  /** Measured again now and then, and at once after a node refuses the gas of a transaction: an upgrade may have changed it. */
  async measure(): Promise<void> {
    const old = Date.now() - (this.s.kind === 'nitro' ? 30_000 : 300_000);
    if (!this.stale && this.gas && this.gas.at > old && this.data.at > Date.now() - 30_000) return;
    // Numbers of the last hour are good enough to go on with while new ones are asked for.
    const usable = !this.stale && this.gas !== null && Math.min(this.gas.at, this.data.at) > Date.now() - 3_600_000;
    const running = (this.measuring ??= (async () => {
      if (this.stale || !this.gas || this.gas.at <= old) {
        const again = this.stale;
        this.stale = false;
        try {
          const [small, large] = await Promise.all([this.needed(SMALL), this.needed(this.s.recordBytes)]);
          this.gas = { small, large, at: Date.now() };
        } catch (e) { this.stale ||= again; throw e; }
      }
      if (this.s.kind === 'op-stack') {
        const [a, b] = await Promise.all([this.dataFee(SMALL, this.gas.small), this.dataFee(this.s.recordBytes, this.gas.large)]);
        this.data = { small: a, large: b, at: Date.now() };
      } else this.data.at = Date.now();
    })().finally(() => { this.measuring = null; }));
    if (usable) running.catch(() => {}); else await running;
  }
  outdated(): void { this.stale = true; }

  private async needed(bytes: number): Promise<bigint> {
    // No zero bytes, because they can be cheaper, and nothing that packs well, because some chains charge for the packed size.
    const data = new Uint8Array(bytes);
    let x = 0x2545f491;
    for (let i = 0; i < bytes; i++) { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; data[i] = ((x >>> 0) % 255) + 1; }
    const call = { from: ANYONE, to: SOMEBODY, data: `0x${Buffer.from(data).toString('hex')}` as Hex }, most = 100_000n + BigInt(bytes) * GAS_FOR_BYTE, { nodes } = this;
    let high = await nodes.least(async (n) => big(await n.call('eth_estimateGas', [call])), 'the gas for data');
    if (high > most || high < LEAST_GAS) throw new Unreachable('The gas for data makes no sense');
    // A price that follows another chain changes all the time, and room is added for that anyway.
    if (this.s.kind === 'nitro') return high;
    // Some nodes answer up to 1.5% too much. Trying lower amounts finds the real one, and the last word has a second company.
    const at = async (n: Node, gas: bigint): Promise<boolean> => { try { await n.call('eth_call', [{ ...call, gas: hex(gas) }, 'latest']); return true; } catch (e) { if (e instanceof Refused) return false; throw e; } };
    const works = (gas: bigint): Promise<boolean> => nodes.ask('eth_call', [{ ...call, gas: hex(gas) }, 'latest']).then(() => true, (e) => { if (e instanceof Refused) return false; throw e; });
    const first = high;
    let low = (high * 100n) / 103n;
    // A node that accepts everything here does not check, so its first answer stands.
    if (await works(low)) return high;
    for (let round = 0; round < 2 && high - low > 9n; round++) {
      const step = (high - low) / 9n, tries = Array.from({ length: 8 }, (_, i) => low + step * BigInt(i + 1));
      const fine = await Promise.all(tries.map(works)), found = fine.indexOf(true);
      if (found < 0) low = tries[7]!; else { high = tries[found]!; if (found > 0) low = tries[found - 1]!; }
    }
    if (high === first || nodes.need === 1) return high;
    const sure = new Set(voices(await nodes.all((n) => at(n, high))).filter((v) => v.value).map((v) => v.from));
    return sure.size >= nodes.need ? high : first;
  }
  private view(to: string, functionName: 'getL1FeeUpperBound' | 'getOperatorFee' | 'getGasAccountingParams' | 'getGasPricingConstraints', args: bigint[]): (n: Node) => Promise<any> {
    const data = encodeFunctionData({ abi: ABI, functionName, args } as Parameters<typeof encodeFunctionData>[0]);
    return async (n) => { const answer = await n.call('eth_call', [{ to, data }, 'latest']); try { return decodeFunctionResult({ abi: ABI, functionName, data: answer }); } catch { throw new Unreachable('A node gave an answer that cannot be read'); } };
  }
  private viewed(to: string, functionName: 'getL1FeeUpperBound' | 'getOperatorFee', args: bigint[]): Promise<bigint> { return this.nodes.least<bigint>(this.view(to, functionName, args), 'the price of data'); }
  private async dataFee(bytes: number, gas: bigint): Promise<bigint> {
    const [l1, operator] = await Promise.all([this.viewed(ORACLE, 'getL1FeeUpperBound', [BigInt(bytes)]), this.viewed(ORACLE, 'getOperatorFee', [gas])]);
    return l1 + operator;
  }

  /** What content of this length uses. Call measure() first. */
  gasFor(bytes: number): bigint {
    if (!this.gas) throw new Error('Gas has not been measured');
    return line(bytes, SMALL, this.gas.small, this.s.recordBytes, this.gas.large);
  }
  /** The most it may use. Below the smallest measured size the line can come out a few units too low, so it ends there. What is not used is not paid. */
  limitFor(bytes: number): bigint { return this.gasFor(Math.max(bytes, SMALL)); }
  dataFeeFor(bytes: number): bigint { return line(bytes, SMALL, this.data.small, this.s.recordBytes, this.data.large); }
  /** The same with room for a change before it lands. */
  dataFeeMost(bytes: number): bigint { return plus(this.dataFeeFor(bytes), 50); }
  /** A payment to a wallet that is new on the chain, which some chains charge much more for. */
  async newWalletGas(): Promise<bigint> {
    if (this.toNew && Date.now() - this.toNew.at < 300_000) return this.toNew.gas;
    const to = `0x${Buffer.from(crypto.getRandomValues(new Uint8Array(20))).toString('hex')}`;
    const made = [{ from: ANYONE, to, value: '0x1' }, 'latest', { [ANYONE]: { balance: hex(10n ** 18n) } }];
    const gas = await this.moveGas(made).catch(async (e) => {
      if (!(e instanceof Refused)) throw e;
      // Not every node can be asked about a wallet that holds something only for this question. Then one that can is enough, because this only names a cost that
      // comes back when it is not needed. Never less than an empty payment, which all of them can be asked about.
      const [usual, one] = await Promise.all([this.moveGas([{ from: ANYONE, to: SOMEBODY, value: '0x0' }]), this.nodes.ask('eth_estimateGas', made, big, 1).catch(() => 0n)]);
      return one > usual && one <= GAS_FOR_MOVE ? one : usual;
    });
    return (this.toNew = { gas, at: Date.now() }).gas;
  }
  /** Gas for a payment. What is not used is not paid, so one voice will do when there is no second, within a limit. */
  async moveGas(params: unknown[]): Promise<bigint> {
    const one = async (n: Node): Promise<bigint> => big(await n.call('eth_estimateGas', params)), gas = await this.nodes.least(one, 'the gas for a payment', 2).catch((e) => { if (e instanceof Refused) throw e; return this.nodes.ask('eth_estimateGas', params, big); });
    if (gas > GAS_FOR_MOVE || gas < LEAST_GAS) throw new Unreachable('The gas for a payment makes no sense');
    return gas;
  }
  async transferDataFee(gas: bigint, bytes = 0): Promise<bigint> { return this.s.kind === 'op-stack' ? this.dataFee(130 + bytes, gas) : 0n; }
  /** Whether a payment to a contract would go through now, by the word of enough companies. */
  goes(params: unknown[]): Promise<boolean> {
    return this.nodes.agree(async (n) => {
      try { return big(await n.call('eth_estimateGas', params)) > 0n; } catch (e) { if (e instanceof Refused && (e.code === 3 || FAILS.test(e.message))) return false; throw e; }
    }, String, 'whether a payment to a contract goes through');
  }

  /** What it cost. The receipt is one that enough companies gave alike. */
  async paid(r: Receipt): Promise<bigint> {
    const total = r.gasUsed * r.price + r.dataFee;
    return r.operator ? total + await this.viewed(ORACLE, 'getOperatorFee', [r.gasUsed]) : total;
  }

  /** How fast blocks come and become final, from the chain's own clock. */
  async pace(round = 0): Promise<Pace> {
    if (this.known && Date.now() - this.known.at < 60_000) return this.known;
    const answers = voices(await this.nodes.all(async (n) => {
      const [last, final] = await Promise.all((['latest', 'finalized'] as const).map(async (tag) => head(await n.call('eth_getBlockByNumber', [tag, false])))) as [ReturnType<typeof head>, ReturnType<typeof head>];
      const back = Math.min(last.number, 200), old = back ? head(await n.call('eth_getBlockByNumber', [hex(last.number - back), false])) : last;
      const blockSeconds = back ? Math.min(60, Math.max(0.05, (last.time - old.time) / back)) : 1;
      return { blockSeconds, finalSeconds: Math.min(7_200, Math.max(1, Math.ceil(blockSeconds * 2), last.time - final.time)) };
    }));
    const part = (of: 'blockSeconds' | 'finalSeconds'): number | null => reached(answers.map(({ from, value }) => ({ from, value: value[of] })), this.nodes.need), blockSeconds = part('blockSeconds'), finalSeconds = part('finalSeconds');
    if (blockSeconds === null || finalSeconds === null) {
      if (this.known) return this.known;
      if (round >= 3) throw new Unreachable('Too few nodes answer about the time of blocks');
      await sleep(400 * 2 ** round);
      return this.pace(round + 1);
    }
    return (this.known = { at: Date.now(), blockSeconds, finalSeconds });
  }
  /** Gas a second that TAR allows itself, for everything on this network together. */
  async allowed(): Promise<number> {
    const nitro = await this.speed();
    return Number(nitro ?? (await this.now()).blockGas) / this.s.share / (nitro === null ? (await this.pace()).blockSeconds : 1);
  }
  /** Gas a second this chain is built for, where blocks have no real limit. Read every ten minutes. */
  private async speed(): Promise<bigint | null> {
    if (this.s.kind !== 'nitro') return null;
    if (this.built && Date.now() - this.built.at < 600_000) return this.built.gas;
    const limits = this.view(NITRO, 'getGasPricingConstraints', []), params = this.view(NITRO, 'getGasAccountingParams', []);
    const gas = await this.nodes.least<bigint>(async (n) => {
      const targets = await limits(n).catch((e) => { if (e instanceof Refused) return []; throw e; }) as readonly (readonly bigint[])[];
      return targets.length ? targets.map((t) => t[0]!).reduce((a, b) => (a < b ? a : b)) : (await params(n) as readonly bigint[])[0]!;
    }, 'the speed of the network');
    // Nothing here is slower than this. A smaller number would hold everything up for hours.
    return (this.built = { gas: gas > 1_000_000n ? gas : 1_000_000n, at: Date.now() }).gas;
  }
}
