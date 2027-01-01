#!/usr/bin/env node
// tar-read: rebuilds data that was saved with TAR, from a chain alone, and checks it.
// It needs Node 24 or newer and the address of one node. No package and no account. An older Node hands over packed data as it is.
//
//   node tar-read.mjs <item ID> --node <address> --out <where to put it>
//
//   --at-once 4   how many questions the node gets at the same time
//   --info        show what the item is and stop
//   --solana ...  a Solana node, to check who paid for an item that is on another network
//   TAR_KEY=...   the key of locked data, 64 hex letters. Without it the program asks.
//
// The address is the JSON-RPC address of a node. For Bitcoin it can also be the address of an Esplora API.
// An item ID is  network:closing transaction:block number
//
// What is checked, in this order:
//   ID -> closing record -> opening record and index -> hash of every block -> hash of the original.
// The ID is the signature or the hash of the closing transaction, so a node that changes anything is found out.
//
// There are three answers:
//   VALID       the data is right, and every node would say so
//   NOT VALID   a record that is proven breaks a rule, and no other node can change that    (exit code 2)
//   NOT FOUND   this program could not get the data from this node, or gave up. The reason is there.
//               Try another node, or for packed data that does not open another program     (exit code 3)
// Only the node tells this program that a transaction succeeded and that its block is final. Ask a second node if it matters.

import { createDecipheriv, createHash, createPublicKey, verify } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { open, rename, rm, stat, statfs } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import * as zlib from 'node:zlib';

const BLOCK = 1_000_000;
const OPENING = 1, PIECE = 2, INDEX = 3, CLOSING = 4;

// name -> kind of chain, how to know that a node really is on it (first block, or chain ID), and how Bitcoin addresses begin.
const NETWORKS = {
  'solana': ['solana', '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d'],
  'solana-devnet': ['solana', 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG'],
  'solana-testnet': ['solana', '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY'],
  'solana-local': ['solana'],
  'ethereum': ['evm', 1],
  'ethereum-sepolia': ['evm', 11155111],
  'bnb': ['evm', 56],
  'bnb-testnet': ['evm', 97],
  'xlayer': ['evm', 196],
  'xlayer-testnet': ['evm', 1952],
  'robinhood': ['evm', 4663],
  'robinhood-testnet': ['evm', 46630],
  'evm-local': ['evm'],
  'bitcoin': ['bitcoin', '000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f', 'bc'],
  'bitcoin-testnet4': ['bitcoin', '00000000da84f2bafbbc53dee25a72ae507ff4914b867c565be350b0da8bf043', 'tb'],
  'bitcoin-local': ['bitcoin', undefined, 'bcrt'],
};

// ---------------------------------------------------------------- small tools

class NotValid extends Error {}
class NotFound extends Error {}
/** About this computer, not about the item. */
class ShortRead extends Error {}
const fail = (why) => { throw new NotValid(why); };
const gone = (why) => { throw new NotFound(why); };
const stop = (why) => { throw new Error(why); };
const sha256 = (bytes) => createHash('sha256').update(bytes).digest();
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
/** What people wrote is shown without anything that could steer a terminal. */
const plain = (text) => String(text).replace(/[\p{Cc}\p{Cf}]/gu, ' ');

const LETTERS = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function base58(bytes) {
  let n = BigInt('0x' + (Buffer.from(bytes).toString('hex') || '0')), out = '';
  for (; n; n /= 58n) out = LETTERS[Number(n % 58n)] + out;
  for (const b of bytes) { if (b) break; out = '1' + out; }
  return out;
}
/** True when the text is base58 of exactly this many bytes. */
function isBase58(text, length) {
  if (typeof text !== 'string' || text.length > 2 * length || !/^[1-9A-HJ-NP-Za-km-z]+$/.test(text)) return false;
  let n = 0n;
  for (const c of text) n = n * 58n + BigInt(LETTERS.indexOf(c));
  return /^1*/.exec(text)[0].length + (n ? Math.ceil(n.toString(16).length / 2) : 0) === length;
}

/** Errors that will be the same next time: no such method, wrong question, a transaction this program cannot read, history that is gone. */
const FINAL = new Set([-32601, -32602, -32015, -32007, -32009, -32011, -8, -5]);
/** Everything in the address of a node that can hold an access key or show whose node it is. Short parts such as "v2" or "api" stay, because they are words as well. */
const secrets = new Map();
function secretsOf(node) {
  if (!secrets.has(node)) {
    const { href, host, pathname, search, username, password } = new URL(node), plainly = (text) => { try { return decodeURIComponent(text); } catch { return text; } };
    const login = Buffer.from(`${plainly(username)}:${plainly(password)}`).toString('base64'), long = (part) => part.length > 7;
    secrets.set(node, [...[node, href, host + pathname.replace(/\/$/, '') + search, host, pathname + search, ...pathname.split('/'), ...search.split(/[?&=]/), login].filter(long), ...[username, password].filter((part) => part.length > 2)].flatMap((part) => [part, plainly(part)]).sort((a, b) => b.length - a.length));
  }
  return secrets.get(node);
}
/** What a node says can repeat its own address. No message shows it. */
const clean = (text, node) => secretsOf(node).reduce((t, secret) => t.replaceAll(secret, '(hidden)'), plain(text)).slice(0, 300);
/** More than any true answer holds. Without an end a node could fill the memory. */
const LONG = 24_000_000, LONGEST = 64_000_000;
async function readUpTo(answer, most) {
  const parts = [], reader = answer.body?.getReader();
  let size = 0;
  for (let next; reader && !(next = await reader.read()).done;) {
    parts.push(next.value);
    if ((size += next.value.length) > most) throw Object.assign(new NotFound('The node gives an answer that is far too long'), { final: true });
  }
  return Buffer.concat(parts, size);
}
/** The first question to a node is tried this often and given up sooner, because another node may be there. Later ones are worth more patience. */
const FIRST = 6;
/** One request, tried again when the node is busy or the line drops. `read` gives the answer, or throws. */
async function talk(node, path, body, what, read, tries = 9) {
  const address = new URL(node), headers = body ? { 'content-type': 'application/json' } : {};
  if (address.username) headers.authorization = 'Basic ' + Buffer.from(decodeURIComponent(address.username + ':' + address.password)).toString('base64');
  address.username = address.password = '';
  if (path) address.pathname = address.pathname.replace(/\/$/, '') + path;
  for (let attempt = 0; ; attempt++) {
    let why;
    const end = new AbortController(), late = setTimeout(() => end.abort(new NotFound('no answer in time')), tries > FIRST ? 120_000 : 20_000);
    try {
      return await read(await fetch(address, { method: body ? 'POST' : 'GET', headers, body, signal: end.signal }));
    } catch (e) {
      // Whatever is still coming is not wanted any more.
      end.abort();
      why = clean(e.message, node);
      if (e.final) throw Object.assign(new NotFound(why), { final: true });
    } finally { clearTimeout(late); }
    if (attempt === tries - 1) gone(`The node does not answer ${what}: ${why}`);
    await wait(Math.min(30_000, 500 * 2 ** attempt));
  }
}
const ask = (node, method, params, tries) => talk(node, '', JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), method, async (answer) => {
  const text = (await readUpTo(answer, /^(getBlock|eth_getBlockByNumber)$/.test(method) ? LONGEST : LONG)).toString();
  let reply;
  try { reply = JSON.parse(text); } catch { gone(`HTTP ${answer.status}`); }
  if (reply?.error) {
    // Some nodes use one of these numbers to say "too many questions", and that passes.
    const why = clean(reply.error.message, node), final = FINAL.has(reply.error.code) && !/limit|too many|rate/i.test(why);
    throw Object.assign(new NotFound(`${method}: ${why}`), { final });
  }
  return reply && 'result' in reply ? reply.result : gone(`HTTP ${answer.status}`);
}, tries);
/** The same question twice in a row, such as many pieces in one block, is asked only once. */
const kept = new Map();
function askOnce(node, method, params) {
  const key = node + method + JSON.stringify(params);
  if (!kept.has(key)) {
    kept.set(key, ask(node, method, params));
    if (kept.size > 4) kept.delete(kept.keys().next().value);
  }
  return kept.get(key);
}
/** What a node says can have any form. When this program stumbles over it, that is about the node, never about the item. */
const strange = (e) => (e instanceof TypeError || e instanceof SyntaxError || e instanceof RangeError ? new NotFound(`The node gave an answer that this program cannot read${e instanceof SyntaxError ? ', because it is not JSON or holds no number where one belongs' : ''}. Look whether its address is right and belongs to this network`) : e);
const careful = (chain) => Object.fromEntries(Object.entries(chain).map(([name, work]) => [name, name === 'same' ? work : name === 'history' || name === 'blocks'
  ? async function* (...given) { try { yield* work.apply(chain, given); } catch (e) { throw strange(e); } }
  : async (...given) => { try { return await work.apply(chain, given); } catch (e) { throw strange(e); } }]));
/** Runs `work` on every entry, `atOnce` at a time, and keeps the order of the answers. */
async function each(list, atOnce, work) {
  const out = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(atOnce, list.length) }, async () => {
    while (next < list.length) { const i = next++; out[i] = await work(list[i], i); }
  }));
  return out;
}

// ---------------------------------------------------------------- records

