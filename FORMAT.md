# The TAR format, version 1

This text is all you need to write a program that finds data saved with TAR on a blockchain, puts it back together and checks it. You need no account and no server except one node of that blockchain. To check who paid you also need a node of Solana. Examples to test your program with are in the companion text "TAR format, version 1. Examples" (section 20).

The same text without headings is in [src/format/reader/format.txt](src/format/reader/format.txt), and the examples are in [src/format/reader/vectors.txt](src/format/reader/vectors.txt).

## 1. The idea

```text
An ITEM is one piece of data that was saved with TAR, such as a video, a text or a folder.
The ORIGINAL is the data as the person gave it.
The STORED BYTES are what was really written: the original, or a packed version of it (section 13), or a
locked version of it (section 15).

The stored bytes are cut in two ways that have nothing to do with each other:

  PIECES  What fits in one transaction. All pieces have the same length, except the last one, which has what
          is left. The length is in the opening.
  BLOCKS  1,000,000 bytes each, except the last one, which has what is left. Every block has its own hash, so
          damage can be found and one part can be checked without the rest.
          (Blocks of the blockchain are always called "blocks of the chain" here. On Solana, read "slot" for
          the number of a block of the chain.)

An item is written as normal transactions of a blockchain. They hold:

  1. One OPENING. It says what the item is and which wallets may write it.
  2. All PIECES, in any order.
  3. The INDEX, in one or more parts. It holds the hash of every block and the place of every piece.
  4. One CLOSING. It points to the opening and the index.

Writers write them in this order. The pieces may be mixed with the opening or stand before it, because no rule
compares the two. A writer begins the index when every piece is final on the chain, and writes the closing when
the index is final. A reader cannot see that and does not check it. What a reader checks about the order on the
chain is in section 8.

The transaction of the closing is the item's address. From it you can find all the rest. The same item can be
written on several networks. Each of these copies is complete on its own.
```

## 2. The three answers

```text
About every item ID your program gives exactly one of these answers:

  VALID      Every rule in sections 3 to 13 holds, and you have the data with the right hash. Nobody can show you
             other data for the same ID, or a broken rule. For two things you have the word of the node. They
             are named below.
  NOT VALID  A rule is broken, and you have proof. Either a record that you PROVED (sections 9, 10 and 11)
             breaks it, or bytes break it that have the hash which a proven record gives for them. No other node
             and no other program can change that.
  NOT FOUND  Your program could not get the data from this node, and you have no proof of a broken rule. Another
             node may have it, or another program may get it, so try one. This answer does not tell you
             whether the data is good or bad. Always say the reason.

In this text "NOT VALID" in capitals, or "refuse", means the second answer, and "NOT FOUND" the third one.

Two things cannot be proven from the bytes, and only the node can tell you: that a transaction succeeded, which
counts on Solana, and that it is FINAL, which means that it is in the named block of the chain and stays there.
So VALID is proven as far as the node tells the truth about these two. If the data matters to you, ask a second
node that other people run, because then both would have to tell the same lie.

These things are NOT FOUND, always and for every record that is named somewhere:

  - the node does not have the transaction, or does not answer
  - the transaction is not in the block of the chain that is named for it
  - the transaction failed (Solana)
  - you cannot read the transaction with this text, because it ends too early, has bytes left over or has
    another form than sections 9 to 11 allow
  - its own proof is wrong: the ID, the signature or the hash does not fit. Then the node changed it.
  - the transaction holds no record (section 5)
  - what the node says has another form than you expect

The reason is that another node could say something else. These are NOT FOUND too:

  - the block in the item ID is not final yet (section 12, step 1)
  - your program gives up, because the data is larger than it takes or has room for, or because a search would
    take too long
  - packed data looks right from the outside, and your program does not get the right bytes out of it (section
    13). Programs do not agree about such data.

An item can have a broken rule and a missing part at the same time. NOT VALID is certain as soon as you have
found a broken rule. A program may stop at the first missing part and say NOT FOUND. So one program can say
NOT FOUND where another one, which looked further, says NOT VALID. Both are right. No program that follows
this text says VALID where another one says NOT VALID.

A text that is not an item ID (section 4) gets no answer at all.
```

## 3. Numbers, hashes, text and JSON

```text
Numbers in binary parts have a fixed length and are LITTLE-ENDIAN, lowest byte first, without a sign. Three
places are different and say so: a number in the nonce of the lock, and the numbers inside Bitcoin's and
Ethereum's own rules.
All hashes are SHA-256, except where a blockchain's own rule needs another one. Hashes in JSON are exactly 64
characters from 0-9 and a-f. Hashes in binary parts are 32 bytes.
Text is UTF-8. Lengths of text are counted in bytes of UTF-8, so the letter é has a length of 2. In JSON the bytes
of the text itself count, after every escape is undone: a name of 200 quotation marks has 200 bytes and takes 400
in the record. Only the limits for a whole record or a whole JSON count the bytes as they are written.

JSON is written in one strict form. If a record breaks any of this, the answer is NOT VALID, because two
programs could otherwise read it in two ways. All of it holds for unknown fields too:

  - The content of the record is one object and nothing else. It has no spaces or line breaks between its parts
    and no byte order mark in front. All of it is well-formed UTF-8, so there is no letter in a longer form than
    needed, no surrogate written as bytes and nothing above 10FFFF. All other characters are allowed, also the
    ones that Unicode keeps for itself, such as FFFF.
  - No key stands twice in the same object, and no key is made only of the digits 0-9. An empty key is allowed.
    Upper and lower case matter, so "Size" is a field you do not know.
  - Keys may come in any order.
  - Numbers are whole, from 0 to 9007199254740991 (2^53 - 1), in decimal digits without zeros in front,
    without sign, point or exponent.
  - In text, only these characters are escaped, and they always are:
      "  as \"     \  as \\     backspace as \b     tab as \t
      line feed as \n     form feed as \f     carriage return as \r
      every other character below 32 as \u00xx, with lowercase hex letters
    Nothing else is escaped. The slash and the character 127 stand there as they are, and letters outside ASCII
    are written as UTF-8.
  - No half characters: a lone surrogate, written as \ud800 to \udfff, is not allowed.
  - Objects and lists are nested at most 8 levels deep. The outermost object is level 1.

FIELDS YOU DO NOT KNOW are allowed in every object. Ignore them. They may hold any JSON that keeps the rules
above, also true, false and null.
FIELDS YOU KNOW must have the right type, form and length, also the optional ones. If one does not, the answer
is NOT VALID. null is never the right type. An optional field that is missing is no fault.

(In JavaScript, JSON.stringify(JSON.parse(text)) === text finds most faults. It does not find numbers that
are not whole, negative or too large, half characters, most keys of digits, too many levels, a byte order mark
that the decoder took away, and bytes that are not UTF-8. Check those yourself.)
```

## 4. The item ID and the networks

