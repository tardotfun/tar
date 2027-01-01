// Which texts stop a save because a key stands in them, and which do not. Every key here is made for the test.
import { base58, createBase58check } from '@scure/base';
import { NETWORK, TEST_NETWORK, WIF } from '@scure/btc-signer';
import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { keyFrom } from '../src/chains/solana/codec';
import { keyText } from '../src/tool/key';
import { holdsKey, KEY_BYTES } from '../src/tool/wallets';
import { noise } from './evm-chain';

const hexOf = (b: Uint8Array): string => Buffer.from(b).toString('hex'), sha = (b: Uint8Array | string, kind = 'sha256'): Buffer => createHash(kind).update(b).digest();
const secret = noise(32, 501), key = keyFrom(secret), h = hexOf(secret), other = hexOf(noise(32, 502)), b = base58.encode(key.secret), list = JSON.stringify([...key.secret]), w = WIF(NETWORK).encode(secret);
const check58 = createBase58check((d: Uint8Array) => new Uint8Array(sha(d))), pem = `-----BEGIN PRIVATE KEY-----\n${Buffer.from(noise(48, 503)).toString('base64')}\n-----END PRIVATE KEY-----\n`;
const wide = (text: string): string => Buffer.from(`\uFEFF${text}`, 'utf16le').toString('utf8');

