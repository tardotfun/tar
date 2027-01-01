// A save in its own process, so that a test can kill it at any moment.
import { createEvm } from '../src/chains/evm';
import { noise, save } from './evm-chain';
const { rpc, journal, dir, secrets, item, bytes, piece, pay } = JSON.parse(process.env.WORK!);
const c = createEvm({ network: 'evm-local', rpc, journal });
const wallets = await Promise.all((secrets as string[]).map((s) => c.fromSecret(new Uint8Array(Buffer.from(s, 'hex')))));
if (pay) console.log('paid', (await c.transfer(wallets[0]!, pay.to, pay.amount === 'all' ? 'all' : BigInt(pay.amount), pay.call)).tx);
else console.log('saved', (await save({ c, wallets, data: noise(bytes), dir, item: new Uint8Array(Buffer.from(item, 'hex')), piece })).id);
await c.close();
process.exit(0);