```text
An item ID has three parts with a colon between them:

  network : transaction of the closing : block of the chain that holds it

  network      One of the names below.
  transaction  Written the way explorers show it:
               Solana   base58 (section 19) of exactly 64 bytes
               EVM      "0x", never "0X", and 64 characters from 0-9 and a-f
               Bitcoin  64 characters from 0-9 and a-f, without "0x"
  block        A whole number from 0 to 2^53 - 1, in digits, without zeros in front. On Solana this is the
               number of the SLOT. The block height there is another number.

  Name                Kind      How to know that a node is on it
  solana              Solana    first block 5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d
  solana-devnet       Solana    first block EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG
  solana-testnet      Solana    first block 4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY
  ethereum            EVM       chain ID 1
  ethereum-sepolia    EVM       chain ID 11155111
  bnb                 EVM       chain ID 56
  bnb-testnet         EVM       chain ID 97
  xlayer              EVM       chain ID 196
  xlayer-testnet      EVM       chain ID 1952
  robinhood           EVM       chain ID 4663
  robinhood-testnet   EVM       chain ID 46630
  bitcoin             Bitcoin   first block 000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f
  bitcoin-testnet4    Bitcoin   first block 00000000da84f2bafbbc53dee25a72ae507ff4914b867c565be350b0da8bf043
  solana-local, evm-local, bitcoin-local        chains on one computer, for tests, with nothing to check

  "First block" is the hash that getGenesisHash gives on Solana. On Bitcoin it is the one that getblockhash 0
  gives, or /block-height/0 when your node is an Esplora API (section 11). The chain ID is what eth_chainId
  gives.

The MAIN NETWORKS are solana, ethereum, bnb, xlayer, robinhood and bitcoin. All others are test networks. Data
on a test network is not kept for ever, because these networks can be started again from nothing. Records that
were written there while this format was still being made may not follow this text.

WITHOUT AN ITEM ID you can still find items. Go through the blocks of the chain and look for records of kind 4
(section 5). On Solana you can also go through the history of a wallet that wrote items. The network, the
transaction and the block of the chain of such a record are the three parts of an item ID. Anyone can write a
record of kind 4, so check that ID like any other.

A WALLET is written as its address:

  Solana   base58 of exactly 32 bytes
  EVM      "0x", never "0X", and 40 characters from 0-9, a-f and A-F. Their upper and lower case does not matter:
           two texts that differ only in that are the same wallet. A checksum in the letters is not checked.
  Bitcoin  A Taproot address in lowercase: "bc1p" on bitcoin, "tb1p" on bitcoin-testnet4, "bcrt1p" on
           bitcoin-local, then 58 characters out of qpzry9x8gf2tvdw0s3jn54khce6mua7l. Its checksum is not
           checked here. An address with a wrong one never equals a signer.

On Solana and Bitcoin two addresses are the same wallet only when every letter is the same.
```

## 5. Records

```text
A RECORD is what TAR writes in one transaction. Every record begins with 25 bytes:

  Offset  Length  What
       0       3  The letters TAR: 54 41 52
       3       1  Version of the format: 01
       4       1  Kind: 1 opening, 2 piece, 3 index, 4 closing
       5      16  Item number. Random, and the same in every record of the item on every network.
      21       4  Order number, counted from 0 for each kind separately
      25          Content, up to the end of the record

Bytes that are shorter than 25, do not begin with 54 41 52 01, or have another kind than 1 to 4 are NO RECORD.
Kind 5 is reserved and is no record either.
Sections 9 to 11 say where in a transaction the record is and who its SIGNER is. A transaction holds one
record or none.

The opening and the closing have order number 0. With another number there the answer is NOT VALID.

Anyone can write a record with any item number, and it counts only when the right wallet signed it.
```

## 6. The opening

```text
Content: JSON, at most 3,500 bytes. Signed by the first wallet in its own list "writers".

Fields that must be there, and "orig", which depends on the lock:

  writers  List of wallets of this network that may write this copy, in the form of section 4. At least one,
           none twice. The FIRST WRITER signs the opening, the index and the closing. Pieces may be signed by
           any of them.
  size     Length of the stored bytes, at least 1.
  hash     Public data: hash of the ORIGINAL.
           Locked data: hash of the STORED bytes, because the original is a secret.
  piece    Length of every piece except the last one, from 500 to 4,000,000.
  pack     "none" or "zstd" (section 13).
  type     At most 100 bytes. One of the words "folder" (section 14), "callout" and "locked" (section 15), or
           a media type such as "video/mp4": a name, a slash, a name. Each name begins with a-z or 0-9. After
           that come zero or more characters from a-z 0-9 ! # $ & ^ _ . + - and nothing else.
           After the second name there may be a semicolon, and after it zero or more characters from space
           (32) to ~ (126), upper case too.
           "callout" is a short note in a growing list (section 17). For a reader it is data like any other.
  name     Written by the person, at most 200 bytes. May be empty.
  payer    The wallet that ordered this data. 20 to 100 characters from 0-9, a-z and A-Z. An order that was
           paid on Solana names a Solana address here on every network. A save with your own wallet names the
           wallet of that network. A reader does not check more.
  orig     Public data: must be there. Length of the original, at least 1. With pack "none" it is equal to
           size. With "zstd" it is larger than size.
           Locked data: must NOT be there.

Fields that may be there:

  net      The name of the network that this copy is on, as in the item ID (section 4). When it is another name
           than the one in the item ID, the answer is NOT VALID. An opening without it is right. If you write
           items, always give it, because it keeps a false node from showing data of a test network as data of a
           main network.
  desc     Description, at most 1,500 bytes. Not when the data is locked.
  tags     List of 0 to 8 texts, each 1 to 30 bytes. Not when the data is locked.
  paid     The payment, which can prove "payer". Written like an item ID (section 4), with one of the four
           names that begin with "solana". See section 16.
  by       Name of the person who paid, at most 60 bytes. Never proven.
  links    List of objects {"rel":...,"id":...}. "rel" is 1 to 30 characters from a-z and "-". "id" has three
           parts with a colon between them: 1 to 30 characters from a-z, 0-9 and "-", then 1 to 100 characters
           from 0-9, a-z and A-Z, then a number as in the last part of an item ID. See section 17. A name that
           you do not know is no fault, because it may have come later.
  lock     {"c":"A256GCM","v":1,"n":...} with "n" exactly 14 characters from 0-9 and a-f. It is there when
           type is "locked", and only then. Then pack is "none", also when the data was packed before it was
           locked. How it was packed is inside the lock (section 15).

More rules:

  number of pieces P = size / piece, rounded up. At most 4,294,967,295.
  number of blocks B = size / 1,000,000, rounded up. At most 4,294,967,295.
  Locked data: size modulo 1,000,000 is never 1 to 16 (section 15).

If any of this does not hold, the answer is NOT VALID. You need no key to see that.

Anyone can write anything into "name", "desc", "tags", "by" and all other texts. Show them as plain text only, and
take out characters that steer a terminal or change the direction of writing.
```

