import { expect, test } from 'bun:test';
import { carrier, entryFor, MAX_EXTRA, MAX_RECORD, openCarrier, readEntry, reveal, revealWeight } from '../src/chains/bitcoin/entry';
import { addressOf, decodeTx, encodeTx, idOf, keysFrom, MAX_WEIGHT, scriptOf, weigh, type Coin, type Tx } from '../src/chains/bitcoin/tx';
import { smallest } from '../src/chains/bitcoin/purse';
import { encodeRecord } from '../src/format/record';

const item = new Uint8Array(16).fill(7), keys = keysFrom('bitcoin-local', new Uint8Array(32).fill(3)), other = keysFrom('bitcoin-local', new Uint8Array(32).fill(4));
const record = (length: number) => encodeRecord(2, item, 5, new Uint8Array(length).map((_, i) => i * 31)).bytes;
const from: Coin = { tx: 'ab'.repeat(32), vout: 1, value: 500_000n };

test('the script holds any length and gives the same bytes back', () => {
  for (const n of [1, 75, 76, 255, 256, 519, 520, 521, 595, 596, 1040, MAX_RECORD]) {
    const data = new Uint8Array(n).map((_, i) => i), open = openCarrier(carrier(keys.key, data))!;
    expect(open.key).toEqual(keys.key);
    expect(Buffer.compare(open.data, data)).toBe(0);
  }
  expect(() => carrier(keys.key, new Uint8Array(0))).toThrow();
  expect(() => carrier(keys.key, new Uint8Array(MAX_RECORD + 1))).toThrow();
});

test('only three ways to write a push count', () => {
  const start = [...carrier(keys.key, new Uint8Array([9]))].slice(0, -3), script = (...push: number[]) => new Uint8Array([...start, ...push, 0x68]);
  const read = (...push: number[]) => { const r = openCarrier(script(...push)); return r && [...r.data]; };
  expect(read(1, 9)).toEqual([9]);
  expect(read(0x4c, 1, 9)).toEqual([9]);
  expect(read(0x4d, 1, 0, 9)).toEqual([9]);
  expect(read(1, 9, 0x4c, 2, 8, 7)).toEqual([9, 8, 7]);
  // The long form with four length bytes, the short codes for small numbers, an empty push, one that is too long, one that is cut off.
  expect(read(0x4e, 1, 0, 0, 0, 9)).toBeNull();
  for (const op of [0x00, 0x4f, 0x51, 0x60, 0x61]) expect(read(1, 9, op)).toBeNull();
  expect(read(0x4c, 0)).toBeNull();
  expect(read(0x4d, 0x09, 0x02, ...Array(521).fill(1))).toBeNull();
  expect(read(0x4c, 5, 9)).toBeNull();
  expect(read()).toBeNull();
});

test('the signer of an entry is the wallet, and any change breaks it', () => {
  const data = record(3000), entry = entryFor(keys, data), tx = reveal(keys, entry, from, [], 400_000n), found = readEntry(tx)!;
  expect(addressOf('bitcoin-local', found.key)).toBe(keys.address);
  expect(Buffer.compare(found.data, data)).toBe(0);

  const change = (f: (t: Tx) => void): Tx => { const t = structuredClone(tx); f(t); return t; };
  expect(readEntry(change((t) => { t.outs[0]!.value -= 1n; }))).toBeNull();
  expect(readEntry(change((t) => { t.ins[0]!.value += 1n; }))).toBeNull();
  expect(readEntry(change((t) => { t.ins[0]!.witness[1]![200]! ^= 1; }))).toBeNull();
  expect(readEntry(change((t) => { t.ins[0]!.script = other.script; }))).toBeNull();
  expect(readEntry(change((t) => { t.ins[0]!.witness[0] = new Uint8Array([...t.ins[0]!.witness[0]!, 0x83]); }))).toBeNull();
  // Someone else puts this wallet's key into a script, and signs with their own.
  const forged = { ...entryFor(keys, data) }, bad = reveal({ ...keys, secret: other.secret }, forged, from, [], 400_000n);
  expect(readEntry(bad)).toBeNull();
  // A script with anything before or after the exact shape could succeed without the signature.
  const loose = carrier(keys.key, data);
  expect(openCarrier(new Uint8Array([...loose, 0x51]))).toBeNull();
  expect(openCarrier(new Uint8Array([0x51, ...loose]))).toBeNull();
});

test('the largest record stays inside what a normal node passes on', () => {
  expect(revealWeight(MAX_RECORD, MAX_EXTRA)).toBeLessThanOrEqual(MAX_WEIGHT);
  for (const n of [1, 100, 519, 520, 521, 777, 5000, MAX_RECORD - 25]) for (const extra of [0, 1, 3]) {
    const data = record(n), tx = reveal(keys, entryFor(keys, data), from, Array.from({ length: extra }, (_, vout) => ({ tx: 'cd'.repeat(32), vout, value: 1000n })), 400n);
    expect(revealWeight(data.length, extra)).toBe(weigh(tx));
    const again = decodeTx(encodeTx(tx));
    expect(idOf(again)).toBe(idOf(tx));
  }
});

test('addresses belong to one network', () => {
  expect(scriptOf('bitcoin-local', keys.address)).toEqual(keys.script);
  expect(scriptOf('bitcoin', keys.address)).toBeNull();
  expect(scriptOf('bitcoin', 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t5')).toBeNull();
  const known: [string, bigint][] = [['bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', 294n], ['1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2', 546n], ['3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy', 540n], ['bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr', 330n]];
  for (const [address, dust] of known) expect(smallest(scriptOf('bitcoin', address)!)).toBe(dust);
});