/** 25 bytes in front: TAR, version 1, kind 1 to 4, item number (16), order number (4, little-endian). Null for anything else. */
function readRecord(bytes) {
  if (!bytes || bytes.length < 25 || bytes.toString('latin1', 0, 4) !== 'TAR\x01' || bytes[4] < 1 || bytes[4] > 4) return null;
  return { kind: bytes[4], item: bytes.toString('hex', 5, 21), order: bytes.readUInt32LE(21), content: bytes.subarray(25) };
}
const count = (n, least = 0) => Number.isSafeInteger(n) && n >= least;
const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const HALF = /\p{Surrogate}/u;
/** Only the exact text that JSON.stringify writes is allowed, with whole numbers and at most 8 levels. A key given twice, for example, could be read in two ways. */
function readJson(bytes) {
  let text, value;
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); } catch { fail('A record is not UTF-8'); }
  for (let i = 0, depth = 0, inText = false; i < text.length; i++) {
    const c = text[i];
    if (inText) { if (c === '\\') i++; else if (c === '"') inText = false; }
    else if (c === '"') inText = true;
    else if (c === '{' || c === '[') { if (++depth > 8) fail('A record is nested too deep'); }
    else if (c === '}' || c === ']') depth--;
  }
  const check = function (key, v) {
    if (/^[0-9]+$/.test(key) && !Array.isArray(this)) fail('A key in a record looks like a number');
    if (typeof v === 'number' && !count(v)) fail('A number in a record is not whole, or out of range');
    if (HALF.test(key) || (typeof v === 'string' && HALF.test(v))) fail('A record holds half a character');
    return v;
  };
  try { value = JSON.parse(text, check); } catch (e) { if (e instanceof NotValid) throw e; fail('A record is not JSON'); }
  if (!isObject(value) || JSON.stringify(value) !== text) fail('A record is not written in the one allowed form');
  return value;
}
const isHash = (v) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
const isText = (v, most, least = 0) => typeof v === 'string' && Buffer.byteLength(v) >= least && Buffer.byteLength(v) <= most;
const isType = (v) => isText(v, 100) && /^(folder|callout|locked|[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*(;[ -~]*)?)$/.test(v);
const isBlock = (text) => /^(0|[1-9][0-9]{0,15})$/.test(text) && count(Number(text));
const isTx = (kind, tx) => (kind === 'solana' ? isBase58(tx, 64) : typeof tx === 'string' && (kind === 'evm' ? /^0x[0-9a-f]{64}$/ : /^[0-9a-f]{64}$/).test(tx));
function isWallet([kind, , start], address) {
  if (kind === 'solana') return isBase58(address, 32);
  return typeof address === 'string' && (kind === 'evm' ? /^0x[0-9a-fA-F]{40}$/.test(address) : address.startsWith(start + '1p') && /^[02-9ac-hj-np-z]{58}$/.test(address.slice(start.length + 2)));
}
/** [network, transaction, block], or null. A link may name a network that came later, so there only the look of it counts. */
function readId(text, link = false) {
  const [network, tx, block, ...more] = typeof text === 'string' ? text.split(':') : [];
  if (more.length || !isBlock(block ?? '')) return null;
  if (link) return /^[a-z0-9-]{1,30}$/.test(network) && /^[0-9A-Za-z]{1,100}$/.test(tx) ? [network, tx, Number(block)] : null;
  return Object.hasOwn(NETWORKS, network) && isTx(NETWORKS[network][0], tx) ? [network, tx, Number(block)] : null;
}

/** The opening from the content of its record, with every known field checked. Fields nobody knows are ignored. */
function readOpening(content, network) {
  if (content.length > 3500) fail('The opening is too long');
  const o = readJson(content), { writers, size, piece, lock, links } = o, need = (right, field) => right || fail(`The opening has a wrong "${field}"`);
  need(o.net === undefined || o.net === network, 'net');
  need(Array.isArray(writers) && writers.length > 0 && writers.every((w) => isWallet(NETWORKS[network], w)) && new Set(writers.map((w) => (NETWORKS[network][0] === 'evm' ? w.toLowerCase() : w))).size === writers.length, 'writers');
  need(count(size, 1) && Math.ceil(size / BLOCK) < 2 ** 32, 'size');
  need(isHash(o.hash), 'hash');
  need(count(piece, 500) && piece <= 4_000_000 && Math.ceil(size / piece) < 2 ** 32, 'piece');
  need(isType(o.type), 'type');
  need(o.pack === 'none' || o.pack === 'zstd', 'pack');
  if (o.type === 'locked') {
    need(isObject(lock) && lock.c === 'A256GCM' && lock.v === 1 && typeof lock.n === 'string' && /^[0-9a-f]{14}$/.test(lock.n), 'lock');
    need(o.pack === 'none', 'pack');
    for (const field of ['orig', 'desc', 'tags']) need(o[field] === undefined, field);
    need(size % BLOCK === 0 || size % BLOCK > 16, 'size');
  } else {
    need(lock === undefined, 'lock');
    need(count(o.orig, 1) && (o.pack === 'none' ? o.orig === size : o.orig > size), 'orig');
  }
  need(isText(o.name, 200), 'name');
  need(o.desc === undefined || isText(o.desc, 1500), 'desc');
  need(o.tags === undefined || (Array.isArray(o.tags) && o.tags.length <= 8 && o.tags.every((t) => isText(t, 30, 1))), 'tags');
  need(typeof o.payer === 'string' && /^[0-9A-Za-z]{20,100}$/.test(o.payer), 'payer');
  need(o.paid === undefined || NETWORKS[readId(o.paid)?.[0]]?.[0] === 'solana', 'paid');
  need(o.by === undefined || isText(o.by, 60), 'by');
  need(links === undefined || (Array.isArray(links) && links.every((l) => isObject(l) && typeof l.rel === 'string' && /^[a-z-]{1,30}$/.test(l.rel) && readId(l.id, true))), 'links');
  return o;
}
/** The closing from the content of its record. */
function readClosing(content, network) {
  if (content.length > 100_000) fail('The closing is too long');
  const c = readJson(content), { index } = c, [kind] = NETWORKS[network], place = (p) => isObject(p) && isTx(kind, p.tx) && count(p.block);
  if (!count(c.pieces, 1) || !count(c.size, 1) || !isHash(c.hash) || !place(c.opening)) fail('The closing is not complete');
  if (!isObject(index) || !count(index.count, 1) || !isHash(index.hash)) fail('The closing does not say where the index is');
  if (kind === 'solana' ? !count(index.from) || !count(index.to, index.from) : !Array.isArray(index.txs) || index.txs.length !== index.count || !index.txs.every(place)) fail('The closing does not say where the index is');
  return c;
}

/** On Solana one place can hold several records that all pass. A hash decides between them. Same bytes count once. */
class Candidates {
  all = new Map();
  add(n, content) {
    const list = this.all.get(n) ?? [];
    if (list.length <= 64 && !list.some((x) => x.equals(content))) this.all.set(n, [...list, Buffer.from(content)]);
  }
  /** The one choice for the numbers `from` to `to` that `right` accepts. */
  choose(from, to, what, right) {
    const lists = [];
    for (let n = from; n <= to; n++) lists.push(this.all.get(n) ?? gone(`${what}: number ${n} is missing`));
    const choices = lists.reduce((a, l) => Math.min(a * l.length, 65), 1);
    if (choices > 64) gone(`${what}: too many records claim the same place`);
    for (let c = 0; c < choices; c++) {
      let rest = c;
      const parts = lists.map((l) => { const part = l[rest % l.length]; rest = Math.floor(rest / l.length); return part; });
      if (right(parts)) return parts;
    }
    return gone(`${what}: no record here gives the right hash`);
  }
}

// ---------------------------------------------------------------- Solana

/** The three transaction layouts. In version 1 the signatures come last, in the older two they come first. Anything else cannot be read. */
function readSolana(raw) {
  let at = 0;
  const take = (n) => { if (at + n > raw.length) gone('A transaction is cut off'); return raw.subarray(at, (at += n)); };
  const byte = () => take(1)[0];
  const short = () => {
    for (let n = 0, i = 0; i < 3; i++) { const b = byte(); n |= (b & 127) << (7 * i); if (b < 128) return (b || !i) && n < 65536 ? n : gone('A number in a transaction is not written as it should be'); }
    return gone('A number in a transaction is too long');
  };
  const whole = (t) => (at === raw.length && t.payer && t.signature.length === 64 && t.calls.every((c) => c.program) ? t : gone('A transaction cannot be read'));
  if (raw[0] === 129) {
    byte();
    const signers = take(3)[0], mask = take(4).readUInt32LE();
    take(32);
    const instructions = byte(), addresses = byte(), keys = Array.from({ length: addresses }, () => take(32));
    for (let bits = mask; bits; bits &= bits - 1) take(4);
    const heads = Array.from({ length: instructions }, () => take(4));
    const calls = heads.map((h) => { take(h[1]); return { program: keys[h[0]], data: take(h.readUInt16LE(2)) }; });
    return whole({ payer: keys[0], signed: raw.subarray(0, at), signature: take(64 * signers).subarray(0, 64), calls });
  }
  const signature = take(64 * short()).subarray(0, 64), start = at, version = raw[at] & 128 ? byte() : 0;
  if (version && version !== 128) gone('A transaction has a version this program does not know');
  take(3);
  const keys = Array.from({ length: short() }, () => take(32));
  take(32);
  const calls = Array.from({ length: short() }, () => { const program = keys[byte()]; take(short()); return { program, data: take(short()) }; });
  if (version) for (let n = short(); n; n--) { take(32); take(short()); take(short()); }
  return whole({ payer: keys[0], signed: raw.subarray(start), signature, calls });
}

const Q = 2n ** 255n - 19n, ORDER = 2n ** 252n + 27742317777372353535851937790883648493n;
const mul = (a, b) => (a * b) % Q;
const raise = (base, e) => { let out = 1n; for (; e; e >>= 1n) { if (e & 1n) out = mul(out, base); base = mul(base, base); } return out; };
const CURVE = mul(Q - 121665n, raise(121666n, Q - 2n));
/** Points are [X, Y, Z, T] with x = X/Z, y = Y/Z, xy = T/Z. The rule holds for every pair of points. */
function join(p, q) {
  const a = mul(p[1] - p[0] + Q, q[1] - q[0] + Q), b = mul(p[1] + p[0], q[1] + q[0]), c = mul(mul(2n * p[3], q[3]), CURVE), d = mul(2n * p[2], q[2]);
  const e = b - a + Q, f = d - c + Q, g = d + c, h = b + a;
  return [mul(e, f), mul(g, h), mul(f, g), mul(e, h)];
}
const many = (p, n) => { let out = [0n, 1n, 1n, 0n]; for (; n; n >>= 1n) { if (n & 1n) out = join(out, p); p = join(p, p); } return out; };
const nothing = (p) => p[0] === 0n && p[1] === p[2];
const small = (b) => BigInt('0x' + Buffer.from(b).reverse().toString('hex'));
/** The point of 32 bytes, or null when they are not the one right way to write a point, or when 8 times the point is nothing. */
function point(bytes) {
  const all = small(bytes), y = all & (2n ** 255n - 1n), odd = all >> 255n;
  if (y >= Q) return null;
  const u = mul(y, y) - 1n + Q, v = mul(mul(y, y), CURVE) + 1n, square = mul(u, raise(v, Q - 2n));
  let x = raise(square, (Q + 3n) / 8n);
  if (mul(x, x) !== square) x = mul(x, raise(2n, (Q - 1n) / 4n));
  if (mul(x, x) !== square || (!x && odd)) return null;
  if ((x & 1n) !== odd) x = Q - x;
  const p = [x, y, 1n, mul(x, y)];
  return nothing(many(p, 8n)) ? null : p;
}
const BASE = point(Buffer.from('58' + '66'.repeat(31), 'hex'));
/** The eight points of small order. */
const TINY = new Set(['00'.repeat(32), '00'.repeat(31) + '80', '01' + '00'.repeat(31), 'ec' + 'ff'.repeat(30) + '7f', ...['26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc', 'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03'].flatMap((s) => (s[0] === '2' ? [s + '05', s + '85'] : [s + '7a', s + 'fa']))]);
const keys = new Map();
/** The key as a point and in the form of the built-in check. The same few keys sign everything, so they are worked out once. */
function keyOf(bytes) {
  const name = bytes.toString('hex');
  if (!keys.has(name)) {
    const a = point(bytes);
    if (keys.size > 1000) keys.clear();
    keys.set(name, a && { a, quick: createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), bytes]), format: 'der', type: 'spki' }) });
  }
  return keys.get(name);
}
const minus = ([x, y, z, t]) => [(Q - x) % Q, y, z, (Q - t) % Q];
/**
 * Ed25519 with one way to write every number, no points of small order, and the equation times 8.
 * The built-in check is quick and has no 8. What it accepts is right, when both points keep the other rules. What it refuses can still be right, so then it is worked out here.
 */