## 7. The index

```text
The index is binary:

  Length             What
  4                  Number of blocks, B
  32 for each block  Hash of block 0, of block 1, and so on
  1                  Form: 0 on Solana, 1 on EVM networks and Bitcoin

  Form 0, Solana:
  4                  Number of pieces, P
  8                  First slot: the lowest slot that holds a piece
  12 for each piece  For piece 0, 1, and so on: its slot minus the first slot, 4 bytes, then the first 8 bytes
                     of its transaction ID, as they are (the ID is 64 bytes, before it is written in base58)

  Form 1, EVM networks and Bitcoin:
  4                  Number of pieces, P
  40 for each piece  Transaction ID, 32 bytes, in the same order as it is written in hex, then the number of
                     the block of the chain, 8 bytes

On Bitcoin the 32 bytes are in the order that explorers show, which is the reverse of the order inside
Bitcoin's own transactions.

So the length L is known before you read it:

  Solana         L = 4 + 32 x B + 1 + 4 + 8 + 12 x P
  EVM, Bitcoin   L = 4 + 32 x B + 1 + 4 + 40 x P

The index is cut into PARTS in the same way as the stored bytes are cut into pieces: every part has "piece"
bytes, except the last one, which has what is left. Each part is the content of one record of kind 3, and its
order number is its place. The number of parts is L / piece, rounded up.

If the joined index has the right hash (section 8) and one of these does not hold, the writer made the fault, and
the answer is NOT VALID on every network:

  - its length is L
  - B and P are the numbers from section 6, and the form is the one of this kind of network
  - Solana: at least one piece has the value 0 for "slot minus first slot"
  - no piece is in a higher block of the chain than LOWEST (section 8). A number above 2^53 - 1 is always higher.
```

## 8. The closing

```text
Content: JSON, at most 100,000 bytes. Signed by the first writer. All of these fields must be there:

  pieces   P
  size     The same as in the opening
  hash     The same as in the opening
  opening  {"tx":...,"block":...}: where the opening is. "tx" is written like the transaction in an item ID,
           and "block" is a number.
  index    An object with
             count  Number of parts, at least 1
             hash   Hash of the joined index
           and on EVM networks and Bitcoin
             txs    List of {"tx":...,"block":...} in the same form, one for each part, in order. Exactly
                    "count" of them.
           or on Solana
             from   Number of a slot, where the search for the parts begins
             to     Number of a slot, where it ends, not lower than "from"

On Solana "txs" is a field you do not know, and on the others "from" and "to" are.

"from" and "to" are the limits of the search. Every record that counts as a part lies inside them, in one of the
two slots or between them. "from" can be lower than the lowest slot that really holds a part, and "to" can be
higher than the highest one. That breaks no rule.

LOWEST is the number "from" on Solana, and on the others the smallest "block" in "txs".
HIGHEST is the number "to" on Solana, and on the others the largest "block" in "txs".

The order on the chain. The same block of the chain is always allowed:

  - "opening.block" is not higher than the block in the item ID
  - HIGHEST is not higher than the block in the item ID
  - no piece is higher than LOWEST

These are the numbers as they are written in the item ID, the closing and the index. If one of the three does
not hold, the answer is NOT VALID. Because of them nothing in an item is higher than the block in its ID.
```

## 9. Where a record sits: Solana

```text
Look at the top-level instructions of the transaction, in order. The first one whose data begins with the bytes
54 41 52 01 decides: its data is the record. If that data is no record by section 5, the transaction holds no
record, also when a later instruction would be one. If no instruction begins like that, there is no record.
It does not matter which program the instruction calls. Instructions that a program calls by itself do not count.
The signer of the record is the FEE PAYER of the transaction, its first account.
Only transactions that succeeded count, those whose "err" is null.

Asking a node (JSON-RPC, POST):

  getTransaction [ID, {"encoding":"base64","maxSupportedTransactionVersion":1,"commitment":"finalized"}]
      result.slot, result.meta.err, and result.transaction[0], which is the transaction in base64.
      result is null when the node does not have it.
  getBlock [slot, {"encoding":"base64","maxSupportedTransactionVersion":1,"commitment":"finalized",
                   "transactionDetails":"full","rewards":false}]
      result.transactions is a list, each as above without the slot.
      The errors -32007 and -32009 mean that this slot has no block, or that the node does not have it. When
      you read many slots, go on with the next one.
      The error -32015 is explained at the end of this section. Any other error tells you nothing about the
      slot, such as -32004 for a slot that the node does not have yet. Ask again a little later, or ask another
      node. If something is still missing at the end, the answer is NOT FOUND.
  getSignaturesForAddress [wallet, {"limit":1000,"commitment":"finalized","before":ID}]
      A list with "signature", "slot" and "err", newest first. Leave out "before" the first time, then give
      the last ID of the list you got, until the list is empty or older than you need. You can begin with the
      closing as "before", but not when a record you need may be in the slot of the closing: it can stand
      behind the closing there.

On a public node getBlock needs far fewer requests, because one block holds many pieces, while the history of a
wallet needs one more request for each piece. Two items of 1.2 and 2.5 MB took 16 requests together with getBlock.

Numbers inside a transaction are little-endian. A SHORT NUMBER has 1 to 3 bytes. Each byte gives 7 bits, the
lowest first, and its highest bit says that another byte follows. The value is at most 65,535, and it is
written with as few bytes as possible. There are two layouts.

  First byte is 129 (81 hex): version 1
     1   129
     3   number of signatures S, and two numbers you do not need
     4   mask
    32   a recent block hash
     1   number of instructions I
     1   number of accounts A
    32   for each account, A times. Account 0 is the fee payer.
     4   for each bit that is 1 in the mask
     4   for each instruction, I times: program (1, its place in the list of accounts), number of its accounts
         (1), length of its data (2)
         for each instruction, I times: its accounts, 1 byte each, then its data
    64   for each signature, S times. The first one is the transaction ID.
         A signature covers everything before the signatures.

  Any other first byte: the older layouts
         short number S, then S signatures of 64 bytes. The first one is the transaction ID.
         A signature covers everything from here to the end:
     1   128, version 0. In the oldest layout this byte is missing: the next byte is then below 128.
     3   three numbers you do not need
         short number A, then A accounts of 32 bytes. Account 0 is the fee payer.
    32   a recent block hash
         short number I, then for each instruction: program (1), short number and that many accounts of 1
         byte, short number and that many bytes of data
         only in version 0: a short number, and that many times 32 bytes, a short number and that many bytes,
         a short number and that many bytes

You cannot read a transaction with another version, one that ends too early, one with bytes left over, one with S
or A equal to 0, or one with an instruction whose program has a place outside the list of accounts. When one is
named to you, that is NOT FOUND. When you go through many, pass over it.

PROOF. The transaction ID is the fee payer's Ed25519 signature in base58, the first of the S signatures. Check it
with the 32 bytes of account 0 as the public key. Then every byte that it covers is proven, which is everything
except the signatures. You do not have to check the others. Do it in exactly this way. A is the public key, R
the first 32 bytes of the signature, S the last 32 bytes as a number, B the base point, L the order of the
group, M the bytes that the signature covers:

  1. In A and in R, the lowest 255 bits as a number are y, and the highest bit is the sign of x. y must be
     below 2^255 - 19, the point must be on the curve, and when x is 0 the sign must be 0.
  2. A and R must not have small order: 8 x A and 8 x R are not the neutral point.
  3. S must be below L.
  4. k = SHA-512(R, A, M) modulo L, with the 64 bytes of the hash as one number, lowest byte first.
     The equation  8 x S x B = 8 x R + 8 x k x A  must hold.

Every signature that is made as RFC 8032 says passes this check. Many libraries check the equation without the 8.
What they accept is right when 1, 2 and 3 hold as well. What they do not accept can still be right.
Solana itself checks without the 8 today. A proposal with the name SIMD-0376 would change that to these four
steps. On 1 January 2027 it was still under review. Whatever becomes of it, the four steps are the rule here.

Anyone can name a wallet in a transaction of their own, so the history of a wallet can hold transactions that
other people made. Those have another fee payer, and you pass over them.
When a block holds a transaction of a higher version than the number in your question, getBlock may answer with
the error -32015. You may give a higher number there, such as 255, and pass over the transactions that you cannot
read. Or ask for the same block with "transactionDetails":"signatures". Then result.signatures is a list with the
IDs of all its transactions, and you ask for the ones you need with getTransaction. The history of a wallet gives
you IDs too.
```

