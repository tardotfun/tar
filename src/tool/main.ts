#!/usr/bin/env bun
import { parseArgs } from 'node:util';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { MOST_WRITERS } from './helpers';
import { networks } from './networks';
import { check, read } from './read';
import { NotFound, NotValid } from './reader';
import { price, resume, save, type Choices } from './save';
import { plain, Stop, tooOld } from './say';
import { temporary } from './temporary';
import { looksSecret, walletTyped } from './wallets';

const HELP = `Saves data onchain with your own wallet, and reads it back.

  tarfun price  <data> --on solana
  tarfun save   <data> --on solana,bnb --wallet solana=~/me.json --wallet bnb=~/bnb.txt
  tarfun resume <data>
  tarfun read   <full ID> --to <folder>
  tarfun check  <full ID> <data>

<data> is the path of data on this disk, also of a whole folder.

  --on <networks>             the networks to save on, with a comma between several
  --wallet <network>=<path>   where the key of the wallet is that pays. Run chmod 600 on it first
  --node <network>=<address>  a node to use. Can be given more than once, and <network>=@<path> takes a list with one address on each line
  --to <folder>               with read, the folder that the data goes into
  --most <amount>             stop before it costs more, such as 0.5 or solana=0.5
  --lock                      lock the data with a new key before it is saved
  --key-to <path>             also write the key of locked data there, after you type yes
  --key <path>                with read and check, where the key of locked data is. Without it you are asked
  --name, --type, --desc      the public name, the media type and a description
  --tag <word>                a public tag, up to eight times
  --writers <number>          up to 8 wallets that write side by side on an EVM network, for large data
  --per-second <number>       requests a second that a Solana node allows
  --direct <path>             the program that sends straight to Solana validators
  --with-keys                 with save, also save what looks like a key
  --give-up                   with resume, end the save and bring back what is set aside for it
  --yes                       with save and resume, pay without asking
  --version                   show the version

Networks: ${[...networks.values()].filter((n) => !n.onThis).map((n) => n.id).join(', ')}`;

const OPTIONS = {
  on: { type: 'string', multiple: true }, wallet: { type: 'string', multiple: true }, node: { type: 'string', multiple: true }, most: { type: 'string', multiple: true },
  lock: { type: 'boolean' }, 'key-to': { type: 'string' }, key: { type: 'string' }, to: { type: 'string' }, name: { type: 'string' }, type: { type: 'string' }, desc: { type: 'string' }, tag: { type: 'string', multiple: true },
  'per-second': { type: 'string' }, direct: { type: 'string' }, writers: { type: 'string' }, yes: { type: 'boolean' }, 'with-keys': { type: 'boolean' }, 'give-up': { type: 'boolean' }, help: { type: 'boolean', short: 'h' }, version: { type: 'boolean' },
} as const;
const SHARED = ['node', 'help', 'version'], MAKE = ['on', 'lock', 'name', 'type', 'desc', 'tag', 'per-second', 'writers'];
const ALLOWED: Record<string, string[]> = { price: [...MAKE], save: [...MAKE, 'wallet', 'most', 'key-to', 'yes', 'direct', 'with-keys'], resume: ['wallet', 'most', 'per-second', 'direct', 'yes', 'give-up'], read: ['key', 'to'], check: ['key'] };