function signedBy(key, message, signature, quick = true) {
  const known = keyOf(key);
  if (!known) return false;
  if (quick && !TINY.has(signature.toString('hex', 0, 32)) && verify(null, message, known.quick, signature)) return true;
  const { a } = known, r = point(signature.subarray(0, 32)), s = small(signature.subarray(32));
  if (!r || s >= ORDER) return false;
  const h = small(createHash('sha512').update(signature.subarray(0, 32)).update(key).update(message).digest()) % ORDER;
  return nothing(many(join(join(many(BASE, s), minus(r)), minus(many(a, h))), 8n));
}
/** The first signature of a transaction, which is its ID, without reading the rest. */
const solanaId = (raw) => base58(raw[0] === 129 ? raw.subarray(raw.length - 64 * raw[1]).subarray(0, 64) : raw.subarray(1, 65));
/** The record is the first top-level instruction whose data starts with TAR and byte 1. The fee payer is the signer. */
function solanaRecord(raw, slot) {
  const t = readSolana(raw), bytes = t.calls.find(({ data }) => data.toString('latin1', 0, 4) === 'TAR\x01')?.data;
  return { bytes, signer: base58(t.payer), block: slot, tx: base58(t.signature), begins: t.signature.subarray(0, 8), parts: t };
}
/** True when the fee payer signed every byte of it. Nothing counts without this. */
const proven = (r) => signedBy(r.parts.payer, r.parts.signed, r.parts.signature);
const SOLANA = { encoding: 'base64', maxSupportedTransactionVersion: 1, commitment: 'finalized' };
const solanaBlock = (node, slot) => askOnce(node, 'getBlock', [slot, { ...SOLANA, transactionDetails: 'full', rewards: false }]);
/** One transaction, from the node's list of transactions or else from the block. Null when it is not there or failed. */
async function solanaRaw(node, tx, slot) {
  let found = await ask(node, 'getTransaction', [tx, SOLANA]);
  // Some nodes forget old transaction IDs but still have the block.
  if (!found) found = (await solanaBlock(node, slot).catch((e) => (e.final ? null : Promise.reject(e))))?.transactions.find((t) => solanaId(Buffer.from(t.transaction[0], 'base64')) === tx);
  if (!found || found.meta?.err) return null;
  return { raw: Buffer.from(found.transaction[0], 'base64'), slot: count(found.slot ?? slot) ? found.slot ?? slot : gone('The node gave a slot that is no number') };
}
const solana = careful({
  chain: (node) => ask(node, 'getGenesisHash', [], FIRST),
  /** Every question here asks for final blocks only. */
  final: () => Infinity,
  same: (a, b) => a === b,
  /** The transaction ID is the payer's signature over the whole transaction, so checking it proves every byte. */
  async read(node, tx, slot) {
    const found = await solanaRaw(node, tx, slot);
    if (!found) return null;
    const r = solanaRecord(found.raw, found.slot);
    if (r.tx !== tx || !proven(r)) gone('The node gave a transaction that was changed');
    return r;
  },
  /**
   * Records of one wallet between two slots, newest first. `wanted(slot)` tells which slots matter, `before` is a later transaction to begin from.
   * Anyone can put a wallet into a transaction, so what cannot be read here is passed over. Missing pieces are counted at the end.
   * Nothing is proven yet. Whoever uses a record asks `proven` first.
   */
  async *history(node, wallet, from, to, wanted, before, atOnce) {
    for (;;) {
      const page = await ask(node, 'getSignaturesForAddress', [wallet, { limit: 1000, commitment: 'finalized', ...(before && { before }) }]);
      if (!page.length) return;
      const end = page.at(-1);
      // Without this, a node that repeats itself would be asked for ever.
      if (typeof end.signature !== 'string' || !count(end.slot) || end.signature === before) gone('The node gave a list of transactions that this program cannot read');
      before = end.signature;
      const slots = new Map();
      for (const s of page) if (!s.err && s.slot >= from && s.slot <= to && wanted(s.slot)) slots.set(s.slot, [...(slots.get(s.slot) ?? []), s.signature]);
      const one = async (tx, slot) => {
        try { const found = await solanaRaw(node, tx, slot); return found && solanaRecord(found.raw, slot); }
        catch (e) { if (/does not answer/.test(e.message)) throw e; return null; }
      };
      // Many pieces share a slot. Then one question for the whole block is far quicker than one for each transaction.
      const read = async ([slot, ids]) => {
        const block = ids.length < 8 ? null : await solanaBlock(node, slot).catch((e) => (e.final ? null : Promise.reject(e))), found = new Map();
        for (const t of block?.transactions ?? []) {
          const raw = Buffer.from(t.transaction[0], 'base64'), id = solanaId(raw);
          if (ids.includes(id)) try { found.set(id, solanaRecord(raw, slot)); } catch { found.set(id, null); }
        }
        return Promise.all(ids.map((tx) => (found.has(tx) ? found.get(tx) : one(tx, slot))));
      };
      const list = [...slots];
      for (let i = 0; i < list.length; i += atOnce) for (const records of await each(list.slice(i, i + atOnce), atOnce, read)) yield* records.filter((r) => r?.bytes);
      if (end.slot < from) return;
    }
  },
  /** Every record in these blocks. The slow way, for a node that keeps no history for each wallet, and to see everything a slot holds. */
  async *blocks(node, slots, wallets, atOnce) {
    const lost = new Set(), read = async (slot) => {
      const block = await solanaBlock(node, slot).catch((e) => (e.final ? null : Promise.reject(e)));
      if (!block) lost.add(slot);
      return (block?.transactions ?? []).map((t) => { try { return t.meta?.err ? null : solanaRecord(Buffer.from(t.transaction[0], 'base64'), slot); } catch { return null; } });
    };
    for (let i = 0; i < slots.length; i += atOnce) for (const records of await each(slots.slice(i, i + atOnce), atOnce, read)) yield* records.filter((r) => r?.bytes);
    // A block that the node does not give out can still be read one transaction at a time.
    let from = Infinity, to = 0;
    for (const slot of lost) { from = Math.min(from, slot); to = Math.max(to, slot); }
    if (lost.size) for (const wallet of wallets) yield* this.history(node, wallet, from, to, (slot) => lost.has(slot), undefined, atOnce);
  },
});