## 10. Where a record sits: EVM networks

```text
The record is the WHOLE data field ("input") of a transaction of type 0 or 2. A transaction of another type
holds no record. The signer is the sender. It does not matter who the receiver is, or whether there is one. It
is enough that the transaction is in the block of the chain that is named for it. You do not need a receipt,
and it does not matter whether it succeeded.

Asking a node (JSON-RPC, POST):

  eth_getTransactionByHash [ID]
      result.input, result.type, result.blockNumber and the other fields below, all in hex with "0x". A missing
      type is 0. Without a block number it is not on the chain yet. Pass over result.from. The sender comes
      from the signature.
  eth_getBlockByNumber [block in hex with "0x", true]
      result.transactions is a list of the same, each with its ID in "hash". Use it when the node no longer
      knows the ID and answers null. An answer with another block number than the named one is NOT FOUND.
  eth_getBlockByNumber ["finalized", false]
      result.number is the newest final block.

PROOF. Write the transaction again in Ethereum's RLP form. Its Keccak-256 hash must be the ID. Then work out
the sender from the signature. The names in the lists are the names of the fields in the JSON:

  Type 2:  ID      = keccak( 02, rlp[chainId, nonce, maxPriorityFeePerGas, maxFeePerGas, gas, to, value,
                     input, accessList, yParity, r, s] )
           signed  = keccak( 02, the same rlp list without the last three )
  Type 0:  ID      = keccak( rlp[nonce, gasPrice, gas, to, value, input, v, r, s] )
           v 35 or more:  chainId = (v - 35) / 2 rounded down, yParity = (v - 35) modulo 2,
                          signed  = keccak( rlp[nonce, gasPrice, gas, to, value, input, chainId, 0, 0] )
           v 27 or 28:    there is no chainId, yParity = v - 27,
                          signed  = keccak( rlp[nonce, gasPrice, gas, to, value, input] )
           Another v:     the proof is wrong.
  A number becomes its bytes, highest first, without zero bytes in front. 0 becomes no bytes at all. "to", "input"
  and everything in the access list are bytes, and zero bytes in front stay. "to" is null and becomes no bytes
  when there is no receiver. "accessList" is a list of {"address":...,"storageKeys":[...]}, and each one
  becomes [address, [key, key, ...]]. When a node leaves out "yParity" in type 2, "v" has the same value.
  When a node leaves out "accessList" or gives null for it, take an empty list.
  RLP:     A single byte below 80 (hex) stays as it is. Any other row of up to 55 bytes gets the byte 80 plus its
           length in front, so no bytes at all become 80. A longer row gets the byte B7 plus the number of bytes
           in its length, and then the length itself, highest byte first, without zero bytes in front.
           A list always gets its length in front, in the same way with C0 and F7 in place of 80 and B7. Its
           length is the one of everything inside it, already written in RLP.
  Sender:  the last 20 bytes of keccak(x, y), each 32 bytes, of the public key that ECDSA on secp256k1 gives
           back for (signed, r, s, yParity).
  The proof is wrong also when r is not from 1 to n - 1, or s is not from 1 to n / 2, where n is the order of
  secp256k1, or when yParity is not 0 or 1, or when there is a chainId that is not the one of the network in
  section 4. For evm-local there is none to compare with.

Compare the sender with an address in "writers" without upper and lower case.
```

## 11. Where a record sits: Bitcoin

