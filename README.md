# TAR

TAR is a multichain decentralized storage layer built to store data forever onchain. With `tarfun` you save a photo, a video or a whole folder from your own computer, pay the networks from your own wallet, and get the data back from the network later.

`tarfun` is a command line tool. It cuts your data into numbered pieces and writes each piece into its own transaction. On Solana a full piece is 3,881 bytes, and on Bitcoin it is 389,975 bytes.

## Installing

The tool runs on macOS and Linux. You need [Bun](https://bun.sh) 1.4.4 or newer.

```
git clone https://github.com/tardotfun/tar && cd tar && bun install && bun link
```

After that the command `tarfun` works in every folder.

## A first save on Solana devnet

Devnet is a test network with free coins, and its data can disappear. The command `solana-keygen` comes with the [Solana tools](https://solana.com/docs/intro/installation).

```
solana-keygen new --no-bip39-passphrase --outfile ~/me.json
solana-keygen pubkey ~/me.json
```

The key lies in your home folder, away from the data that you save. Ask for test SOL at [faucet.solana.com](https://faucet.solana.com) with the address that the second command shows. Saving this page costs 0.000025 SOL, and another 0.0003296 SOL has to stay in the wallet.

```
tarfun save README.md --on solana-devnet --wallet solana-devnet=~/me.json
tarfun read <full ID> --to back
tarfun check <full ID> README.md
```

`save` shows the price, the balance and the highest price, and pays after you type yes. At the end it reads everything back from the network, compares it with your data and shows the full ID. `read` and `check` take that ID and work on any computer.

## Commands

| Command | What it does |
|---|---|
| `tarfun price <data> --on solana,bnb` | Shows the pieces, the price and the time for each network, and needs no wallet. |
| `tarfun save <data> --on solana --wallet solana=~/me.json` | Saves data from your disk, also a whole folder. |
| `tarfun resume <data>` | Shows the price of a save that was stopped, and goes on after you type yes. |
| `tarfun read <full ID> --to <folder>` | Rebuilds the data from the network and checks every hash. |
| `tarfun check <full ID> <data>` | Compares what is onchain with what you have. |

`tarfun --help` lists every option. `read` and `check` end with the code 0 when the data is valid, 2 when a rule of the format is broken, 3 when no node gave all of it and 1 for anything else, such as a wrong key.

A folder is saved without its empty folders and without the mark that lets a program start. `save` names them in the line "Left out" before you pay.

`save` stops when the key of the wallet that pays lies in the data, and when something in there looks like a private key. With `--with-keys` it also saves what looks like one. It reads the data as text for this, and in a folder each entry by itself.

- It finds the Solana and Bitcoin keys of the table below, PEM and PGP keys, keys that begin with `xprv`, and the key of locked data, wherever they stand in the text.
- It finds a key of 64 hex letters when it stands alone, and when its line or one of the two lines above has a word such as key, secret, wallet or account. A hash beside such a word looks the same and stops the save too.
- It does not find a recovery phrase of 12 or 24 words, a wallet that is locked with a password, a key in something larger than 1,000,000 bytes, or a key inside a picture, a PDF or packed data such as a ZIP.

The networks are `solana`, `bnb`, `xlayer`, `robinhood`, `ethereum` and `bitcoin`. The test networks are `solana-devnet`, `solana-testnet`, `bnb-testnet`, `xlayer-testnet`, `robinhood-testnet`, `ethereum-sepolia` and `bitcoin-testnet4`.

## Your wallet

Use a separate wallet for saving and put in what the price asks for. The tool reads its key from a path that nobody else on the computer may read, and `chmod 600 ~/me.json` sets that. A key that is typed into the command itself is refused, because your terminal keeps a history of commands.

| Network | Form of the key |
|---|---|
| Solana | A list of 64 numbers, as `solana-keygen` writes it, or base58 |
| EVM networks | A private key of 64 hex letters, with or without `0x` |
| Bitcoin | A key in WIF, for the Taproot address that begins with `bc1p` |

Send nothing else from the same EVM or Bitcoin wallet until the save is finished. Use a wallet on one computer at a time, because two computers do not see each other and can pay for the same piece twice. On Bitcoin every coin at the address can be spent, also one that carries an inscription.

A save stops before it costs more than one and a half times the price it showed. `--most 0.01` sets a limit of your own, and `--most solana=0.01` sets it for one of several networks.

## Nodes

Without `--node` the tool asks public nodes. They are free and slow, and their limits can change.

```
tarfun save video.mp4 --on solana --wallet solana=~/me.json --node solana=https://your-node.example/key
```

`--node` can be given several times. On a main network a piece counts as saved when nodes of two companies say so, and public nodes are asked beside yours when you name one. The address of a node often holds an access key. The tool never writes it down, and `resume` needs it again. `--node solana=@nodes.txt` takes a list with one address on each line, which keeps the key out of the history of your terminal.

Without `--node` each public Solana node gets 5 requests a second from this tool. `--per-second 50` names the limit of your own node.

Some public Solana nodes keep a few days of history. Older data comes from an archive node, which you name with `--node`.

## What it costs

The tool takes no fee. These are the prices of the networks for 1,000,000 bytes that cannot be packed any smaller, read on 1 January 2027.

| Network | Pieces | Price | Ready in about |
|---|---|---|---|
| Solana | 258 | 0.001305 SOL | 47 seconds |
| BNB Chain | 9 | 0.002016 BNB | 11 seconds |
| X Layer | 9 | 0.000847 OKB | 1 hour |
| Robinhood Chain | 12 | 0.000818 ETH | 1 hour |
| Ethereum | 9 | 0.002218 ETH | 1 hour |
| Bitcoin | 3 | 0.00254 BTC | 4 hours |

Prices change all the time, and `tarfun price` shows them for your own data. On Solana 0.0003296 SOL has to stay in the wallet while it writes, and on Bitcoin 0.0000132 BTC.

Data is packed with zstd before it is saved when that makes it at least 5% smaller. Most of the time goes into waiting until the network calls the blocks final, which happens three times in every save.

## Locking your data

```
tarfun save diary.txt --on solana --wallet solana=~/me.json --lock
```

The tool makes a new key and shows it once, as 58 letters and digits. With `--key-to <path>` it also writes the key there. A lost key cannot be replaced, and nobody can open the data without it.

`read` and `check` ask for the key. With `--key <path>` they take it from a path that nobody else may read.

## What everyone can see

A save on a main network is permanent. Nobody can change or remove the data, its name, the time or the wallet that paid.

| | Without a lock | With `--lock` |
|---|---|---|
| The data | Yes | No |
| Name | Yes | The name is empty unless you give one with `--name` |
| Kind of data and description | Yes | No |
| Size of what was saved | Yes | Yes |
| Your wallet, its other payments and the time | Yes | Yes |

## What happens to your data on each network

| Network | What keeps old data |
|---|---|
| Solana | Normal validators drop old data, and archives keep all of it. Old Faithful publishes the whole history as open data. |
| BNB Chain | Nodes may drop old blocks. Two of the three public nodes in this tool still gave blocks from October 2020 when we asked on 1 January 2027. |
| X Layer | The nodes of this one chain keep it. |
| Robinhood Chain | The nodes of this one chain keep it. |
| Ethereum | Archives keep it. Nodes may already drop what is older than September 2022, and dropping newer data is being discussed. |
| Bitcoin | Most public nodes keep everything. |
| Test networks | They can start again from nothing, and then the data is gone. |

When you save on two networks you get two full IDs, and each of them gives back all of the data.

## After a stop

While a save runs, a folder named after your data with `.tarfun` at the end lies beside it. It holds a copy of what is being saved and notes about every transaction. Keys and the addresses of nodes are never written there.

After Ctrl-C, a crash or a power cut, run `tarfun resume <data>`. It shows the price and the wallet, asks for your yes, and writes the pieces that the network does not have yet. With `--yes` it does not ask. When the save is finished, the folder keeps one list with your full IDs, and the rest of the notes is deleted.

The notes and every line of the lists are sealed with the key of your wallet. When another person changed or added a line, or wrote the notes with another key, `resume` stops before it pays anything. It asks for `--wallet` once more when you never used this wallet with `tarfun` on this computer, or when the folder `.tarfun` in your home folder is gone.

Keep the folder until the save is finished. Without it the tool cannot go on, and a new save pays for everything again. On Bitcoin, and with `--writers`, a part of your money is set aside while a save runs, and the folder is needed to bring it back.

`tarfun resume <data> --give-up` ends a save that is not finished, and the money that was set aside comes back to your wallet. Pieces that were written stay on the network for good.

## Large data

One wallet can have a few large transactions waiting at an EVM node. With `--writers 4` the tool makes three more wallets from your key, fills them, lets all of them write side by side and sends the rest back at the end. For 100,000,000 bytes on BNB Chain this takes about 2 minutes in place of 8.

On the other EVM networks a payment is final after 14 to 25 minutes. Up to 100,000,000 bytes, filling and emptying the three wallets takes longer there than they save.

On Solana the tool can also send straight to the validators that make the next blocks. Build that part once with [Go](https://go.dev) 1.26, and every later save uses it.

```
cd src/chains/solana/direct && go build -trimpath -o ../../../../bin/tar-direct .
```

## Reading without this tool

`src/format/reader/tar-read.mjs` is one program without any packages. It needs Node 24 or newer and rebuilds data from a node of the network.

```
node src/format/reader/tar-read.mjs <full ID> --node https://api.devnet.solana.com --out back.md
```

Locked data opens there with the 64 hex letters that `save` shows below the key, and you type them when the program asks. A folder comes back as one tar archive.

[FORMAT.md](FORMAT.md) describes every byte for people who write a reader of their own, and `src/format/reader/vectors.txt` holds examples to test one with.

## For agents

An AI agent can use this tool or the [API of tar.fun](docs/api.md), and neither asks for an account.

```
tarfun save report.md --on solana --wallet solana=~/agent.json --most 0.01 --yes
tarfun read <full ID> --to back
```

`--yes` pays without asking, and `--most` is the highest amount that the agent can spend. `read` and `check` need no wallet, and their end codes are listed under Commands. Data is public on every network and permanent on a main network, so an agent should ask its user before it saves anything private.

With the API, one Solana payment covers every network, and the agent needs no coins of the other networks.

## Tests

`bun run check` checks the types and `bun test` runs the tests. Tests for EVM networks need `anvil` in `~/.foundry/bin`. Tests for Bitcoin and Solana run when the settings `BITCOIND` and `VALIDATOR` hold the paths of `bitcoind` and `solana-test-validator`.

## Other documents

- [docs/api.md](docs/api.md) describes the API of tar.fun for apps and agents.
- [HOW-IT-WORKS.md](HOW-IT-WORKS.md) explains why a save is built this way, what VALID proves and what you have to trust.
- [SECURITY.md](SECURITY.md) says how to report a security hole.
- The license is [MIT](LICENSE).