const keys: Record<string, string> = {
  'a comment behind the key': `PRIVATE_KEY=0x${h} # main wallet`, 'JSON on one line': JSON.stringify({ network: 'bnb', privateKey: `0x${h}` }), 'settings of a program': `module.exports = {\n  networks: { bnb: {\n    url: "https://node.example",\n    accounts: ["0x${h}"],\n  } },\n};`,
  'a name on the line above': `Private key of my wallet:\n0x${h}\n`, 'PEM under a line': `my server\n${pem}`,
  'alone': h, 'alone with 0x': `0x${h}\n`, 'quotes and Windows': `A=1\r\nPRIVATE_KEY="0x${h}"\r\n`, 'old line ends': `A=1\rPRIVATE_KEY=0x${h}\r`, 'other names': `DEPLOYER=0x${h}`, 'a short name': `PK=0x${h}`, 'a short name with a number': `ETH_PK2=${h}`, 'large letters': `ETH_PRIV=${h.toUpperCase()}`,
  'inside JSON': JSON.stringify({ wallet: { privateKey: h } }), 'JSON in lines': JSON.stringify({ privateKey: `0x${h}` }, null, 2), 'code': `const signer = new Wallet('0x${h}', node);`, 'YAML': `- private_key: ${h}`, 'a table': `address,private_key\n0xabc,0x${h}`, 'a sentence': `My MetaMask key is 0x${h}, do not lose it`,
  'an empty line between': `Private key:\n\n0x${h}\n`, 'a box of code': `The private key\n===============\n\n\`\`\`\n0x${h}\n\`\`\`\n`, 'an address between': `Wallet 2\n0x${h.slice(0, 40)}\n0x${h}\n`, 'JSON two lines above': JSON.stringify({ privateKey: { type: 'hex', value: h } }, null, 2), 'a note inside JSON': JSON.stringify({ note: `Private key:\n0x${h}` }),
  // These are proven, so they need no word.
  'list': list, 'list in lines': JSON.stringify(JSON.parse(list), null, 2), 'list behind a name': `SOLANA_KEYPAIR=${list}`, 'list in a field': `{"secretKey":${list}}`, 'list in a field, in lines': JSON.stringify({ secretKey: JSON.parse(list) }, null, 2), 'list in code': `const k = Uint8Array.from([\n  ${[...key.secret].join(', ')},\n]);`,
  'list with a number in front of each': JSON.stringify({ publicKey: key.publicKey, secretKey: key.secret }), 'base58': b, 'base58 and a comment': `SOLANA=${b} # hot`, 'base58 under a name': `Phantom\n${b}\n`, 'two base58': `${b}\n${b}`, 'base58 in a note inside JSON': JSON.stringify({ note: `Phantom\n${b}` }),
  'WIF': w, 'WIF under a name': `Bitcoin\n${w}`, 'WIF of a test network': `x ${WIF(TEST_NETWORK).encode(secret)} y`, 'WIF in the older form': `cold: ${check58.encode(Uint8Array.from([0x80, ...secret]))}`, 'key above many wallets': check58.encode(Uint8Array.from([4, 0x88, 0xad, 0xe4, ...noise(41, 504), 0, ...secret])),
  'key of locked data': `holiday pictures: ${keyText(secret)}`, 'PEM': pem, 'PEM of ssh': '-----BEGIN OPENSSH PRIVATE KEY-----\nabc', 'PEM behind a certificate': `-----BEGIN CERTIFICATE-----\nabc\n-----END CERTIFICATE-----\n${pem}`, 'PEM in a setting': `TLS="${pem.replace(/\n/g, '\\n')}"`, 'PGP': '-----BEGIN PGP PRIVATE KEY BLOCK-----\n\nabc',
  'base58 behind a name': `SOLANA_KEY=${b} # hot`, 'JavaScript': `const privateKey = '0x${h}';`, 'JavaScript, Solana': `const key = Uint8Array.from(${list});`, 'a table with one row': `address,private_key\n0xabc,0x${h}\n`, 'a sentence at the end': `My MetaMask key is 0x${h}`, 'one setting, double quotes': `PRIVATE_KEY="0x${h}"`, 'one setting, single quotes': `PRIVATE_KEY='0x${h}'`, 'one setting, Windows': `PRIVATE_KEY=0x${h}\r\n`,
  'YAML, one line': `private_key: ${h}`, 'TOML': `private_key = "0x${h}"`, 'WIF behind a name': `Bitcoin: ${w}`, 'JSON, no 0x': JSON.stringify({ privateKey: h }, null, 2), 'PEM under a remark': `# deploy key\n${pem}`,
  'letters of 16 bits': wide(`PRIVATE_KEY=0x${h}\r\n`), 'letters of 16 bits, alone': wide(h), 'far down': `${'nothing of use\n'.repeat(60_000)}PRIVATE_KEY=0x${h}\n${'nothing of use\n'.repeat(5_000)}`,
};
const many = <T>(n: number, of: (i: number) => T): T[] => Array.from({ length: n }, (_, i) => of(i)), hashes = many(300, (i) => hexOf(sha(`${i}`)));
const others: Record<string, string> = {
  'package lock': JSON.stringify({ name: 'site', lockfileVersion: 3, packages: Object.fromEntries(many(400, (i) => [`node_modules/part-${i}`, { version: `1.${i}.0`, resolved: `https://registry.example/part-${i}.tgz`, integrity: `sha512-${sha(`${i}`, 'sha512').toString('base64')}`, license: 'MIT' }])) }, null, 2),
  'lock with sha256': many(200, (i) => `[[package]]\nname = "part-${i}"\nversion = "1.${i}.0"\nchecksum = "${hashes[i]}"\n`).join('\n'),
  'list of transactions': hashes.map((x) => `0x${x}`).join('\n'), 'table of transactions': `"Transaction Hash","Status","Block","From","To","Value"\n${hashes.map((x, i) => `"0x${x}","Success","${i}","0x${x.slice(0, 40)}","0x${x.slice(20, 60)}","0.1"`).join('\n')}`,
  'git log': hashes.map((x, i) => `commit ${x.slice(0, 40)}\nAuthor: Someone <someone>\nDate:   Fri Jan 1 10:0${i % 10}:00 2027 +0000\n\n    Keep the key and the wallet in one place\n`).join('\n'), 'git log with long hashes': hashes.map((x) => `commit ${x}\nAuthor: Someone <someone>\nDate:   Fri Jan 1 10:00:00 2027 +0000\n\n    Draw the page again\n`).join('\n'),
  'two sums': `${h}  a.bin\n${h}  b.bin`, 'a link to a transaction': `https://etherscan.io/tx/0x${h}`, 'one Solana address': key.address, 'one Solana signature': base58.encode(noise(64, 510)), 'numbers in lines': JSON.stringify([...noise(64, 511)], null, 2),
  'sums': hashes.map((x, i) => `${x}  part-${i}.bin`).join('\n'), 'one sum': `sha256: ${h}`, 'a link': `https://explorer.example/tx/0x${h}`, 'JSON with a hash': `{\n  "hash": "${h}"\n}`, 'a hash far below a word': `The key is here\none\ntwo\n${h}`, 'the same with old line ends': `The key is here\rone\rtwo\r${h}`, 'a longer number near a word': `key ${h}${other}`,
  'Solana addresses': many(50, (i) => keyFrom(noise(32, 600 + i)).address).join('\n'), 'Solana signature': `key ${base58.encode(noise(64, 505))}`, 'numbers': JSON.stringify([...noise(64, 506)]), 'table of numbers': JSON.stringify(many(5_000, (i) => i % 256)), 'Bitcoin address': `wallet ${check58.encode(Uint8Array.from([0, ...noise(20, 507)]))}`,
  'code': 'export const keys = (o: object) => Object.keys(o);\nconst walletKey = process.env.PRIVATE_KEY;\nif (!walletKey) throw new Error("No private key");\nexport const accounts = [walletKey];', 'words': 'The key: nobody has it', 'a public key': `-----BEGIN PUBLIC KEY-----\n${pem.split('\n')[1]}\n-----END PUBLIC KEY-----`, 'binary': Buffer.from(noise(200_000, 508)).toString('utf8'), 'nothing': '',
};