```text
The record is one Ordinals entry in the FIRST INPUT of a transaction. All of this must hold, or the
transaction holds no record:

  - The first input has an empty signature script (scriptSig).
  - The witness of the first input has exactly three parts: a signature of 64 bytes, the script, and a control
    block of 33 bytes that begins with C0 or C1.
  - The script is exactly this, with nothing before, between or after:

      20 <key, 32 bytes>  AC              the key, and "check the signature"
      00 63                               the part that is never run
      03 6F7264                           "ord"
      01 01
      18 6170706C69636174696F6E2F6F637465742D73747265616D      "application/octet-stream"
      00
      <one or more pushes of 1 to 520 bytes>
      68

    A push is: one byte from 01 to 4B that is the length, or 4C and a length of 1 byte, or 4D and a length of
    2 bytes little-endian. Then the bytes themselves. No other form counts: not 4E, and not the short codes
    for small numbers. A longer form than needed is allowed.
    The bytes of all pushes together are the record. Writers keep it to at most 390,000 bytes, so "piece" is
    at most 389,975 on Bitcoin. A reader does not refuse a larger one.

The signer is the plain Taproot address of <key>, as in BIP-86. To work it out, with the operations of BIP-340
and BIP-341:

  t       = taggedhash("TapTweak", key), where taggedhash(name, x) = sha256(sha256(name), sha256(name), x)
  output  = the x coordinate of  lift_x(key) + t x G
  address = output in bech32m with witness version 1. It begins with "bc" on bitcoin, "tb" on
            bitcoin-testnet4 and "bcrt" on bitcoin-local.

The wallet that paid for the output that is spent does not matter.
It is enough that the transaction is in the block of the chain that is named for it.

Numbers in a transaction are little-endian. A COMPACT SIZE is one byte when the number is below 253. Else it is FD
and 2 bytes, FE and 4 bytes, or FF and 8 bytes, always the shortest form that the number fits in.

     4   version
     2   00 01, only when the transaction has a witness. Every transaction has at least one input, so a byte 00
         in this place can only be the beginning of this mark.
         compact size, then for each input: the ID of the transaction it spends from, 32 bytes in reverse
         order, the number of the output there (4), compact size and that many bytes of signature script,
         sequence (4)
         compact size, then for each output: value (8), compact size and that many bytes of script
         only with a witness, for each input: compact size, then that many parts, each one a compact size and
         that many bytes
     4   lock time

You cannot read a transaction that ends too early, has bytes left over or has a compact size in a longer form
than needed.

Asking a node:

  Bitcoin Core (JSON-RPC, POST):
    getblockhash [block]                       hash of that block of the chain
    getrawtransaction [ID, false, hash]        the transaction in hex. An error when it is not in that block.
    getrawtransaction [ID, false]              the same without a block, for the transactions in step 2 below
    getblockcount                              the number of the newest block
  An Esplora API (GET):
    /tx/<ID>/raw                               the bytes of the transaction
    /tx/<ID>/status                            "confirmed" and "block_height"
    /blocks/tip/height                         the number of the newest block
    /block-height/0                            the hash of the first block, for the check in section 4

PROOF. A Bitcoin transaction ID does not cover the witness, and the record is in the witness. So:

  1. Hash the transaction without its witness and without the 2 bytes 00 01 (twice SHA-256, then reverse) and
     compare with the ID.
  2. Fetch the transactions that its inputs spend from, and check their IDs in the same way. A Bitcoin node
     needs txindex=1 for this.
  3. leaf = taggedhash("TapLeaf", C0, length of the script as a Bitcoin compact size, script).
     inner key = the last 32 bytes of the control block.
     output = lift_x(inner key) + taggedhash("TapTweak", inner key, leaf) x G.
     The output that the first input spends must be 51 20 <x coordinate of output>, and the first byte of the
     control block is C1 when the y coordinate is odd, C0 when it is even.
  4. Check the Schnorr signature by <key> over the message of BIP-341 for a script spend, with the part that
     BIP-342 adds at its end: hash type 0, input 0, no annex, that leaf, key version 0, no code separator
     (FFFFFFFF). The message also covers the value and the script of every output that is spent. They are in the
     transactions from step 2.

lift_x finds no point when the 32 bytes are not the x coordinate of a point on the curve. When that happens with
<key> or with the inner key, the proof is wrong.

If the shape above is missing you have nothing to prove, because the node could have changed the witness. So the
answer is NOT FOUND.
```

## 12. Rebuilding, step by step

```text
"Read the transaction T in block N" means: get it from the node, read it, find its record and prove it
(sections 9 to 11). If something in that is missing or wrong, the answer is NOT FOUND, as section 2 says. A
transaction that you have not proven never counts, also when you go through many.

 1. Take the item ID apart. Check that your node is on that network. If it is not: NOT FOUND, use another
    node.
    Check that the block in the ID is final. If it is not, or if the node does not say: NOT FOUND. Everything
    else in the item is in that block or below it (section 8), so this one check is enough.

      Solana       The questions in section 9 ask for "finalized", so the node gives you nothing else.
      EVM          The newest final block from eth_getBlockByNumber ["finalized", false] must not be lower than
                   the block in the ID.
      Bitcoin      The number of the newest block must be at least 5 higher than the block in the ID. That makes
                   six blocks with the one that holds the closing.
      ...-local    Do not ask.

    On Ethereum, X Layer and Robinhood Chain a block is final after about 15 to 30 minutes. On Bitcoin six blocks
    take about an hour, and sometimes much longer. So a new item can be NOT FOUND for that long. Read it again
    later.

 2. Read the closing: the transaction and the block in the ID. Its kind must be 4 and its order number 0, and
    its content must keep section 8. If not: NOT VALID.

 3. "opening.block" must not be higher than the block in the ID. If it is: NOT VALID.
    Read the opening: the transaction and the block in "opening". All of this must hold, or the answer is
    NOT VALID:
      - its kind is 1, its order number is 0, and its content keeps section 6
      - both records have the same item number
      - the opening was signed by the first wallet in its own "writers", and the closing by that same wallet
      - "size" and "hash" are equal in both, and "pieces" is P
      - "index.count" is the number of parts from section 7
      - HIGHEST is not higher than the block in the ID

 4. Read the parts of the index.

    EVM networks and Bitcoin: part n is in transaction n of "txs". Read it. Kind 3, the item number, order
    number n, the signer (the first writer) and the length of part n must be right. If not: NOT VALID.
    Join the parts. If the hash is not "index.hash": NOT VALID.

    Solana: go through all transactions of the first writer in the slots "from" to "to", both included.
    Without a history for wallets, go through these slots with getBlock. A CANDIDATE for part n is a record
    whose transaction succeeded and is proven, that is in one of these slots and has kind 3, the item number,
    order number n below "index.count" and the first writer as signer. Its length does not matter here. Pass over
    records that miss one of these points.
    Check the signature before you count a candidate. Without that, a false node could hide the right one behind
    many others that nobody signed.
    A part can have several candidates. Candidates with the same content count once. Multiply the numbers of
    candidates of all parts. If that is more than 64, or a part has none: NOT FOUND. Else try every choice of
    one candidate for each part. The choice whose joined bytes have the hash "index.hash" is the index. If
    none has it: NOT FOUND.

    Then check the index as section 7 says, on every network. That is also where an index with the right hash and
    a wrong length is NOT VALID.

 5. Read the pieces. Piece n belongs at n x piece in the stored bytes. The length of piece n is "piece", or
    for the last one size - (P - 1) x piece.

    EVM networks and Bitcoin: piece n is in the transaction and the block that the index names. Read it. Kind
    2, the item number, order number n, the length of piece n and the signer (one of "writers") must be right.
    If not: NOT VALID.

    Solana: a CANDIDATE for piece n is a record whose transaction succeeded and is proven, that is in the slot
    that the index names for piece n, in a transaction whose ID begins with the 8 bytes that the index names
    for piece n, and has kind 2, the item number, order number n, one of "writers" as signer and exactly the
    length of piece n. Pass over records that miss one of these points. Here too the signature comes before the
    counting. Read the slots that the index names with getBlock, or go through the history of each writer. If a
    piece has no candidate: NOT FOUND.

 6. Check every block by itself. Block b is the stored bytes from b x 1,000,000, up to 1,000,000 of them.

    EVM networks and Bitcoin: if its hash is not the one in the index: NOT VALID.

    Solana: take all pieces that have at least one byte in this block, with their candidates from step 5.
    Candidates for the same piece with the same content count once. Multiply the numbers of candidates of
    these pieces. If that is more than 64: NOT FOUND. Else try every choice of one candidate for each of these
    pieces. The choice that gives the hash of this block is right. If none gives it: NOT FOUND, also when
    every piece had only one candidate.
    A piece can have bytes in two blocks. Each block chooses by itself, so the two can choose different
    candidates for it.

 7. Locked data: the hash of all stored bytes must be "hash". If not: NOT VALID. Else the item is VALID.
    Opening it is section 15.
    Public data with pack "none": the hash of all stored bytes must be "hash". If not: NOT VALID. Else the
    item is VALID.
    Public data with pack "zstd": section 13 says what is VALID, NOT VALID and NOT FOUND.

Why several candidates are possible on Solana: the first half of a transaction ID can be chosen by the signer.
So a writer can make two different records that look the same to the index, and one node may have both and
another one only one of them. Only the hash of the block knows which one is right. So a wrong hash of a block
on Solana is never NOT VALID by itself, because this node cannot know whether another record existed. VALID is
right on every node, because the bytes have the hash.

Honest writers never make a second candidate with other content. So almost always there is exactly one choice.

Before you make room for the data, look at "size" and "orig". They can be as large as the person who wrote the
item wants. 4 bytes of packed data can stand for 131,072 bytes, which is 32,768 times as much. Stop unpacking
when more than "orig" bytes come out. "from" and "to" can also be millions of slots apart. If the data is larger
than you want to read, or the search takes too long, the answer is NOT FOUND, and you say why.
```

