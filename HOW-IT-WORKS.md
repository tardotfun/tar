# How TAR saves and rebuilds data

One honest node is enough to read your data, and a save that was stopped goes on without paying for a piece twice. The exact layout of every byte is in [FORMAT.md](FORMAT.md).

## The order of a save

A save writes four kinds of records, each in a transaction of its own.

1. The opening says how long the data is, which hash it has, how it is cut and which wallets may write it.
2. The pieces hold the data. They can land in any order.
3. The index holds the hash of every 1,000,000 bytes and the place of every piece. It is written when all pieces are final.
4. The closing points to the opening and to the index. It is written when the index is final.

The index and the closing wait for final blocks, because a blockchain can drop its newest ones. A place that is written down before its block is final could be wrong a minute later, and nothing onchain can be corrected.

## The ID of your data

The full ID is the name of the network, the transaction of the closing and the number of its block. From the closing a reader finds the opening and the index, and from the index every piece.

The ID of a transaction covers its content. It fixes the closing, the closing fixes the index with a hash, and the index fixes every 1,000,000 bytes with a hash. A node that changes one letter anywhere in this chain is found out.

The closing is the address because it is written last, when the place of every piece is known.

## The size of a piece

| Network | Data in a full piece | Where the limit comes from |
|---|---|---|
| Solana | 3,881 bytes | A transaction has at most 4,096 bytes. The signature, the accounts and the fee take 190 of them, and every record begins with 25 bytes of its own. |
| BNB Chain | 123,975 bytes | Nodes refuse transactions above 128 KiB. At 124,000 bytes four records fit into a quarter of a block. |
| X Layer | 124,975 bytes | 125,000 bytes is the largest record that was tested there. Nodes of this kind refuse transactions above 128 KiB. |
| Robinhood Chain | 89,975 bytes | The test network takes 95,000 bytes for a whole signed transaction and refuses one byte more. The main network gets less until a larger one has landed there. |
| Ethereum | 121,975 bytes | At 122,000 bytes three records fit into a quarter of a block of 60,000,000 gas. |
| Bitcoin | 389,975 bytes | Normal nodes pass on transactions of up to 400,000 weight units, and a byte in the witness counts as one. |

The tool uses at most about a quarter of the blocks and leaves the rest to other transactions.

## Solana's index

The index needs the place of every piece. For 100,000,000 bytes of data that is 25,767 pieces, and their full transaction IDs would take 1,649,088 bytes.

TAR writes 12 bytes for each piece, 309,204 bytes for the same data. Four of them say in which slot the piece is, counted from the first slot of the save, and eight are the beginning of the transaction ID.

These eight bytes choose among the transactions in one slot, and then the reader checks the record itself. It has to be signed by a wallet from the opening, carry the number of this item and its own place in the order, and have the right length. After that the hash of the whole 1,000,000 bytes has to be right.

On the EVM networks and Bitcoin the index holds full transaction IDs with the number of the block, 40 bytes for each piece.

## A hash for every 1,000,000 bytes

The data is cut a second time, into blocks of 1,000,000 bytes, and the index holds a SHA-256 hash for each. These blocks and their hashes are the same on every network, whatever the size of a piece is there.

A reader can check the first 1,000,000 bytes of a video before the rest has arrived. When a part is missing on one network, a program can take the same block from a copy on another network and check it with the same hash. This tool reads one copy at a time, and each copy has an ID of its own.

## Records written by others

Anyone can send a transaction that looks like a piece of your data, with the same item number in it. A reader counts a record when one of the wallets in the opening signed it, and the opening itself is fixed by the ID.

On Solana a transaction can also name your wallet without your signature and turn up in its history. The reader passes over every transaction whose fee another wallet paid.

## Sending on Solana

A node normally passes a Solana transaction on to the validator that makes the next block. The tool can also connect to the validators itself and hand them the transaction over QUIC. It reads from the network whose turn it is and where they listen, and sends to the one whose turn it is and the next two.

A piece that has not landed is sent again every two seconds. A Solana transaction is valid for 150 blocks, which is about a minute. When two nodes say that this time is over, the first transaction can never land any more, and the piece is signed again.

## Bitcoin's two transactions

Data on Bitcoin lies in the witness of a transaction, where a byte costs a quarter of a normal one. The witness can hold it when the coin that is spent was locked to the hash of a script with that data in it. Every record takes two transactions.

1. The commit transaction sets a small amount aside for each record, locked to the hash of its script. One commit can prepare 64 records.
2. The reveal transaction spends that amount and shows the script, and with it the data.

