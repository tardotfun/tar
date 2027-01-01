import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { createHash } from 'node:crypto';
import * as f from '../src/format';

setDefaultTimeout(120_000);

const W = 'So11111111111111111111111111111111111111112', item = f.fromHex('000102030405060708090a0b0c0d0e0f'), tx = '2'.repeat(88);
const draft: f.Draft = { size: 10, hash: 'ab'.repeat(32), orig: 10, pack: 'none', type: 'text/plain', name: 'a "name"\n', desc: 'd', tags: ['x'], payer: W, by: 'me', links: [{ rel: 'version-of', id: `solana:${tx}:7` }] };
const sizes = { maxContent: 3881 };

describe('what the payer agrees to', () => {
  test('the text has every decided field, in one order', () => {
    const text = `{"item":"000102030405060708090a0b0c0d0e0f","size":10,"hash":"${'ab'.repeat(32)}","orig":10,"pack":"none","type":"text/plain","name":"a \\"name\\"\\n","desc":"d","tags":["x"],"payer":"${W}","by":"me","links":[{"rel":"version-of","id":"solana:${tx}:7"}]}`;
    expect(f.orderText(item, draft)).toBe(text);
    expect(f.orderHash(item, draft)).toBe(createHash('sha256').update(text).digest('hex'));
    const mixed = Object.fromEntries(Object.entries({ ...draft, links: [{ id: `solana:${tx}:7`, rel: 'version-of' }], later: 1 }).reverse()) as unknown as f.Draft;
    expect(f.orderText(item, mixed)).toBe(text);
  });
  test('it is the same for every network copy, and different for anything a person decides', () => {
    const copy = { ...draft, writers: [W], piece: 3881, paid: `solana:${tx}:9` }, same = f.orderHash(item, draft);
    expect(f.orderHash(item, copy)).toBe(same);
    expect(f.orderHash(item, { ...copy, piece: 125_000, writers: ['0x' + '11'.repeat(20)] })).toBe(same);
    for (const change of [{ name: 'b' }, { desc: undefined }, { tags: [] }, { payer: 'x'.repeat(44) }, { by: 'you' }, { links: [] }, { hash: 'cd'.repeat(32) }, { size: 11, orig: 11 }, { type: 'text/html' }]) expect(f.orderHash(item, { ...draft, ...change } as f.Draft)).not.toBe(same);
    expect(f.orderHash(new Uint8Array(16), draft)).not.toBe(same);
  });
  test('locked data', () => {
    const text = f.orderText(item, { size: 100, hash: 'ab'.repeat(32), pack: 'none', type: 'locked', name: '', payer: W, lock: { n: '0'.repeat(14), v: 1, c: 'A256GCM' } });
    expect(text).toEndWith(`"payer":"${W}","lock":{"c":"A256GCM","v":1,"n":"00000000000000"}}`);
  });
  test('the memo covers its own items and nothing else', () => {
    const [a, b, c] = ['aa', 'bb', 'cc'].map((x) => x.repeat(32)) as [string, string, string], memo = f.payMemo([a, b]);
    expect(memo).toBe(`TAR ${a} ${b}`);
    expect(f.memoCovers(memo, a) && f.memoCovers(memo, b)).toBe(true);
    expect(f.memoCovers(memo, c)).toBe(false);
    for (const bad of [` ${memo}`, `${memo} `, memo.replace(' ', '  '), memo.toLowerCase(), `TAR ${a} hello`, a, f.payMemo(Array(10).fill(a)) + ` ${a}`]) expect(f.memoCovers(bad, a)).toBe(false);
    for (const bad of [[], ['x'], Array(11).fill(a)]) expect(() => f.payMemo(bad)).toThrow();
  });
  test('works in a browser without anything from Node or Bun', async () => {
    const built = await Bun.build({ entrypoints: [new URL('../src/format/order.ts', import.meta.url).pathname], target: 'browser' }), code = await built.outputs[0]!.text();
    expect(code).not.toMatch(/\brequire\(|from\s*["']|node:|Buffer|process\./);
  });
});

describe('before anyone pays', () => {
  test('a normal opening fits everywhere, and the real one is never larger than promised', () => {
    for (const [network, maxContent] of [['solana', 3881], ['bnb', 125_000], ['robinhood', 90_000], ['bitcoin', 389_975]] as const) {
      const most = f.checkDraft(network, draft, { maxContent, writers: 4 });
      const writers = Array.from({ length: 4 }, (_, n) => (network === 'solana' ? `${n + 1}`.repeat(44) : network === 'bitcoin' ? `bc1p${String(n).repeat(58)}` : '0x' + `${n}`.repeat(40)));
      expect(f.openingRecord(item, { ...draft, writers, piece: maxContent, paid: `solana:${tx}:447120000` }).bytes.length - 25).toBeLessThanOrEqual(most);
    }
  });
  test('an opening that fits to the last byte', () => {
    const wide = { ...draft, desc: 'x'.repeat(1000) }, most = f.checkDraft('solana', wide, { maxContent: 3881 });
    expect(f.checkDraft('solana', wide, { maxContent: most })).toBe(most);
    expect(() => f.checkDraft('solana', wide, { maxContent: most - 1 })).toThrow(/1 bytes too long/);
    expect(() => f.orderText(item.subarray(1), draft)).toThrow(/16 bytes/);
  });
  test('texts that grow in JSON are found', () => {
    expect(() => f.checkDraft('solana', { ...draft, desc: 'x'.repeat(1500) }, sizes)).not.toThrow();
    expect(() => f.checkDraft('solana', { ...draft, desc: '"'.repeat(1500), name: '\u0001'.repeat(100) }, sizes)).toThrow(/too long together/);
    expect(() => f.checkDraft('solana', { ...draft, name: 'x'.repeat(201) }, sizes)).toThrow(/name/);
  });
  test('data too large for its closing is found, and 20 GB fits everywhere', () => {
    const of = (size: number) => ({ ...draft, size, orig: size });
    for (const [network, maxContent, fits, not] of [['solana', 3881, 15e12, 17e12], ['bnb', 125_000, 320e9, 322e9], ['robinhood', 90_000, 153e9, 154e9], ['bitcoin', 389_975, 2.61e12, 2.63e12]] as const) {
      f.checkDraft(network, of(20e9), { maxContent });
      f.checkDraft(network, of(fits), { maxContent });
      expect(() => f.checkDraft(network, of(not), { maxContent })).toThrow(/too much data|Too many/);
    }
  });
});