## 13. Packed data

```text
"zstd" is Zstandard, RFC 8878. The stored bytes, or the data inside the lock (section 15), are exactly one FRAME.
You check it in two steps, because programs that unpack zstd do not agree about frames that are not perfect.

STEP 1, FROM THE OUTSIDE. Read the header of the frame and the 3 bytes in front of every block yourself. Never
leave this to a program that unpacks. Numbers are little-endian.

  4 bytes          28 B5 2F FD
  1 byte           descriptor D. Its five lowest bits are 0. They have the values 1 and 2 (dictionary),
                   4 (checksum), 8 (reserved) and 16 (unused).
                   S (single segment) is the bit with the value 32. F = D / 64, rounded down.
  1 byte           only when S is 0: window descriptor W, with E = W / 8 rounded down and M = W modulo 8.
                   The window is 2^(10 + E) x (8 + M) / 8 bytes.
  0, 1, 2, 4 or 8  content size. F = 0: no bytes when S is 0, and 1 byte when S is 1. F = 1: 2 bytes, and 256 is
  bytes            added to the number. F = 2: 4 bytes. F = 3: 8 bytes.
                   When S is 1, the window is the content size.
  then blocks      Each begins with 3 bytes that are one number H. The lowest bit of H is 1 for the last block.
                   The next two bits are the type. The rest, H / 8 rounded down, is the size Z.
                   Type 0: Z bytes follow. Type 1: 1 byte follows, and it stands for Z equal bytes. Type 2: Z
                   packed bytes follow. Type 3 is not allowed.

  All of this must hold:
    - nothing comes before the 4 bytes, and nothing after the last block. No second frame and no skippable one.
    - the frame is whole, up to the end of its last block
    - the five lowest bits of D are 0
    - the window is at most 8,388,608 bytes (8 MiB)
    - the content size, when there is one, is "orig"
    - Z is never above the window and never above 131,072. This holds for the types 0, 1 and 2.
  If not: NOT VALID. A checksum is not allowed because some programs check it and some do not. The hash in the
  opening already covers the data.

STEP 2, THE INSIDE. Unpack the frame with any program for RFC 8878. Stop when more than "orig" bytes come out.

    - Exactly "orig" bytes come out, and their hash is "hash": VALID. It does not matter whether your program is
      strict or not. Whoever has bytes with this hash has the right data.
    - Anything else, an error or other bytes: NOT FOUND, never NOT VALID. Some programs open frames that others
      refuse. zstd up to version 1.6.0 opens several kinds of damaged tables that newer versions refuse. So a
      failure of your program proves nothing about the others.

If you write items: do both steps yourself before you pay for anything. "zstd" on a command line writes a
checksum unless you add --no-check. "zstd -d --long=23" unpacks a right frame, but it does not do step 1.

Inside a lock both steps are the same, but there nothing changes the answer about the item (section 15): the
data opens or it does not.
```

## 14. Folders

```text
The original of type "folder" is one tar archive, in the form POSIX ustar with pax headers. A folder that
breaks one of these rules is BROKEN. The item stays VALID, but do not unpack it. Anyone can write a broken
folder, and when it is locked only the holder of the key can find out. So check every folder yourself before you
unpack it, and unpack only into a new, empty place.

The archive is a row of sectors of 512 bytes. Its length is a multiple of 512.

  - An entry is one header sector, then its data, filled up with bytes to a full sector. It does not matter
    which bytes fill it up.
  - After the last entry comes at least one sector of zero bytes, and nothing but zero bytes up to the end.
  - There is at least one entry and there are at most 1,000,000. Extra headers do not count.

A TEXT FIELD of a header is what comes before its first zero byte, or the whole field. It is UTF-8.
A NUMBER FIELD is a text field with spaces taken away in front and at the end. The rest is one or more digits
from 0 to 7, in base 8. So there is no sign, no empty number, and no number in base 256 as some programs write.

  Offset  Length  Field      What it must be
       0     100  name       text
     108       8  owner      number, 0
     116       8  group      number, 0
     124      12  size       number
     148       8  checksum   number: the sum of all 512 bytes of the header, each as 0 to 255, with 32 for
                             each of these 8 bytes
     156       1  type       text: "0" data, "5" folder, "x" extra header for the next entry. Nothing else,
                             not a zero byte either.
     257       6  magic      text: "ustar"
     263       2  version    text: "00"
     265      32  owner name empty
     297      32  group name empty
     345     155  prefix     text

  All other fields are ignored, also when they are not UTF-8. This table holds for every header, and so for an
  extra header too. Only the name and the prefix of an extra header are ignored.

  - The path of an entry is the prefix, a slash and the name, or only the name when the prefix is empty. The name
    is not empty, or the folder is broken. A prefix alone is no path.
  - An extra header (type "x") has 0 to 65,536 bytes of data. Directly after it comes an entry of type "0" or
    "5", and it is only for that one.
    Its data is a row of lines "length key=value" and a line feed, in UTF-8. "length" is the number of bytes
    of the whole line, in decimal digits without zeros in front. Only the keys "path" and "size" are allowed,
    each at most once, also when both times the same is written. "path" is not empty and has no zero byte.
    "size" is 1 to 16 decimal digits without sign and without zeros in front, so it is not 0.
    A value here WINS over the header of the entry. With "path", the name and the prefix in that header are
    ignored, also when they are empty or not UTF-8. With "size", the size in that header is ignored, but it must still
    be a number.
  - A folder has a path that ends with one slash, and the size 0. Take that slash away first. It counts for
    none of the rules below. The path of data does not end with a slash.
  - A path has at most 4,096 bytes. It has no backslash, no character below 32 and not the character 127, and
    does not begin with a letter from a-z or A-Z and a colon.
  - The LEVELS of a path are the names between its slashes: "a/b/c" has 3 levels. There are at most 64. Each name
    has 1 to 765 bytes and is not "." or "..". So a path does not begin with a slash, and there are never two
    slashes in a row. These limits also keep a program fast. Without them a small archive could keep the
    comparisons below busy for minutes.
  - No path is there twice, not as data twice, not as a folder twice, and not once as data and once as a
    folder. A folder that is only named inside a longer path is not an entry, so it may have one entry of its
    own, before or after.
  - No path goes through data: if "a" is data, "a/b" is not there, before or after.
  - For the last two rules two paths are the same when they are equal after these four steps, in this order:
    Unicode NFC, lower case, upper case, Unicode NFC. Upper and lower case are the full mappings of Unicode
    without the rules of a language. So "Read" and "READ" are the same, and so are the two ways to write an
    accent.
    The tables of Unicode 15.0 decide. A character that has no meaning there does not change. Do not use an
    older version. With a newer one your program can only find MORE paths to be the same, and only when they
    hold characters that came after 15.0. Then it says broken where another one says good. That is the safe
    side, and it never changes the answer about the item.
  - All paths together, with every folder that is only named inside a longer path, are at most 2,000,000. Paths
    that are the same after the four steps count once. So an archive with "A/x" and "a/y" is good. On Windows
    and most Macs both paths end up in the same folder when you unpack it, while Linux makes two folders.

A folder that keeps all these rules can still hold names that do harm on some computers. On Windows "NUL.txt" is
a device, and "a." is the same name as "a". A name such as "-rf" can look like an order to another program. If
your program unpacks folders, give such names another form on the disk and say that you did.
```