test('a key is found wherever it stands in a text', () => {
  expect(Object.entries(keys).filter(([, text]) => !holdsKey(text)).map(([name]) => name)).toEqual([]);
});
test('hashes, signatures, addresses and ordinary code are no keys', () => {
  expect(Object.entries(others).filter(([, text]) => holdsKey(text)).map(([name]) => name)).toEqual([]);
  const top = new URL('..', import.meta.url).pathname;
  // The examples of the format hold keys that are public on purpose.
  const own = ['README.md', 'HOW-IT-WORKS.md', 'SECURITY.md', 'package.json', 'bun.lock', 'tsconfig.json', ...readdirSync(`${top}src`, { recursive: true, withFileTypes: true }).filter((e) => e.isFile() && e.name !== 'vectors.txt').map((e) => `${e.parentPath}/${e.name}`.slice(top.length))];
  expect(own.length).toBeGreaterThan(30);
  expect(own.filter((name) => holdsKey(readFileSync(top + name, 'utf8')))).toEqual([]);
});
test('the longest text that is looked at takes little time, also one that was made to be slow', () => {
  const fill = (text: string): string => text.repeat(Math.ceil(KEY_BYTES / text.length)).slice(0, KEY_BYTES);
  const slow = { ...Object.fromEntries(['a', '1', '[1,', '[', '{"', '[1 ,  ', '5', '\\n', '\0', 'key\n', 'key ', '0x', '-----BEGIN A ', '-----BEGIN ', 'aaaaa-', `key ${h} `, `${h}\n`, `${b}x `, `${b.slice(0, -1)}2 `, `${w.slice(0, -1)}2 `, `${list.replace(/\d+\]$/, '1]')}`, 'xprv'].map((x) => [x.slice(0, 20), fill(x)])), binary: Buffer.from(noise(KEY_BYTES, 509)).toString('latin1') };
  for (const [name, text] of Object.entries(slow)) {
    const began = performance.now();
    holdsKey(text);
    const took = performance.now() - began;
    expect([name, took < 3_000 || took]).toEqual([name, true]);
  }
}, 60_000);