// ---------------------------------------------------------------- the curve secp256k1, for EVM chains and Bitcoin

const P = 2n ** 256n - 2n ** 32n - 977n, N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const G = [0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n, 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n, 1n];
const mod = (a, m = P) => ((a % m) + m) % m;
const big = (b) => BigInt('0x' + (b.toString('hex') || '0'));
const word = (n) => Buffer.from(n.toString(16).padStart(64, '0'), 'hex');
function inverse(a, m = P) {
  let [r, s, x, y] = [m, mod(a, m), 0n, 1n];
  while (s) { const q = r / s; [r, s, x, y] = [s, r - q * s, y, x - q * y]; }
  return mod(x, m);
}
/** Points are [X, Y, Z] with x = X/Z and y = Y/Z, and [0, 1, 0] is the point at infinity. The rule holds for every pair of points. */
function add([x1, y1, z1], [x2, y2, z2]) {
  const a = x1 * x2, b = y1 * y2, c = 21n * (z1 * z2 % P), d = ((x1 + y1) * (x2 + y2) - a - b) % P, e = ((y1 + z1) * (y2 + z2) - b - z1 * z2) % P, f = 21n * (((x1 + z1) * (x2 + z2) - a - z1 * z2) % P);
  const g = (b + c) % P, h = (b - c) % P, i = (3n * a) % P;
  return [mod(d * h - e * f), mod(h * g + i * f), mod(g * e + i * d)];
}
/** a times p, plus b times q. */
function sum(a, p, b = 0n, q = p) {
  const both = add(p, q);
  let out = [0n, 1n, 0n];
  for (let bit = 1n << 255n; bit; bit >>= 1n) {
    out = add(out, out);
    if (a & b & bit) out = add(out, both); else if (a & bit) out = add(out, p); else if (b & bit) out = add(out, q);
  }
  return out;
}
/** [x, y] of a point. */
const flat = ([x, y, z]) => { if (!z) gone('A key in a transaction is not usable'); const i = inverse(z); return [mod(x * i), mod(y * i)]; };
/** The point with this x whose y is odd or even. */
function lift(x, odd) {
  const square = mod(x * x * x + 7n);
  let y = 1n;
  for (let base = square, e = (P + 1n) / 4n; e; e >>= 1n) { if (e & 1n) y = mod(y * base); base = mod(base * base); }
  if (x >= P || mod(y * y) !== square) gone('A key in a transaction is not a point on the curve');
  return [x, (y & 1n) === BigInt(odd) ? y : P - y, 1n];
}

// ---------------------------------------------------------------- EVM chains

// The 24 rounds of Keccak work on 25 words of 64 bits, kept as two halves of 32 bits, the low one first.
const ROUNDS = new Int32Array(48), FROM = new Uint8Array(25), TURN = new Uint8Array(25);
for (let round = 0, bits = 1; round < 24; round++) for (let j = 0; j < 7; j++) {
  if (bits & 1) ROUNDS[2 * round + (j === 6 ? 1 : 0)] ^= 1 << ((2 ** j - 1) % 32);
  bits = bits & 128 ? (bits << 1) ^ 0x171 : bits << 1;
}
for (let t = 0, x = 1, y = 0; t < 24; t++) { const from = x + 5 * y; [x, y] = [y, (2 * x + 3 * y) % 5]; FROM[x + 5 * y] = from; TURN[x + 5 * y] = (((t + 1) * (t + 2)) / 2) % 64; }
/** Keccak-256, the hash of these chains. Not the same as SHA3-256. */
function keccak(data) {
  const rate = 136, a = new Int32Array(50), b = new Int32Array(50), c = new Int32Array(10), tail = Buffer.alloc(rate), whole = data.length - (data.length % rate);
  tail.set(data.subarray(whole));
  tail[data.length - whole] ^= 1;
  tail[rate - 1] ^= 128;
  for (let at = 0; at <= whole; at += rate) {
    const part = at < whole ? data : tail, start = at < whole ? at : 0;
    for (let i = 0; i < rate / 4; i++) a[i] ^= part.readInt32LE(start + 4 * i);
    for (let round = 0; round < 24; round++) {
      for (let i = 0; i < 10; i++) c[i] = a[i] ^ a[i + 10] ^ a[i + 20] ^ a[i + 30] ^ a[i + 40];
      for (let x = 0; x < 10; x += 2) {
        const l = (x + 8) % 10, r = (x + 2) % 10, low = c[l] ^ ((c[r] << 1) | (c[r + 1] >>> 31)), high = c[l + 1] ^ ((c[r + 1] << 1) | (c[r] >>> 31));
        for (let i = x; i < 50; i += 10) { a[i] ^= low; a[i + 1] ^= high; }
      }
      for (let i = 0; i < 25; i++) {
        const swap = TURN[i] >> 5, n = TURN[i] & 31, low = a[2 * FROM[i] + swap], high = a[2 * FROM[i] + 1 - swap];
        b[2 * i] = n ? (low << n) | (high >>> (32 - n)) : low;
        b[2 * i + 1] = n ? (high << n) | (low >>> (32 - n)) : high;
      }
      for (let y = 0; y < 50; y += 10) for (let x = 0; x < 10; x++) a[y + x] = b[y + x] ^ (~b[y + ((x + 2) % 10)] & b[y + ((x + 4) % 10)]);
      a[0] ^= ROUNDS[2 * round];
      a[1] ^= ROUNDS[2 * round + 1];
    }
  }
  const out = Buffer.alloc(32);
  for (let i = 0; i < 8; i++) out.writeInt32LE(a[i], 4 * i);
  return out;
}
/** RLP, the way these chains write a transaction before hashing it. */
function rlp(x) {
  const body = Array.isArray(x) ? Buffer.concat(x.map(rlp)) : x, base = Array.isArray(x) ? 0xc0 : 0x80;
  if (base === 0x80 && body.length === 1 && body[0] < 0x80) return body;
  if (body.length < 56) return Buffer.concat([Buffer.from([base + body.length]), body]);
  const size = number('0x' + body.length.toString(16));
  return Buffer.concat([Buffer.from([base + 55 + size.length]), size, body]);
}
const bytes = (hex) => Buffer.from((hex ?? '0x').slice(2), 'hex');
const number = (hex) => { const h = BigInt(hex).toString(16); return h === '0' ? Buffer.alloc(0) : Buffer.from(h.length % 2 ? '0' + h : h, 'hex'); };
/** The transaction as it is hashed for its ID, and as it is hashed for its signature. Only the two kinds TAR uses. */
function evmForms(t) {
  const end = [number(t.gas), bytes(t.to), number(t.value), bytes(t.input)], sign = [number(t.r), number(t.s)], v = BigInt(t.v ?? t.yParity);
  if (BigInt(t.type ?? 0) === 0n) {
    const body = [number(t.nonce), number(t.gasPrice), ...end], chain = v >= 35n ? [number((v - 35n) / 2n), number(0), number(0)] : [];
    if (v < 27n || (v > 28n && v < 35n)) gone('The node gave a transaction that was changed');
    return { chain: v >= 35n ? (v - 35n) / 2n : null, id: rlp([...body, number(v), ...sign]), signed: rlp([...body, ...chain]), odd: v >= 35n ? (v - 35n) % 2n : v - 27n };
  }
  const list = (t.accessList ?? []).map((a) => [bytes(a.address), a.storageKeys.map(bytes)]), odd = BigInt(t.yParity ?? t.v);
  const body = [number(t.chainId), number(t.nonce), number(t.maxPriorityFeePerGas), number(t.maxFeePerGas), ...end, list], typed = (x) => Buffer.concat([Buffer.from([2]), rlp(x)]);
  return { chain: BigInt(t.chainId), id: typed([...body, number(odd), ...sign]), signed: typed(body), odd };
}
const evmHash = (t) => keccak(evmForms(t).id);
/** Who signed, worked out from the signature itself. */
function evmSender(t) {
  const { signed, odd } = evmForms(t), r = BigInt(t.r), s = BigInt(t.s);
  if (r < 1n || r >= N || s < 1n || s > N / 2n || odd > 1n) gone('The node gave a transaction that was changed');
  const back = inverse(r, N), key = flat(sum(mod(-big(keccak(signed)) * back, N), G, mod(s * back, N), lift(r, odd)));
  return '0x' + keccak(Buffer.concat(key.map(word))).toString('hex', 12);
}
const evm = careful({
  chain: async (node) => Number(await ask(node, 'eth_chainId', [], FIRST)),
  final: async (node) => Number((await ask(node, 'eth_getBlockByNumber', ['finalized', false]))?.number),
  same: (a, b) => a.toLowerCase() === b.toLowerCase(),
  /** The record is the whole data field. The hash and the sender are worked out again, so nothing is taken from the node on trust. */
  async read(node, tx, block, [, identity]) {
    let t = await ask(node, 'eth_getTransactionByHash', [tx]);
    // Some nodes forget old transaction IDs but still have the block.
    if (!t) t = (await askOnce(node, 'eth_getBlockByNumber', ['0x' + block.toString(16), true]))?.transactions.find((x) => x.hash === tx);
    if (!t?.blockNumber) return null;
    // Another type cannot be proven here and never holds a record.
    if (Number(t.type ?? 0) !== 0 && Number(t.type) !== 2) return { block: Number(t.blockNumber), tx };
    const { chain, id } = evmForms(t);
    if ('0x' + keccak(id).toString('hex') !== tx) gone('The node gave a transaction that was changed');
    if (identity !== undefined && chain !== null && chain !== BigInt(identity)) gone('The transaction belongs to another network');
    return { bytes: bytes(t.input), signer: evmSender(t), block: Number(t.blockNumber), tx };
  },
});