## 15. Locked data

```text
The person who saved it has a key of 32 bytes, usually written as 64 hex letters. The key is never on the
chain. Without it nobody can open the data. The name, the stored size, the time, the payer and the networks can
be read by everyone, while the type, the description, the original and its hash are inside the lock.

The answer of section 2 is about what is on the chain, so it is the same with and without the key. If
something in this section goes wrong, the item stays VALID. Say that it does not open: the key is wrong, or
the writer made it wrongly.

"n" in the field "lock" is 7 bytes in hex, the beginning of every nonce.

The stored bytes are CHUNKS. A chunk is exactly one block: 1,000,000 bytes, and the last one has what is left.
Each chunk is the output of AES-256-GCM: the locked bytes, then the whole tag of 16 bytes. All 128 bits of the
tag must be right. So a chunk of 1,000,000 bytes holds 999,984. The last chunk is always longer than 16 bytes.
An opening with another size is NOT VALID (section 6).

  key                  the 32 bytes
  nonce, 12 bytes      the 7 bytes of "n"
                       the number of the chunk from 0, as 4 bytes BIG-ENDIAN
                       1 byte: 01 for the last chunk, 00 for all others
  additional data      the 10 letters TAR-LOCK-1

If one chunk does not open, stop.

The opened chunks, joined, are:

  4 bytes              length N of the JSON, little-endian, at most 16,384
  N bytes              JSON in the form of section 3
  the data
  pad zero bytes       throw them away without looking at them. They hide the exact size.

  type   The real type, in the form of section 6, but never "locked"
  pack   "none" or "zstd"
  orig   Length of the original, at least 1
  hash   Hash of the original
  desc   Optional description, at most 1,500 bytes
  pad    Optional number of zero bytes at the end. Missing means 0.

"desc" and "pad" may be missing. The other four must be there. Fields you do not know are ignored.

The length of the data is everything minus 4, minus N, minus pad. It is at least 1. With pack "none" it is
"orig". With "zstd" it is smaller than "orig", and the data is unpacked as in section 13, with "orig" and "hash"
from this JSON. In the end the length must be "orig" and the hash must be "hash".
```

## 16. Who paid

```text
"payer" names the wallet that ordered the data. It is a claim until the payment proves it. That wallet
signed a payment on Solana with a memo that holds the hash of everything the person decided. This has its own
answer. It never changes the answer about the item. Speak of the payer only when the opening is proven, which
means that steps 1 to 3 of section 12 hold. Before that there is no answer about the payer at all.

  ORDER TEXT   JSON in the form of section 3, with these fields in exactly this order. Fields that are not in
               the opening are left out. All values are the ones from the opening.
                 item    the item number as 32 characters from 0-9 and a-f
                 size, hash, orig, pack, type, name, desc, tags, payer, by
                 links   each one as {"rel":...,"id":...}, in this order, without other fields
                 lock    as {"c":...,"v":...,"n":...}, in this order, without other fields
               "net", "writers", "piece", "paid" and fields you do not know are never in it.
  ORDER HASH   SHA-256 of the order text, as 64 characters from 0-9 and a-f
  MEMO         "TAR", one space, and the order hash. One payment can be for 1 to 10 items. Then their order
               hashes follow each other with one space between them. The memo is exactly that, with nothing
               before or after it. The same hash may be there more than once.

  PROVEN      All of this holds:
                - an item on a main network has a payment on "solana". An item on a test network may have one
                  on any of the four networks that begin with "solana".
                - the transaction in "paid" is in the slot that is named there, it succeeded, and its proof is
                  right (section 9)
                - its fee payer is "payer"
                - one of its top-level instructions calls the program
                  MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr, and the data of that instruction is exactly
                  such a memo and holds the order hash of this item
  NOT FOUND   The payment is not there, failed, is in another slot, cannot be read, or its proof is wrong. Try
              another node of that Solana network.
  NOT PROVEN  There is no "paid", or it is on the wrong network, or the payment is there and something else in
              the list does not hold.

The memo proves who ordered the item. It does not prove how much was paid, or to whom.
```

## 17. Links between items

```text
  version-of   This item is a new version of that one.
  batch-of     This item is one more part of a growing list that began with that one.
  copy-of      This is the same data as that one, saved once more by any wallet.

A link is a claim that anyone can write. Pass over a link with another "rel", with a network that is not in
section 4, or whose "id" is not an item ID by section 4. None of that changes the answer about the item.

A link can be proven only when both items pass steps 1 to 4 of section 12. "version-of" and "batch-of" are
proven when both items have a PROVEN payer and it is the same wallet. "copy-of" is proven when "size", "hash",
"pack", the hashes of all blocks and, for locked data, the "n" of the lock are the same in both.

In every other case the link is not proven, also when the other item was NOT FOUND.

The time of a version is the time of its payment: "blockTime" in the answer of getTransaction. The same order
can be written again later as one more copy, so the time of the copy says little.

Copies of one item on several networks need no link. Two item IDs lead to the same stored bytes when "size" and
the hashes of all blocks are the same in both. They are copies of the same item when the item number is the same
too. Never go by the item number alone, because anyone can write it into another item.
```