/** `<network>=<value>`. With `alone` the network can be left out. */
function pair(text: string, flag: string, alone = false): [string, string] {
  const at = text.indexOf('='), name = text.slice(0, at);
  if (at > 0 && networks.has(name)) return [name, text.slice(at + 1)];
  if (looksSecret(text) || looksSecret(text.slice(at + 1))) throw new Stop(walletTyped);
  if (alone && at < 0) return ['', text];
  throw new Stop(at > 0 ? `There is no network named ${name.slice(0, 40)}` : `${flag} needs the network in front, such as ${flag} solana=...`);
}
/** A terminal puts the home folder in the place of ~ at the start of a word, and not behind the sign = in the middle of one. */
const atHome = (path: string): string => path.replace(/^~(?=\/)/, () => homedir());
function addresses(given: string[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const text of given) {
    const [n, value] = pair(text, '--node');
    let list = [value];
    if (value.startsWith('@')) try { list = readFileSync(atHome(value.slice(1)), 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#')); } catch { throw new Stop(`There is no list of nodes at ${value.slice(1)}`); }
    for (const a of list) {
      // The address is not repeated, because it can hold an access key.
      if (!/^https?:\/\//.test(a) || !URL.canParse(a)) throw new Stop(`A node of ${n} has no usable address. It begins with https:// or http://`);
      out.set(n, [...out.get(n) ?? [], a]);
    }
  }
  return out;
}

async function main(args: string[]): Promise<void> {
  const old = tooOld(Bun.version);
  if (old) throw new Stop(old);
  let values, words;
  try { ({ values, positionals: words } = parseArgs({ args, options: OPTIONS, allowPositionals: true, strict: true })); } catch (e) { throw new Stop(`${(e as Error).message.split(/\. To specify|\n/)[0]!.replace(/\.$/, '')}. See  tarfun --help`); }
  if (values.version) return console.log(JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version);
  const [command, first, second, more] = words;
  if (values.help || !command) return console.log(HELP);
  const allowed = ALLOWED[command];
  if (!allowed) throw new Stop(`There is no command named ${command.slice(0, 40)}. See  tarfun --help`);
  for (const flag of Object.keys(values)) if (!allowed.includes(flag) && !SHARED.includes(flag)) throw new Stop(`--${flag} has no meaning for ${command}`);
  if (!first || (command === 'check') !== (second !== undefined) || more !== undefined) throw new Stop(`Use  ${HELP.split('\n').find((l) => l.startsWith(`  tarfun ${command}`))!.trim()}`);
  const nodes = addresses(values.node ?? []);

  const end = new AbortController();
  let stops = 0;
  for (const name of ['SIGINT', 'SIGTERM'] as const) process.on(name, () => {
    if (stops++ || (command !== 'save' && command !== 'resume')) { temporary.clear(); process.exit(130); }
    console.error('\nIt stops as soon as the transactions on their way have landed. You can press Ctrl-C again to leave at once, and nothing is lost.');
    end.abort(new Stop('Stopped'));
  });
  if (command === 'read' || command === 'check') {
    const choices = { nodes, key: values.key && atHome(values.key), to: values.to };
    return command === 'read' ? read(first, choices) : check(first, second!, choices);
  }
  const perSecond = values['per-second'] === undefined ? undefined : Number(values['per-second']);
  if (perSecond !== undefined && !(perSecond > 0)) throw new Stop('--per-second needs a number');
  const writers = values.writers === undefined ? undefined : Number(values.writers);
  if (writers !== undefined && !(Number.isInteger(writers) && writers >= 1 && writers <= MOST_WRITERS)) throw new Stop(`--writers needs a number from 1 to ${MOST_WRITERS}`);
  const choices: Choices = {
    on: (values.on ?? []).flatMap((x) => x.split(',')).map((x) => x.trim()).filter(Boolean), nodes, yes: values.yes ?? false, giveUp: values['give-up'], withKeys: values['with-keys'], locked: values.lock ?? false, keyTo: values['key-to'] && atHome(values['key-to']), perSecond, writers, direct: values.direct,
    wallets: new Map((values.wallet ?? []).map((x) => { const [n, path] = pair(x, '--wallet'); return [n, atHome(path)]; })), most: new Map((values.most ?? []).map((x) => pair(x, '--most', true))),
    words: { name: values.name, type: values.type, desc: values.desc, tags: values.tag },
  };
  return command === 'price' ? price(first, choices) : command === 'save' ? save(first, choices, end.signal) : resume(first, choices, end.signal);
}

main(process.argv.slice(2)).then(() => process.exit(0), (e: any) => {
  temporary.clear();
  const [word, code] = e instanceof NotValid ? ['NOT VALID. ', 2] : e instanceof NotFound ? ['NOT FOUND. ', 3] : ['', e instanceof Stop ? e.code : 1];
  console.error(`${word}${String(e?.message ?? e).split('\n').map(plain).join('\n')}`);
  process.exit(code);
});