// ---------------------------------------------------------------- Bitcoin

const tagged = (tag, ...parts) => { const t = sha256(Buffer.from(tag)); return sha256(Buffer.concat([t, t, ...parts])); };
const size = (n) => { const b = Buffer.alloc(n < 0xfd ? 1 : n < 0x10000 ? 3 : 5, n < 0xfd ? n : n < 0x10000 ? 0xfd : 0xfe); if (b.length === 3) b.writeUInt16LE(n, 1); if (b.length === 5) b.writeUInt32LE(n, 1); return b; };
function readBitcoin(raw) {
  let at = 0;
  const take = (n) => { if (at + n > raw.length) gone('A transaction is cut off'); return raw.subarray(at, (at += n)); };
  const long = () => { const n = take(1)[0], least = n === 0xfd ? 0xfd : 0x10000, more = n < 0xfd ? n : n === 0xfd ? take(2).readUInt16LE() : n === 0xfe ? take(4).readUInt32LE() : gone('A number in a transaction is too large'); return n < 0xfd || more >= least ? more : gone('A number in a transaction is not written as it should be'); };
  const list = (read) => Array.from({ length: long() }, read);
  const version = take(4), segwit = raw[4] === 0;
  if (segwit && take(2)[1] !== 1) gone('A transaction is damaged');
  const start = at;
  const ins = list(() => ({ from: take(36), script: take(long()), sequence: take(4) }));
  const outs = list(() => { const begin = at; take(8); const script = take(long()); return { all: raw.subarray(begin, at), value: raw.subarray(begin, begin + 8), script }; });
  const middle = raw.subarray(start, at), witness = segwit ? ins.map(() => list(() => take(long()))) : [], time = take(4);
  if (at !== raw.length) gone('A transaction has something after its end');
  return { version, time, ins, outs, witness, id: Buffer.from(sha256(sha256(Buffer.concat([version, middle, time])))).reverse().toString('hex') };
}
/** The record and the key that signed it, or null unless the script has exactly this one shape. */
function readEntry(script) {
  const middle = Buffer.from('ac0063' + '036f7264' + '0101' + '18' + Buffer.from('application/octet-stream').toString('hex') + '00', 'hex'), parts = [];
  if (script[0] !== 0x20 || !script.subarray(33, 33 + middle.length).equals(middle)) return null;
  let at = 33 + middle.length;
  while (at < script.length - 1) {
    const op = script[at++], n = op < 0x4c ? op : op === 0x4c ? script[at++] : op === 0x4d ? script[at++] + 256 * script[at++] : 0;
    if (!(n >= 1 && n <= 520) || at + n > script.length - 1) return null;
    parts.push(script.subarray(at, (at += n)));
  }
  return parts.length && script[at] === 0x68 ? { key: script.subarray(1, 33), bytes: Buffer.concat(parts) } : null;
}
/** The output key of a Taproot address: the inner key plus what it commits to. */
function taproot(inner, ...leaf) {
  const [x, y] = flat(add(lift(big(inner), 0), sum(big(tagged('TapTweak', inner, ...leaf)), G)));
  return { x: word(x), odd: Number(y & 1n) };
}
const addresses = new Map();
/** The plain Taproot address of a key, written in bech32m. */
function address(key, start) {
  const name = start + key.toString('hex');
  if (addresses.has(name)) return addresses.get(name);
  const symbols = [1];
  let bits = 0, held = 0;
  for (const b of taproot(key).x) { held = (held << 8) | b; bits += 8; while (bits >= 5) symbols.push((held >> (bits -= 5)) & 31); held &= 31; }
  symbols.push((held << (5 - bits)) & 31);
  let check = 1;
  for (const v of [...[...start].map((c) => c.charCodeAt(0) >> 5), 0, ...[...start].map((c) => c.charCodeAt(0) & 31), ...symbols, 0, 0, 0, 0, 0, 0]) {
    const top = check >>> 25;
    check = ((check & 0x1ffffff) << 5) ^ v;
    [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3].forEach((g, i) => { if ((top >> i) & 1) check ^= g; });
  }
  check ^= 0x2bc830a3;
  const text = start + '1' + [...symbols, ...[25, 20, 15, 10, 5, 0].map((n) => (check >>> n) & 31)].map((n) => 'qpzry9x8gf2tvdw0s3jn54khce6mua7l'[n]).join('');
  addresses.set(name, text);
  return text;
}
/** Bitcoin's own check of the first input: the script belongs to the output that is spent, and the key in it signed this transaction. */
function checkEntry(t, spent) {
  const [signature, script, control] = t.witness[0], leaf = tagged('TapLeaf', Buffer.from([0xc0]), size(script.length), script), { x, odd } = taproot(control.subarray(1), leaf);
  if ((control[0] & 1) !== odd || !spent[0].script.equals(Buffer.concat([Buffer.from([0x51, 0x20]), x]))) return false;
  const all = (parts) => sha256(Buffer.concat(parts)), end = Buffer.from([2, 0, 0, 0, 0]);
  const digest = tagged('TapSighash', Buffer.from([0, 0]), t.version, t.time, all(t.ins.map((i) => i.from)), all(spent.map((o) => o.value)), all(spent.flatMap((o) => [size(o.script.length), o.script])),
    all(t.ins.map((i) => i.sequence)), all(t.outs.map((o) => o.all)), end, leaf, Buffer.from([0, 255, 255, 255, 255]));
  const key = script.subarray(1, 33), r = big(signature.subarray(0, 32)), s = big(signature.subarray(32)), e = mod(big(tagged('BIP0340/challenge', signature.subarray(0, 32), key, digest)), N);
  if (r >= P || s >= N) return false;
  const [x2, y] = flat(sum(s, G, N - e, lift(big(key), 0)));
  return x2 === r && !(y & 1n);
}
const web = (node, path) => talk(node, path, undefined, path, async (answer) => (answer.ok ? readUpTo(answer, LONG) : answer.status === 404 ? null : gone(`HTTP ${answer.status}`)));
const esplora = new Map();
/**
 * An Esplora API answers simple addresses, a Bitcoin node answers JSON-RPC. The first question to each address finds out which one it is.
 * A server that is busy or down for a moment can be of either kind, so it is asked in both languages, and again. Nothing is kept before one of them gets an answer.
 */