## 18. What is proven

```text
If the answer is VALID, the data is exactly what the owner of the first writer's wallet closed under this item
ID. This holds even if the node lies, because the ID fixes the closing, the closing fixes the opening and the
index, and the index fixes every block.

What you have from the node alone is in section 2. A full node of your own settles it. Many nodes
forget old transactions. For old items you may need a node that keeps the whole history, an archive.

"net" in the opening proves which network the writer meant. Without it only a chain ID in an EVM transaction
proves the network. A transaction of Solana or Bitcoin does not name one, so there you have the word of the node.

Nothing here proves that "name", "desc", "tags" and "by" are true, or who the owner of a wallet is.
```

## 19. Outside standards

```text
Where one of these texts, or a newer version of it, says something else than this text, this text counts.

  SHA-256, SHA-512       FIPS 180-4
  UTF-8                  RFC 3629
  JSON                   RFC 8259, made stricter in section 3
  Base64                 RFC 4648, section 4
  Base58                 The alphabet 123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz. The bytes
                         are one big number, highest byte first, written in base 58. Each zero byte in front
                         is written as one "1". Leading "1" are never left out or added, so every row of bytes
                         has exactly one text.
  JSON-RPC               JSON-RPC 2.0, sent with HTTP POST
  Ed25519                RFC 8032, with the check in section 9
  Solana, version 1      SIMD-0385. What you need of it is in section 9.
  Keccak-256             Keccak with a rate of 1088 bits, an output of 256 bits and the padding that begins
                         with the byte 01. It is NOT SHA3-256 of FIPS 202, which pads with 06. The hash of
                         nothing is c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470.
  RLP                    Ethereum Yellow Paper, appendix B
  EVM transactions       EIP-155 (chain ID in v), EIP-2718 and EIP-1559 (type 2), EIP-2930 (access list)
  secp256k1              SEC 2, version 2. The public key from a signature: SEC 1, version 2, section 4.1.6
  Bitcoin transactions   BIP-141 and BIP-144
  Taproot                BIP-340 (Schnorr), BIP-341, BIP-342, BIP-86 (plain address), BIP-350 (bech32m)
  Zstandard              RFC 8878, with the two steps in section 13
  AES-256-GCM            FIPS 197 and NIST SP 800-38D, tag of 16 bytes
  tar                    IEEE Std 1003.1 (POSIX), ustar and pax interchange format, made stricter in
                         section 14
  Unicode                Version 15.0, see section 14. NFC: Unicode Standard Annex 15. Upper and lower case: The
                         Unicode Standard, section 3.13
```

## 20. Testing your program with the examples

```text
The examples come with the TAR program, under the name "vectors.txt". The SHA-256 of that whole
text is a7a65395554261491a8786a41b09224dd3aaf215f054d1ecd21b5f8485a6e740. Compare it first, and you know that
you have the right examples.

The examples have parts with a name in square brackets. In a part, each line is a name, the first colon with a
space after it, and the value. Lines without a colon and a space are explanations. Bytes are lowercase hex. "-"
stands for no bytes at all, so no value is ever empty. A number in curly brackets stands for that many zero
bytes: aa{1000}bb is the byte AA, 1,000 zero bytes, and the byte BB. JSON is written exactly as it is, on one
line. Every fault that is named is the only one in its example.
Some transactions here are longer than their network takes. This keeps the examples short.

Transactions:

  [data]           The rule that makes the original of the first items, its hash and the item number.
  [who paid]       A payment: order text, order hash, memo, slot, and the whole transaction ("raw").
  [item on ...]    One small item on each kind of network, with every transaction in detail: "opening",
                   "piece 0", "piece 1", "piece 2", "index" and "closing". Each has a block, an ID and "raw". On
                   Bitcoin "spends" and "spends raw" are the transaction that its first input spends from. "id"
                   is the item ID.
  [chain ...]      All other transactions of that network. The name of a line is "transaction", the block, and
                   "ok" or "failed". The value is the ID and the raw bytes, with a space between them. On
                   Bitcoin, lines that begin with "spent" are transactions that an input spends from. Some
                   bytes do not fit their ID. That is a node that lies, so give them out for the ID in the line.

Questions with their answers:

  [case ...]       "id" is the item ID. "without" is the ID of a transaction that your node does not have, only
                   in this case. "final" is the number of the newest final block of the network in the ID, only
                   in this case. Without that line every block is final. "key" is a key for locked data.
                   "answer" is VALID, NOT VALID or NOT FOUND (section 2).
                   "sha256" is the hash of the original, for locked data after it was opened.
                   "opens" is yes or no: whether the locked data opens with this key (section 15).
                   "payer" is PROVEN, NOT PROVEN or NOT FOUND (section 16).
                   "link" is proven or not proven, for the first link (section 17).
                   "folder" is good or broken (section 14).
                   "why" says what the case is about.

Write a small stand-in for a node of each network that answers from [who paid], [item on ...] and [chain ...]
together. On solana-local it answers getTransaction, getBlock and getSignaturesForAddress (a wallet has the
transactions where it is the fee payer), on EVM networks eth_chainId, eth_getTransactionByHash and
eth_getBlockByNumber, also for "finalized", on Bitcoin getblockhash (any 64 characters that tell which block it
is, and for block 0 of bitcoin-testnet4 the one from section 4), getrawtransaction and getblockcount, which is 5
more than "final".

Rules that need no chain:

  [openings that are right], [openings that are NOT VALID]     section 6, on solana-local
  [contents that are NOT VALID]                                the same, as bytes
  [closings that are right], [closings that are NOT VALID]     section 8, without comparing with an opening
  [long closings]                                              the limit of section 8
  [wallets], [item IDs]                                        section 4
  [bytes that are not a record]                                section 5
  [payments that count]                                        the first point of PROVEN in section 16
  [signatures]                                                 the check in section 9
  [packed]                                                     section 13
  [frames]                                                     section 13. "either" means that programs do not
                                                               agree about it. Yours says VALID or NOT FOUND.
                                                               Both are right.
  [folders]                                                    section 14. After "either", a program with the
                                                               tables of Unicode 15.0 says good, and one with
                                                               newer tables may say broken. An archive with more
                                                               than 1,000,000 entries or 2,000,000 paths is too
                                                               large for an example.
  [insides that open], [insides that do not open]              section 15, what the opened chunks hold
  [long insides]                                               the limit for the JSON in section 15
  [locked], [locked, with its size hidden], [locked, two chunks]     section 15

Then change one byte in the "raw" of an opening, a piece, an index or a closing in [item on ...]. Your program must
say NOT FOUND every time. Whoever turns a changed "raw" of an EVM network back into an answer of a node has to
refuse one that is not in the exact form of RLP in section 10, such as a byte 00 for the number 0. A node can also
give things that nothing in this text checks, such as "from" on an EVM network or a second signature on Solana. A
change there changes no answer.
```
