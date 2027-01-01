import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { createDecipheriv, randomBytes } from 'node:crypto';
import * as f from '../src/format';

setDefaultTimeout(120_000);

const random = (n: number) => new Uint8Array(randomBytes(n));
const all = async (parts: AsyncIterable<Uint8Array>) => { const out: Uint8Array[] = []; for await (const p of parts) out.push(p); return f.concat(...out); };
const close = async (data: Uint8Array, more: Partial<f.LockInput> = {}) => { const l = await f.lock({ data: f.bytesSource(data), type: 'video/mp4', ...more }); return { l, stored: await all(l.chunks()) }; };
const open = async (stored: Uint8Array, key: Uint8Array, lock: f.LockParameters) => all((await f.unlock(f.bytesSource(stored), key, lock)).data());
/** Data length that makes the locked text exactly this many bytes. */
const exactly = async (plain: number) => { const { l } = await close(random(1_500_000)); return plain - (l.size - 16 * l.count - 1_500_000); };

describe('the lock', () => {
  test('round trips around the edges of a chunk', async () => {
    const edge = await exactly(f.CHUNK * 2);
    for (const n of [1, 999, edge - 1, edge, edge + 1]) {
      const data = random(n), { l, stored } = await close(data, { desc: 'words' }), u = await f.unlock(f.bytesSource(stored), l.key, l.lock);
      expect(stored.length).toBe(l.size);
      expect(u.info).toEqual({ type: 'video/mp4', pack: 'none', orig: n, hash: f.toHex(f.sha256(data)), desc: 'words' });
      expect(f.sameBytes(await all(u.data()), data)).toBe(true);
    }
  }, 30_000);
  test('no empty chunk at an exact multiple, and every chunk is one block', async () => {
    const data = random(await exactly(f.CHUNK * 2)), { l } = await close(data), sizes: number[] = [];
    for await (const c of l.chunks()) sizes.push(c.length);
    expect(sizes).toEqual([f.BLOCK, f.BLOCK]);
  });
  test('packed data goes in as it is', async () => {
    const before = f.toUtf8('abc'.repeat(1000)), packed = new Uint8Array(Bun.zstdCompressSync(before)), { l, stored } = await close(packed, { packed: { orig: before.length, hash: f.toHex(f.sha256(before)) } }), u = await f.unlock(f.bytesSource(stored), l.key, l.lock);
    expect(u.info).toMatchObject({ pack: 'zstd', orig: 3000 });
    expect(f.sameBytes(new Uint8Array(Bun.zstdDecompressSync(await all(u.data()))), before)).toBe(true);
  });
  test('what cannot be a lock is refused', async () => {
    const data = f.bytesSource(random(100)), key = random(32), { l, stored } = await close(random(100)), un = (bytes: Uint8Array, k = l.key, lock: unknown = l.lock) => f.unlock(f.bytesSource(bytes), k, lock as f.LockParameters);
    await expect(f.lockWith({ data: f.bytesSource(new Uint8Array(0)), type: 'text/plain' }, key, random(7))).rejects.toThrow(/no data/);
    await expect(f.lockWith({ data, type: 'text/plain' }, random(31), random(7))).rejects.toThrow(/length/);
    await expect(f.lockWith({ data, type: 'text/plain' }, key, random(6))).rejects.toThrow(/length/);
    await expect(f.lockWith({ data, type: 'text/plain', desc: 'a\ud800' }, key, random(7))).rejects.toThrow(/description/);
    for (const wrong of [{ ...l.lock, c: 'other' }, { ...l.lock, v: 2 }, { ...l.lock, n: l.lock.n.slice(2) }]) await expect(un(stored, l.key, wrong)).rejects.toThrow(/Unknown lock/);
    await expect(un(stored, random(31))).rejects.toThrow(/32 bytes/);
    for (const size of [0, 1, 16, 1_000_016]) await expect(un(new Uint8Array(size))).rejects.toThrow(/this size/);
    await expect(un(new Uint8Array(17))).rejects.toThrow(/does not open/);
  });
  test('a wrong key fails', async () => {
    const { l, stored } = await close(random(100)), other = l.key.slice();
    other[31]! ^= 1;
    await expect(open(stored, other, l.lock)).rejects.toThrow(/does not open/);
    await expect(open(stored, l.key, { ...l.lock, n: 'f'.repeat(14) })).rejects.toThrow(/does not open/);
  });
  test('a changed byte fails, anywhere', async () => {
    const { l, stored } = await close(random(2_100_000));
    for (const at of [0, 3, 999_983, 999_984, 999_999, 1_000_000, 1_500_000, stored.length - 1]) { const bad = stored.slice(); bad[at]! ^= 1; await expect(open(bad, l.key, l.lock)).rejects.toThrow(/does not open/); }
  });
  test('a moved chunk, a doubled chunk, a dropped last chunk and a cut one all fail', async () => {
    const { l, stored } = await close(random(3_500_000)), c = (n: number) => stored.slice(n * f.BLOCK, (n + 1) * f.BLOCK);
    const wrong = { moved: [c(1), c(0), c(2), c(3)], 'moved inside': [c(0), c(2), c(1), c(3)], doubled: [c(0), c(1), c(1), c(2), c(3)], 'dropped last': [c(0), c(1), c(2)], 'dropped middle': [c(0), c(2), c(3)], cut: [c(0), c(1), c(2), c(3).slice(0, -1)], 'added empty': [c(0), c(1), c(2), c(3), new Uint8Array(16)] };
    for (const parts of Object.values(wrong)) await expect(open(f.concat(...parts), l.key, l.lock)).rejects.toThrow(/does not open|size/);
    expect((await open(stored, l.key, l.lock)).length).toBe(3_500_000);
  });
  test('a chunk of another item fails, even with the same key', async () => {
    const key = random(32), one = await f.lockWith({ data: f.bytesSource(random(1_500_000)), type: 'a/b' }, key, random(7)), two = await f.lockWith({ data: f.bytesSource(random(1_500_000)), type: 'a/b' }, key, random(7)), a = await all(one.chunks()), b = await all(two.chunks());
    await expect(open(f.concat(a.slice(0, f.BLOCK), b.slice(f.BLOCK)), key, one.lock)).rejects.toThrow(/Chunk 1 does not open/);
  });
  test('every lock has a new key and nonce', async () => {
    const data = random(10), a = await close(data), b = await close(data);
    expect(f.sameBytes(a.l.key, b.l.key)).toBe(false);
    expect(a.l.lock.n).not.toBe(b.l.lock.n);
  });
  test('data that changes between the two readings is never locked', async () => {
    const data = random(1_500_000), l = await f.lock({ data: f.bytesSource(data), type: 'a/b' });
    data[1_400_000]! ^= 1;
    await expect(all(l.chunks())).rejects.toThrow(/changed while/);
  });
  test('can begin again at any chunk, and play from any place', async () => {
    const data = random(2_500_000), { l, stored } = await close(data), u = await f.unlock(f.bytesSource(stored), l.key, l.lock);
    expect(f.sameBytes(await all(l.chunks(1)), stored.subarray(f.BLOCK))).toBe(true);
    for (const at of [1, 999_800, 1_000_000, 2_499_999]) expect(f.sameBytes(await all(u.data(at)), data.subarray(at))).toBe(true);
  });
  test('the nonce and the extra text are what the format says', async () => {
    const { l, stored } = await close(random(1_200_000)), nonce = Buffer.concat([Buffer.from(l.lock.n, 'hex'), Buffer.from([0, 0, 0, 1, 1])]), d = createDecipheriv('aes-256-gcm', l.key, nonce);
    d.setAAD(Buffer.from('TAR-LOCK-1'));
    d.setAuthTag(stored.subarray(-16));
    d.update(stored.subarray(f.BLOCK, -16));
    expect(() => d.final()).not.toThrow();
  });
  test('needs nothing but the browser', async () => {
    const built = await Bun.build({ entrypoints: [new URL('../src/format/lock.ts', import.meta.url).pathname], target: 'browser' }), code = await built.outputs[0]!.text();
    expect(code).not.toMatch(/\brequire\(|from\s*["']|node:|Buffer|process\./);
  });
});

test('SHA-256 in steps matches the runtime', async () => {
  for (const n of [0, 1, 55, 56, 63, 64, 65, 119, 120, 1000, 100_003]) {
    const data = random(n), h = new f.Sha256();
    for (let at = 0; at < n;) { const step = 1 + Math.floor(Math.random() * 200); h.update(data.subarray(at, at + step)); at += step; }
    expect(f.toHex(h.digest())).toBe(new Bun.CryptoHasher('sha256').update(data).digest('hex'));
  }
});

describe('hiding the size', () => {
  test('neighbours get the same size, the data comes back, and it costs under 1%', async () => {
    const sizes = new Set<number>();
    for (const n of [1_990_000, 1_990_001, 1_990_500]) {
      const data = random(n), { l, stored } = await close(data, { hideSize: true, desc: 'words' }), u = await f.unlock(f.bytesSource(stored), l.key, l.lock);
      expect(stored.length).toBe(l.size);
      expect(l.size).toBeLessThan(n * 1.01);
      expect(u.size).toBe(n);
      expect(u.info).toMatchObject({ orig: n, desc: 'words' });
      expect(f.sameBytes(await all(u.data()), data)).toBe(true);
      expect(f.sameBytes(await all(u.data(1_500_000)), data.subarray(1_500_000))).toBe(true);
      sizes.add(l.size);
    }
    expect(sizes.size).toBe(1);
  });
  test('every small size lands on a whole KB', async () => {
    for (let n = 1; n < 1100; n += 7) {
      const { l, stored } = await close(random(n), { hideSize: true });
      expect((l.size - 16) % 1024).toBe(0);
      expect((await open(stored, l.key, l.lock)).length).toBe(n);
    }
  });
  test('packed data, and a dropped last chunk', async () => {
    const data = random(3_000_000), l = await f.lockWith({ data: f.bytesSource(data), type: 'a/b', packed: { orig: 9_000_000, hash: 'ab'.repeat(32) }, hideSize: true }, random(32), random(7)), stored = await all(l.chunks()), u = await f.unlock(f.bytesSource(stored), l.key, l.lock);
    expect(f.sameBytes(await all(u.data()), data)).toBe(true);
    await expect(open(stored.subarray(0, 3_000_000), l.key, l.lock)).rejects.toThrow(/does not open/);
  });
  test('off unless asked for, and nothing about it is written then', async () => {
    const { l, stored } = await close(random(10)), u = await f.unlock(f.bytesSource(stored), l.key, l.lock);
    expect('pad' in u.info).toBe(false);
  });
});