async function isEsplora(node) {
  if (esplora.has(node)) return esplora.get(node);
  const json = async (answer) => { const text = (await readUpTo(answer, LONG)).toString(); try { const reply = JSON.parse(text); return isObject(reply) && ('result' in reply || isObject(reply.error)); } catch { return false; } };
  const kind = await talk(node, '/block-height/0', undefined, 'what kind of server it is', async (answer) => {
    if (answer.ok && /^[0-9a-f]{64}\s*$/.test((await readUpTo(answer, LONG)).toString())) return true;
    return (await talk(node, '', JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getblockcount', params: [] }), 'getblockcount', json, 1).catch(() => false)) ? false : gone(`HTTP ${answer.status}`);
  }, FIRST);
  esplora.set(node, kind);
  return kind;
}
const missing = (e) => (e.final ? null : Promise.reject(e));
const bitcoin = careful({
  chain: async (node) => ((await isEsplora(node)) ? (await web(node, '/block-height/0')).toString() : ask(node, 'getblockhash', [0])),
  /** Six blocks: the one that holds it and five more. */
  final: async (node) => Number((await isEsplora(node)) ? (await web(node, '/blocks/tip/height'))?.toString() || NaN : await ask(node, 'getblockcount', [])) - 5,
  same: (a, b) => a === b,
  /** The bytes of a transaction. With a block number it must be in that block. */
  async raw(node, tx, block) {
    if (!(await isEsplora(node))) {
      const hash = block === undefined ? [] : [await askOnce(node, 'getblockhash', [block]).catch(missing)];
      const hex = hash[0] === null ? null : await ask(node, 'getrawtransaction', [tx, false, ...hash]).catch(missing);
      return hex === null ? null : Buffer.from(hex, 'hex');
    }
    if (block !== undefined && JSON.parse((await web(node, `/tx/${tx}/status`)) ?? '{}').block_height !== block) return null;
    return web(node, `/tx/${tx}/raw`);
  },
  /** One Ordinals entry in the first input. The ID, the script and the signature are checked, so nothing is taken from the node on trust. */
  async read(node, tx, block, [, , start]) {
    const raw = await this.raw(node, tx, block);
    if (!raw) return null;
    const t = readBitcoin(raw), [signature, script, control, more] = t.witness[0] ?? [];
    // The ID does not cover this part, so without the right shape there is nothing to prove.
    if (more || t.ins[0].script.length || signature?.length !== 64 || control?.length !== 33 || (control[0] & 0xfe) !== 0xc0) return { block, tx };
    const entry = readEntry(script);
    if (!entry) return { block, tx };
    if (t.id !== tx) gone('The node gave a transaction that was changed');
    const spent = [];
    for (const { from } of t.ins) {
      const id = Buffer.from(from.subarray(0, 32)).reverse().toString('hex'), before = await this.raw(node, id);
      if (!before) gone(`The node does not have transaction ${id}. A Bitcoin node needs txindex=1, or use the address of an Esplora API`);
      const parent = readBitcoin(before);
      spent.push((parent.id === id && parent.outs[from.readUInt32LE(32)]) || gone('The node gave a transaction that was changed'));
    }
    if (!checkEntry(t, spent)) gone('The node gave a transaction that was changed');
    return { bytes: entry.bytes, signer: address(entry.key, start), block, tx };
  },
});

const CHAINS = { solana, evm, bitcoin };

// ---------------------------------------------------------------- the item

/** Everything about the item except its pieces. */
async function readItem(id, node, atOnce) {
  const [network, tx, closed] = readId(id) ?? stop('This is not an item ID. It looks like  network:transaction:number');
  const net = NETWORKS[network], [kind, identity] = net, chain = CHAINS[kind];
  // The chains on one computer have nothing to compare with and nobody to ask.
  if (identity !== undefined) {
    if ((await chain.chain(node)) !== identity) gone(`This node is not on ${network}`);
    // Everything else is in the same block or below it, by the rules for the order.
    const final = await chain.final(node);
    if (Number.isNaN(final)) gone('This node does not say which blocks are final');
    if (closed > final) gone(`Block ${closed} is not final yet. Read the item again in a while`);
  }
  const get = async (where, wanted) => {
    const name = plain(where.tx), got = (await chain.read(node, where.tx, where.block, net)) ?? gone(`The node does not have transaction ${name} in block ${where.block}, or it failed`);
    if (got.block !== where.block) gone(`Transaction ${name} is in block ${got.block}, not in ${where.block}`);
    const record = readRecord(got.bytes) ?? gone(`Transaction ${name} holds no record`);
    if (record.kind !== wanted || (wanted !== INDEX && record.order !== 0)) fail(`Transaction ${name} does not hold the record it should`);
    return { ...got, ...record };
  };

  const last = await get({ tx, block: closed }, CLOSING), closing = readClosing(last.content, network), { index } = closing;
  if (closing.opening.block > closed) fail('The closing is in an earlier block than the opening');
  const first = await get(closing.opening, OPENING), opening = readOpening(first.content, network), { size, piece, writers } = opening, main = writers[0];
  if (first.item !== last.item) fail('The closing points to the opening of another item');
  if (!chain.same(first.signer, main)) fail('The opening was not signed by its first writer');
  if (!chain.same(last.signer, main)) fail('The closing was not signed by the first writer of the opening');
  const pieces = Math.ceil(size / piece), blocks = Math.ceil(size / BLOCK);
  if (closing.size !== size || closing.hash !== opening.hash || closing.pieces !== pieces) fail('The closing and the opening do not agree');

  // The length of the index follows from the size. Every part is as long as a piece, except the last one.
  const length = 4 + 32 * blocks + 1 + 4 + (kind === 'solana' ? 8 + 12 * pieces : 40 * pieces), sizeOf = (n) => Math.min(piece, length - n * piece);
  if (index.count !== Math.ceil(length / piece)) fail('The closing has the wrong number of index parts');
  const { from, to } = kind === 'solana' ? index : index.txs.reduce((a, p) => ({ from: Math.min(a.from, p.block), to: Math.max(a.to, p.block) }), { from: Infinity, to: 0 });
  if (to > closed) fail('The closing is in an earlier block than the index');
  const mine = (r) => r.item === last.item && chain.same(r.signer, main), right = (parts) => sha256(Buffer.concat(parts)).toString('hex') === index.hash;
  let parts;
  if (kind === 'solana') {
    const found = new Candidates(), keep = (r) => {
      const record = readRecord(r.bytes);
      // Its length is not asked for. Bytes with the right hash and another length are a fault of the writer, and that is looked at below.
      if (record?.kind === INDEX && record.order < index.count && r.block >= from && r.block <= to && mine({ ...r, ...record }) && proven(r)) found.add(record.order, record.content);
    }, choose = () => found.choose(0, index.count - 1, 'The index', right);
    await optional(async () => { for await (const r of solana.history(node, main, from, to, () => true, to < closed ? tx : undefined, atOnce)) keep(r); });
    try { parts = choose(); } catch (e) {
      // Perhaps the node only keeps no history for wallets.
      if (to - from >= 100_000) gone(`The node did not give the index, and looking through all ${to - from + 1} slots takes too long for this program`);
      await optional(async () => { for await (const r of solana.blocks(node, Array.from({ length: to - from + 1 }, (_, i) => from + i), [], atOnce)) keep(r); });
      parts = choose();
    }
  } else {
    parts = await each(index.txs, atOnce, async (where, n) => { const r = await get(where, INDEX); return r.order === n && mine(r) && r.content.length === sizeOf(n) ? r.content : fail(`Part ${n} of the index is not what the closing says`); });
    if (!right(parts)) fail('The hash of the index is wrong');
  }
  const body = Buffer.concat(parts);
  let at = 4 + 32 * blocks;
  if (body.length !== length) fail('The index has the wrong size');
  if (body.readUInt32LE(0) !== blocks || body[at++] !== (kind === 'solana' ? 0 : 1) || body.readUInt32LE(at) !== pieces) fail('The index has the wrong form');
  at += 4;
  const item = { id: last.item, network, net, node, chain, opening, pieces, blocks, block: (n) => body.subarray(4 + 32 * n, 36 + 32 * n), closingTx: tx, closed, atOnce };
  const long = (where) => { const n = Number(body.readBigUInt64LE(where)); return n > from ? fail('A piece is in a later block than the index') : n; };
  if (kind === 'solana') {
    const first = long(at);
    let lowest = Infinity, highest = 0;
    for (let n = 0; n < pieces; n++) { const more = body.readUInt32LE(at + 8 + 12 * n); lowest = Math.min(lowest, more); highest = Math.max(highest, more); }
    if (lowest !== 0) fail('The first slot in the index is not the lowest one');
    if (first + highest > from) fail('A piece is in a later block than the index');
    return { ...item, from: first, to: first + highest, slot: (n) => first + body.readUInt32LE(at + 8 + 12 * n), begins: (n) => body.subarray(at + 12 + 12 * n, at + 20 + 12 * n) };
  }
  for (let n = 0; n < pieces; n++) long(at + 40 * n + 32);
  const prefix = kind === 'evm' ? '0x' : '';
  return { ...item, where: (n) => ({ tx: prefix + body.toString('hex', at + 40 * n, at + 40 * n + 32), block: long(at + 40 * n + 32) }) };
}

/** Runs something that a node may refuse, because there is another way. */
const optional = (work) => work().catch((e) => { if (!e.final) throw e; });

/** Puts every piece in its place on disk, then checks the hash of every block. Returns the hash of all of it. */
async function readPieces(item, disk, progress) {
  const { opening, pieces, chain, node, atOnce, net } = item, { size, piece, writers } = opening;
  let done = 0;
  const lengthOf = (n) => Math.min(piece, size - n * piece);
  /** The piece in what a node gave, or null. On Solana it must be in the slot that the index names, under an ID that begins the same. */
  const pieceIn = (r) => {
    const record = readRecord(r?.bytes);
    return record?.kind === PIECE && record.item === item.id && record.order < pieces && record.content.length === lengthOf(record.order) && writers.some((w) => chain.same(w, r.signer))
      && (item.where || (r.block === item.slot(record.order) && item.begins(record.order).equals(r.begins) && proven(r))) ? record : null;
  };
  const write = (bytes, at) => disk.write(bytes, 0, bytes.length, at);
  /** Piece n from the exact transaction that the index names, on EVM networks and Bitcoin. It is proven, so it can be called wrong. */
  const exact = async (n) => {
    const { tx, block } = item.where(n), r = (await chain.read(node, tx, block, net)) ?? gone(`The node does not have piece ${n}`);
    if (r.block !== block) gone(`Piece ${n} is in block ${r.block}, not in ${block}`);
    const record = pieceIn(r);
    if (record?.order === n) return record;
    return readRecord(r.bytes) ? fail(`Piece ${n} is not what the index says`) : gone(`The transaction of piece ${n} holds no record`);
  };

  /** Pieces that more than one record claims. Rare, and only ever made on purpose. */
  const doubled = new Set();
  if (item.where) {
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(atOnce, pieces) }, async () => {
      while (next < pieces) { const n = next++; await write((await exact(n)).content, n * piece); progress(++done, pieces); }
    }));
  } else {
    const slots = new Set(), have = new Uint8Array(pieces);
    for (let n = 0; n < pieces; n++) slots.add(item.slot(n));
    const keep = async (r) => {
      const record = pieceIn(r);
      if (!record) return;
      if (have[record.order]) { if (!record.content.equals(await readAt(disk, record.order * piece, record.content.length))) doubled.add(record.order); return; }
      have[record.order] = 1;
      await write(record.content, record.order * piece);
      progress(++done, pieces);
    };
    for (const [w, wallet] of writers.entries()) await optional(async () => {
      for await (const r of chain.history(node, wallet, item.from, item.to, (slot) => slots.has(slot), w || item.to >= item.closed ? undefined : item.closingTx, atOnce)) if (r.signer === wallet) await keep(r);
    });
    if (done !== pieces) {
      const left = new Set();
      for (let n = 0; n < pieces; n++) if (!have[n]) left.add(item.slot(n));
      await optional(async () => { for await (const r of chain.blocks(node, [...left].sort((a, b) => a - b), [], atOnce)) await keep(r); });
    }
    if (done !== pieces) gone(`${pieces - done} of ${pieces} pieces are missing`);
  }

  const all = createHash('sha256');
  for (let b = 0; b < item.blocks; b++) {
    const start = b * BLOCK, length = Math.min(BLOCK, size - start), right = (x) => sha256(x).equals(item.block(b)), first = Math.floor(start / piece), last = Math.floor((start + length - 1) / piece);
    let block = await readAt(disk, start, length), twice = false;
    for (let n = first; n <= last; n++) twice ||= doubled.has(n);
    if (!item.where && (twice || !right(block))) {
      // The hash of this block picks the records for this block. The next block picks again for a piece that reaches into both.
      const found = new Candidates(), slots = new Set(), from = start - first * piece;
      for (let n = first; n <= last; n++) { slots.add(item.slot(n)); if (!doubled.has(n)) found.add(n, await readAt(disk, n * piece, lengthOf(n))); }
      await optional(async () => { for await (const r of chain.blocks(node, [...slots], writers, atOnce)) { const record = pieceIn(r); if (record && record.order >= first && record.order <= last) found.add(record.order, record.content); } });
      block = Buffer.concat(found.choose(first, last, `Block ${b}`, (parts) => right(Buffer.concat(parts).subarray(from, from + length)))).subarray(from, from + length);
      await write(block, start);
    } else if (!right(block)) fail(`Block ${b} is wrong`);
    all.update(block);
  }
  return all.digest('hex');
}
async function readAt(disk, at, length) {
  const out = Buffer.alloc(length), { bytesRead } = await disk.read(out, 0, length, at);
  if (bytesRead !== length) throw new ShortRead('The disk gave back less than was written');
  return out;
}