Both go up in price when they wait too long. Every new version spends the same coin as the one before, and the network can take one of them. An amount that was set aside and not used goes back to your wallet at the end. The entries have the form of Ordinals.

## Stopping without paying twice

After a crash `resume` asks the network which records are there and finds each transaction that could still be on its way.

- On EVM networks every transaction is written to the disk before it is sent. Each transaction has a number that the network takes once, and a replacement gets the number of the one before it.
- On Solana the tool reads the history of your wallet and waits until everything it does not see there can no longer land.
- On Bitcoin every transaction is written to the disk before it is sent, and a record is always paid from the amount that was prepared for it.

Two of your commands for the same data, or with the same wallet on one network, never run at the same time on one computer. The second one ends and says why, and when both begin in the same moment both can end. The system itself holds this lock and drops it when a program ends for any reason. Two computers do not see each other, and neither do two users of one computer. When both go on with the same save at the same time, a piece can be paid twice.

`resume` asks the network in every case, also when the lists of transactions are lost or a backup has brought back an older copy of the folder. It finds your records by your wallet and the number of the item, which is in `save.json`. The tests stop a save at many different moments, stop it again in `resume`, and count every record onchain afterwards.

On Solana one of the nodes that are asked must still have the history of your wallet. Some public nodes keep a few days of it, and an archive node that you name with `--node` has all of it. When the lists are lost or out of date and no node has the history, pieces that are onchain already can be paid again.

## Notes from another person

The folder with the notes lies beside your data, and data that you download can bring one along. The notes carry one seal for each network, which is an HMAC-SHA-256 with a key made from the key of your wallet. `resume` checks the seal of every network that is not finished before it asks a node, pays, sends or deletes anything, and stops when one is wrong. `read` never gives the data that it writes a name that ends in `.tarfun`.

Each of these seals covers the data, the wallets, the highest prices and how far the save is. In the lists of sent transactions every line has a seal of its own, which also covers the line before it. `resume` stops when a line was changed, added, moved or taken out of the middle.

A list whose last lines are missing looks the same as one that was cut off by a crash, and an older copy of the whole folder has right seals too. The tool looks on the network for what your wallet sent after that, and pays for none of it again.

When a payment between your own wallets has to go out again with a higher fee, its address and its amount come from the bytes that your wallet signed before. The highest price of a save holds for these payments as well.

Before `resume` opens anything in the folder it looks for links and for data with a second name on the disk, and it stops when it finds one. Both could lead it to other data of yours.

Data, notes and a key can arrive together in one archive, and then every seal is right. The tool uses the wallet that the notes name when you gave it with `--wallet` on this computer before, and asks for it when you did not. It remembers a wallet after your yes, in the folder `.tarfun` of your home folder, as a hash of the key with a random number. Nobody can read the key or the address out of it. While a save runs, a mark with the address of the wallet in its name lies in the same folder, and after a crash it stays there until the next save with this wallet. A key that lies in the folder with the notes is refused.

## Asking several nodes

A node belongs to a company you do not know, and its answers can be wrong, late or made up. A node that hides a transaction which has landed would make you pay for the same piece again, and an invented one would leave the index with a place where nothing is.

On a main network a piece counts as saved when two nodes of different companies say so. Two addresses of one company count as one. When one of the two stops answering, the save waits and goes on when it is back. Reading needs one node, because every byte is checked against the ID.

The code holds an upper limit for the price of each network, and each save has the limit that you agreed to. A node that names a price far too high cannot get past them.

## Packing and locking

Data is packed with zstd when that makes it at least 5% smaller. A folder becomes one tar archive without owners, dates or links, and the same folder always gives the same bytes.

Locked data is encrypted with AES-256-GCM in chunks of 999,984 bytes before it is cut into pieces. The type and the description go inside. The name is left out unless you give one with `--name`, and then everyone can read it. The size stays visible, and so does the wallet that paid.

## What VALID proves

When a reader says VALID, you have exactly the bytes that the owner of the first wallet closed under this ID. Every program and every node gives the same bytes for it.

## What you have to trust

- The name, the description, the tags and the name of the sender are words that the sender typed.
- The chain does not show who owns a wallet.
- A node can claim that a transaction is onchain when it is not. Your own full node settles that.
- The opening has a field for the wallet that paid. This tool writes your own wallet there, and readers that look for a separate payment say NOT PROVEN. The signature of your wallet is on the opening, the index and the closing.
- Reading needs a node that still has the old blocks, and nodes may drop them.

## Code that the tool does not use

The code in `src/chains` can do more than this tool uses. One example is a payment to a contract.