async function* whole(disk, size) { for (let at = 0; at < size; at += BLOCK) yield await readAt(disk, at, Math.min(BLOCK, size - at)); }

// ---------------------------------------------------------------- who paid

const MAIN = ['solana', 'ethereum', 'bnb', 'xlayer', 'robinhood', 'bitcoin'];
/** The payer signed a payment whose memo holds the hash of everything they decided. Without it, the payer is only a claim. */
async function whoPaid({ id, opening, node, network }, solanaNode) {
  if (opening.paid === undefined) return 'not proven, no payment is named';
  const [where, tx, slot] = readId(opening.paid);
  if (MAIN.includes(network) && where !== 'solana') return `NOT PROVEN, the payment is on ${where}`;
  const at = where === network ? node : solanaNode;
  if (!at) return 'not checked. Give a Solana node with --solana';
  const order = { item: id };
  for (const field of ['size', 'hash', 'orig', 'pack', 'type', 'name', 'desc', 'tags', 'payer', 'by', 'links', 'lock']) if (opening[field] !== undefined) order[field] = opening[field];
  if (order.links) order.links = order.links.map(({ rel, id }) => ({ rel, id }));
  if (order.lock) order.lock = { c: order.lock.c, v: order.lock.v, n: order.lock.n };
  const hash = sha256(Buffer.from(JSON.stringify(order))).toString('hex');
  try {
    if (NETWORKS[where][1] && (await solana.chain(at)) !== NETWORKS[where][1]) return `not checked, the node is not on ${where}`;
    const r = await solana.read(at, tx, slot);
    if (!r || r.block !== slot) return 'not found. This node does not have the payment, or it failed';
    const memos = r.parts.calls.filter((c) => c.program && base58(c.program) === MEMO).map((c) => c.data.toString('latin1'));
    return r.signer === opening.payer && memos.some((m) => /^TAR [0-9a-f]{64}( [0-9a-f]{64}){0,9}$/.test(m) && m.split(' ').includes(hash, 1)) ? 'proven' : 'NOT PROVEN, the payment is for something else';
  } catch (e) { return `not checked. ${e.message}`; }
}
const MEMO = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr';

// ---------------------------------------------------------------- the lock, version 1

/** AES-256-GCM in chunks of 999,984 bytes plus a 16-byte seal. Each nonce holds the chunk number and marks the last chunk. */
async function openLock(disk, size, lock, key) {
  const chunks = Math.ceil(size / BLOCK);
  const chunk = async (n) => {
    const sealed = await readAt(disk, n * BLOCK, Math.min(BLOCK, size - n * BLOCK)), nonce = Buffer.alloc(12);
    nonce.set(Buffer.from(lock.n, 'hex'));
    nonce.writeUInt32BE(n, 7);
    nonce[11] = n === chunks - 1 ? 1 : 0;
    const cipher = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 });
    cipher.setAAD(Buffer.from('TAR-LOCK-1'));
    cipher.setAuthTag(sealed.subarray(-16));
    try { return Buffer.concat([cipher.update(sealed.subarray(0, -16)), cipher.final()]); } catch { return fail(`Chunk ${n} does not open: wrong key, or the data was changed`); }
  };
  const first = await chunk(0), length = first.length < 4 ? 0 : first.readUInt32LE(0);
  if (!length || length > 16_384 || 4 + length > first.length) fail('The inside of the lock is not complete');
  const info = readJson(first.subarray(4, 4 + length));
  if (!isType(info.type) || info.type === 'locked' || !['none', 'zstd'].includes(info.pack) || !count(info.orig, 1) || !isHash(info.hash)
    || (info.desc !== undefined && !isText(info.desc, 1500)) || (info.pad !== undefined && !count(info.pad))) fail('The inside of the lock is not complete');
  const all = size - 16 * chunks - 4 - length - (info.pad ?? 0);
  if (all < 1 || (info.pack === 'none' ? info.orig !== all : info.orig <= all)) fail('The size inside the lock is wrong');
  // `pad` zero bytes may follow the data, to hide its size. Every chunk is opened, so a missing one is always noticed.
  return { info, async *data() { let left = all; for (let n = 0; n < chunks; n++) { const part = (n ? await chunk(n) : first.subarray(4 + length)).subarray(0, left); left -= part.length; if (part.length) yield part; } } };
}

// ---------------------------------------------------------------- the original

/**
 * Passes packed data through and stops when something is wrong that everybody can see from the outside of the frame: it is exactly one zstd frame,
 * the five lowest bits of its descriptor are 0, the window is at most 8 MiB, the content size is `orig` if there is one, no block is too long.
 */
async function* oneFrame(parts, orig) {
  let held = Buffer.alloc(0), skip = 0, step = 'head', most = 0;
  for await (const part of parts) {
    held = Buffer.concat([held, part]);
    while (held.length) {
      const gone = Math.min(skip, held.length);
      held = held.subarray(gone);
      skip -= gone;
      if (skip || !held.length) break;
      if (step === 'end') fail('The packed data has something after its frame');
      if (step === 'head') {
        if (held.length < 4) break;
        if (held.readUInt32LE() !== 0xfd2fb528) fail('The packed data does not begin with a zstd frame');
        if (held.length < 6) break;
        const mark = held[4], single = (mark >> 5) & 1, length = [single, 2, 4, 8][mark >> 6], at = 6 - single;
        if (mark & 31) fail('The packed data needs a dictionary, has a checksum, or has a bit that is not used');
        if (held.length < at + length) break;
        const content = length === 8 ? held.readBigUInt64LE(at) : length ? BigInt(held.readUIntLE(at, length) + (length === 2 ? 256 : 0)) : null;
        if (content !== null && content !== BigInt(orig)) fail('The packed data says another size than the opening');
        const window = single ? orig : 2 ** (10 + (held[5] >> 3)) * (1 + (held[5] & 7) / 8);
        if (window > 2 ** 23) fail('The packed data needs too much memory');
        most = Math.min(window, 2 ** 17);
        skip = at + length;
        step = 'block';
      } else {
        if (held.length < 3) break;
        const head = held.readUIntLE(0, 3), kind = (head >> 1) & 3, size = head >> 3;
        if (kind === 3 || size > most) fail('The packed data has a block that is not allowed');
        skip = 3 + (kind === 1 ? 1 : size);
        if (head & 1) step = 'end';
      }
    }
    yield part;
  }
  if (step !== 'end' || skip) fail('The packed data is cut off');
}
/** Unpacks into `to`. What is wrong from the outside is NOT VALID. Programs do not agree about a damaged inside, so then the answer is NOT FOUND: another one may still get the right bytes. */
async function unpack(parts, { orig, hash }, to) {
  const walk = (all) => oneFrame(all, orig);
  try { await pipeline(parts(), walk, zlib.createZstdDecompress({ params: { [zlib.constants.ZSTD_d_windowLogMax]: 23 } }), gate(orig, hash), to); } catch (e) {
    if (e instanceof NotValid || e instanceof ShortRead || e.syscall) throw e;
    // The decoder can stop before the whole frame was looked at.
    for await (const _ of walk(parts()));
    gone(`The packed data looks right from the outside, but this program does not get the original out of it: ${e.message}`);
  }
}
/** Lets exactly `orig` bytes through, so packed data can never grow past what the opening says. Then checks the hash. */
function gate(orig, hash) {
  const all = createHash('sha256');
  let total = 0;
  return new Transform({
    transform(part, _, next) { all.update(part); next((total += part.length) > orig ? new NotFound('More comes out than it should') : null, part); },
    flush(next) { next(total !== orig ? new NotFound('Less comes out than it should') : all.digest('hex') !== hash ? new NotFound('What comes out has another hash') : null); },
  });
}

/** A folder is one tar. Its names come from a stranger, so they are checked before anybody unpacks it. Gives the reason when it must not be unpacked. */
async function badFolder(path) {
  const disk = await open(path, 'r'), { size: end } = await disk.stat(), names = new Map(), bad = (why) => { throw new NotValid(why); };
  const text = (b) => { try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(b); } catch { return bad('a name is not UTF-8'); } };
  const add = (path, folder) => {
    const parts = path.split('/');
    if (Buffer.byteLength(path) > 4096 || parts.length > 64 || /[\u0000-\u001f\u007f\\]|^[A-Za-z]:/.test(path) || parts.some((p) => p === '' || p === '.' || p === '..' || Buffer.byteLength(p) > 765)) bad('a path is not safe');
    const key = path.normalize('NFC').toLowerCase().toUpperCase().normalize('NFC'), had = names.get(key);
    if (had && !(had === 'between' && folder)) bad('two paths are the same');
    names.set(key, folder ? 'folder' : 'data');
    for (let cut = key.lastIndexOf('/'); cut > 0; cut = key.lastIndexOf('/', cut - 1)) {
      const above = names.get(key.slice(0, cut));
      if (above === 'data') bad('a path goes through something that is not a folder');
      if (above) break;
      names.set(key.slice(0, cut), 'between');
    }
    if (names.size > 2_000_000) bad('there are too many names');
  };
  try {
    if (end % 512) bad('it is not a whole tar');
    let at = 0, entries = 0, more = null;
    for (;;) {
      if (at + 512 > end) bad('it has no end');
      const h = await readAt(disk, at, 512), field = (from, length) => { const b = h.subarray(from, from + length), z = b.indexOf(0); return text(z < 0 ? b : b.subarray(0, z)); };
      const number = (from, length) => { const t = field(from, length).replace(/^ +| +$/g, ''); return /^[0-7]+$/.test(t) ? parseInt(t, 8) : bad('a number is not plain'); };
      if (h.every((b) => !b)) break;
      if (field(257, 6) !== 'ustar' || field(263, 2) !== '00' || number(148, 8) !== h.reduce((a, b, i) => a + (i >= 148 && i < 156 ? 32 : b), 0)) bad('a header is damaged or not ustar');
      if (field(265, 32) || field(297, 32) || number(108, 8) || number(116, 8)) bad('it names an owner');
      const type = field(156, 1), listed = number(124, 12), upTo = (n) => n + ((512 - (n % 512)) % 512);
      at += 512;
      if (type === 'x') {
        if (more || listed > 65_536 || at + listed > end) bad('an extra header is wrong');
        const body = await readAt(disk, at, listed);
        more = {};
        for (let i = 0; i < listed;) {
          const space = body.indexOf(32, i), digits = body.toString('latin1', i, Math.max(i, space)), length = Number(digits);
          if (space < 0 || !/^[1-9][0-9]*$/.test(digits) || length < 5 || i + length > listed || body[i + length - 1] !== 10) bad('an extra header is wrong');
          const [, key, value] = /^([a-z]+)=([^\0]+)$/s.exec(text(body.subarray(space + 1, i + length - 1))) ?? [];
          if (key === 'path' && more.path === undefined) more.path = value;
          else if (key === 'size' && more.size === undefined && /^[1-9][0-9]{0,15}$/.test(value)) more.size = Number(value);
          else bad('an extra header is not allowed');
          i += length;
        }
        at += upTo(listed);
        continue;
      }
      if (type !== '0' && type !== '5') bad('it holds something other than data and folders');
      const joined = () => { const front = field(345, 155), name = field(0, 100) || bad('a name is empty'); return (front ? front + '/' : '') + name; };
      const full = more?.path ?? joined(), size = more?.size ?? listed, folder = type === '5';
      more = null;
      if (folder !== full.endsWith('/') || (folder && size)) bad('a folder is written wrongly');
      if (at + size > end) bad('a size is wrong');
      if (++entries > 1_000_000) bad('there are too many names');
      add(folder ? full.slice(0, -1) : full, folder);
      at += upTo(size);
    }
    if (more) bad('an extra header is wrong');
    if (!entries) bad('it is empty');
    for (; at < end; at += 1 << 20) if ((await readAt(disk, at, Math.min(1 << 20, end - at))).some((b) => b)) bad('there is something after its end');
    return null;
  } catch (e) { if (e instanceof NotValid) return e.message; throw e; } finally { await disk.close(); }
}

async function main(args) {
  const flags = {}, words = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--info') flags.info = true;
    else if (['--node', '--out', '--at-once', '--solana'].includes(args[i])) flags[args[i].slice(2)] = args[++i];
    else words.push(args[i]);
  }
  if (words.length !== 1 || !flags.node || !(flags.info || flags.out)) stop('Use:  node tar-read.mjs <item ID> --node <address> --out <where to put it>');
  const atOnce = Number(flags['at-once'] ?? 4);
  if (!count(atOnce, 1)) stop('--at-once needs a number');
  for (const name of ['node', 'solana']) try { if (flags[name]) new URL(flags[name]); } catch { stop(`--${name} needs an address such as https://...`); }

  const item = await readItem(words[0], flags.node, atOnce), { opening } = item, { size, lock } = opening;
  const say = (what, value) => value !== undefined && console.log(`${what.padEnd(12)} ${plain(value)}`);
  say('Name', opening.name);
  say('Type', opening.type);
  say('Description', opening.desc);
  say('Size', `${opening.orig ?? size} bytes, ${size} stored, ${item.pieces} pieces`);
  say('Hash', opening.hash);
  say('Written by', opening.writers[0]);
  say('Paid by', opening.payer);
  say('Payer', await whoPaid(item, flags.solana));
  say('Name given', opening.by);
  for (const l of opening.links ?? []) say('Claims to be', `${l.rel} ${l.id}`);
  if (flags.info) { console.log('\nThe opening, the closing and the index are right. The pieces were not read.'); return; }

  // `stored` is what the chain gave back. `part` is the original while it is being made. Nothing gets its final name before it is right.
  const out = resolve(flags.out), stored = out + '.stored', part = out + '.part';
  const room = async (bytes) => {
    const { bavail, bsize } = await statfs(dirname(out));
    if (bytes > bavail * bsize) gone(`This needs ${bytes} bytes on the disk and ${bavail * bsize} are free`);
  };
  for (const path of [out, stored, part]) if (await stat(path).catch(() => null)) stop(`There is already something at ${path}`);
  await room(size);
  // What was locked stays unreadable for everybody else on this computer.
  const mode = lock ? 0o600 : 0o666, disk = await open(stored, 'wx+', mode);
  try {
    let last = Date.now();
    const hash = await readPieces(item, disk, (n, all) => { if (n === all || Date.now() - last > 5000) { last = Date.now(); console.error(`${n} of ${all} pieces`); } });
    if ((lock || opening.pack === 'none') && hash !== opening.hash) fail('The hash is wrong');

    let inside = opening, opened;
    /** The answer is about what everybody can check. Whoever holds the key learns more, but the item stays valid. */
    const judge = (e) => { throw e.syscall || e instanceof ShortRead || !lock ? e : new Error(`The item is VALID, but it does not open: ${e.message}`); };
    if (lock) {
      const key = await askKey();
      opened = await openLock(disk, size, lock, key).catch(judge);
      inside = opened.info;
      say('Real type', inside.type);
      say('Description', inside.desc);
    }
    // Older versions of Node cannot unpack zstd. They hand over the checked, packed data instead.
    const packed = inside.pack === 'zstd';
    const left = packed && !zlib.createZstdDecompress;
    if (lock || packed) {
      await room(left ? size : inside.orig).catch(judge);
      const to = createWriteStream(part, { flags: 'wx', mode });
      if (packed && !left) await unpack(() => (opened ? opened.data() : whole(disk, size)), inside, to).catch(judge);
      else await pipeline(Readable.from(opened ? opened.data() : whole(disk, size), { objectMode: false }), packed ? (all) => oneFrame(all, inside.orig) : gate(inside.orig, inside.hash), to).catch(judge);
      await rename(part, out);
    } else await rename(stored, out);

    if (left && !lock) process.exitCode = 3;
    if (left) console.log(`\n${lock ? 'VALID' : 'NOT FOUND'}. Every block is right, but this version of Node cannot unpack zstd. The packed data is in ${out}\nUnpack it with:  zstd -d --long=23 -o <name> < ${out}\nThen its size must be ${inside.orig} bytes and its SHA-256 ${inside.hash}`);
    else console.log(`\nVALID. Every block and the hash of the original are right.\nThe data is in ${out}`);
    if (inside.type === 'folder' && !left) {
      const why = await badFolder(out);
      console.log(why ? `It is a folder, kept as one tar, and it is broken. DO NOT UNPACK IT: ${why}.` : 'It is a folder, kept as one tar. Its names are safe. Unpack it in a new, empty place.');
    }
  } finally {
    await disk.close();
    for (const path of [stored, part]) await rm(path, { force: true });
  }
}
async function askKey() {
  let key = process.env.TAR_KEY;
  if (!key) {
    const line = createInterface({ input: process.stdin, output: process.stderr });
    // Without a terminal the input can end before there is an answer.
    key = await new Promise((done) => { line.once('close', () => done('')); line.question('Key: ').then(done, () => done('')); });
    line.close();
  }
  if (!key) stop('Locked data needs its key, and none was given');
  return /^[0-9a-fA-F]{64}$/.test(key.trim()) ? Buffer.from(key.trim(), 'hex') : stop('A key is 64 hex letters');
}

export { badFolder, base58, evmHash, evmSender, gate, keccak, NotFound, NotValid, oneFrame, openLock, readBitcoin, readClosing, readId, readItem, readOpening, readPieces, readRecord, readSolana, signedBy, solanaId, unpack, whoPaid };
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main(process.argv.slice(2)).catch((e) => {
  const [word, code] = e instanceof NotValid ? ['NOT VALID. ', 2] : e instanceof NotFound ? ['NOT FOUND. ', 3] : ['', 1];
  console.error(`Stopped: ${word}${e.message}`);
  process.exit(code);
});
