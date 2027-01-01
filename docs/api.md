# The API of tar.fun

Every app and every agent can save and read data through this API without an account. TAR takes the data, gives one price for all networks, and writes the data after a payment in SOL on Solana.

| | |
|---|---|
| Address | `https://api.tar.fun/v1` |
| Format | JSON in UTF-8, for servers, scripts and agents. Browsers allow it on tar.fun only. |
| Coin amounts | Exact text with every digit, such as `"0.00214"` |
| Dollars | Text for display, or `null` without a live price |
| Times | ISO 8601 in UTC |

Names, descriptions, tags and links come from users, so show them as plain text.

## For agents

An agent needs a Solana wallet that it can sign with. These are all the calls it makes.

1. `POST /uploads` with the size, a name and the media type. Keep `id` and `key` from the answer.
2. `PUT /uploads/{id}/parts/{n}` for every part of 8,000,000 bytes, then `POST /uploads/{id}/done`.
3. `GET /uploads/{id}` until `state` is `ready`.
4. `POST /checkouts` with the networks and the wallet. `most` in the answer is the highest amount that can be spent.
5. `POST /checkouts/{id}/payment`, then check the transaction in the answer as described under "Getting a price and paying", sign it and send it to Solana.
6. `GET /checkouts/{id}` until `state` is `done` or `expired`. Every run with the state `saved` holds the full ID of its copy.

SOL that is not spent comes back to the wallet that paid. Coins of another network that are left over go to an address that you name, as described under "Unused coins of another network". Data is public on every network and permanent on a main network, so an agent should ask its user before it saves anything private. To practice, use `solana-devnet` in `networks`, which is paid in SOL as well and costs very little.

Reading needs no wallet. `GET /items/{number}` returns the item with `dataUrl`, and that address returns the original bytes.

## Sending the data

Create an upload, then send the bytes in parts of 8,000,000. The first part is 0, and the last one can be shorter.

```sh
API=https://api.tar.fun/v1
printf 'hello world' > hello.txt
SUM=$(shasum -a 256 hello.txt | cut -d' ' -f1)

curl -s $API/uploads \
  -H 'content-type: application/json' \
  -d '{"bytes":"11","name":"Hello","type":"text/plain"}'

# put the id and the key from the answer here
ID=
KEY=

curl -X PUT $API/uploads/$ID/parts/0 \
  -H "authorization: Bearer $KEY" \
  -H "x-tar-sha256: $SUM" \
  -H 'content-type: application/octet-stream' \
  --data-binary @hello.txt

# the hash of all bytes together
curl -s $API/uploads/$ID/done \
  -H "authorization: Bearer $KEY" \
  -H 'content-type: application/json' \
  -d "{\"sha256\":\"$SUM\"}"

# ask until the state is "ready"
curl -s $API/uploads/$ID
```

| Field | What to send |
|---|---|
| `bytes` | The size, as text |
| `name` | 1 to 200 bytes, public |
| `type` | A media type such as `video/mp4`, or `folder` for a folder packed in the ustar layout, or `locked` for locked data |
| `description` | Optional, up to 1,500 bytes |
| `tags` | Optional, up to 8 of 30 bytes |
| `by` | Optional public name, up to 60 bytes |
| `versionOf` | Optional, the number of the older item |
| `lock` | For locked data, `{"cipher":"A256GCM","version":1,"noncePrefix":"14 hex letters"}` |

After a dropped connection, `GET /uploads/{id}` lists the parts that arrived in `partsReceived`. Lock data on your own device, as described in [FORMAT.md](../FORMAT.md), and leave the key there.

## Getting a price and paying

One checkout covers up to 10 items on any number of networks, once every upload is ready.

```sh
WALLET=   # the Solana wallet that pays

curl -s $API/checkouts \
  -H 'content-type: application/json' \
  -d '{
    "items": [{"upload":"'$ID'","key":"'$KEY'"}],
    "networks": ["solana","xlayer"],
    "payer": "'$WALLET'",
    "refundTo": "'$WALLET'",
    "payWith": "sol"
  }'

# put the id of the checkout here
CHECKOUT=

# the transaction to sign
curl -s -X POST $API/checkouts/$CHECKOUT/payment
```

Show the person `networkCost`, `bridgeCost`, `fee`, `buffer` and `most` before they sign. The transaction is base64 and holds one transfer of `most` to `payTo`, a fee limit, and a memo with the hash of the order. Check all three before you sign, and only sign orders that you made yourself. `refundTo` has to equal `payer`.

To add a copy of a saved item, use `{"copyOf":"item number"}` in `items`.

The names of the networks are `solana`, `xlayer`, `bnb`, `robinhood`, `ethereum` and `bitcoin`. The test networks are `solana-devnet`, `solana-testnet`, `xlayer-testnet`, `bnb-testnet`, `robinhood-testnet`, `ethereum-sepolia` and `bitcoin-testnet4`. `GET /config` says which of them are open.

## Following a save

`GET /checkouts/{id}` returns the current state, and `GET /checkouts/{id}/events` streams it as server-sent events.

| State | Meaning |
|---|---|
| `waiting-for-payment` | The price holds until `goodUntil`. |
| `short` | Too little arrived. Request a new payment for the rest, which is in `stillNeeded`. |
| `running` | `runs` has one entry per network, with `pieces` and `piecesDone`. |
| `done` | Every network has finished. `refunded` holds what returned. |
| `expired` | Unpaid, or refunded. |

One network can be saved while another is still running. Each run lists its items, and `id` is the full ID of a saved copy.

After 30 days above the limit, a run has `choices`. The wallet that paid signs the text `TAR {checkout} {network} {choice}`, and you send `run`, `choice` and `signature` to `POST /checkouts/{id}/choice`.

## Unused coins of another network

TAR buys the coins of the other networks for you. When some of them are left at the end, the run has `unused` with the amount, and its state is `needs-address`. Name an address of your own on that network, and the coins go there.

Send `network`, `address`, `time` and `signature` to `POST /checkouts/{id}/refund-address`. The signature is base64, made by the wallet that paid, over exactly these five lines:

```
TAR refund address
Order: {id}
Network: {network}
Address: {address}
Time: {time}
```

`time` is now, such as `2027-01-01T12:00:00Z`. The state then goes to `sending` and `sent`, and `tx` names the transaction. An amount that is smaller than the cost of sending it is `too-small`.

## Reading what is saved

| Ask | You get |
|---|---|
| `GET /items` | The list, newest first. Search with `q` and filter with `network`, `wallet` or `type`, which can be a first part such as `video/`. |
| `GET /items/{number}` | One item with its hash, its copies and `dataUrl` |
| `GET /items/{number}/transactions?network=` | The transactions of one copy, in order |
| `GET /recent` | The newest saves |
| `GET /stats` | Items, bytes, transactions and networks so far |
| `GET /config` | The networks, their state and the limits |
| `GET /rates` | The numbers behind a price |
| `GET /coins` | Coins that pay for storage |
| `GET /coins/{address}` | One coin, its goal and its market |
| `GET /coins/{address}/candles?interval=` | Its price over time, in `1m`, `5m`, `15m`, `1h`, `4h` or `1d` |

Lists come in pages, and sending `next` as `cursor` gets the following one.

`dataUrl` returns the original bytes, takes a range header and has the hash as its etag. Locked data arrives locked and opens on your own device. To read straight from a network without this API, use `tarfun read` from this repository.

## Estimating a price

`GET /rates` has one card per network. The number of pieces is the size divided by `contentBytes`, rounded up.

```ts
type Card = {
  contentBytes: number, fixed: string, perFullPiece: string, perByte: string,
  coinUsd: string | null, bridgeFixedUsd: string, bridgePercent: number
}

// dollars for one item, before the buffer. null without a live price
export function price(r: Card, bytes: number) {
  if (r.coinUsd === null) return null
  const pieces = Math.ceil(bytes / r.contentBytes)
  const empty = pieces * r.contentBytes - bytes
  const coins = +r.fixed + pieces * +r.perFullPiece - empty * +r.perByte
  const network = coins * +r.coinUsd
  return network * 1.02 + +r.bridgeFixedUsd + network * r.bridgePercent / 100
}
```

## Errors and limits

```json
{ "error": { "code": "slow-down", "message": "Too many requests came from your connection, so try again in a moment.", "retryAfterSeconds": 2 } }
```

You can show `message` as it is. On status 429 or 503, wait `retryAfterSeconds` and try again. Unknown fields are refused.

| | |
|---|---|
| Requests | 600 a minute, and 90 a minute for searches |
| New uploads | 200 an hour, of which 30 or up to 50 GB can wait for payment |
| Parts | 8 at the same time |
| Checkouts | 200 an hour |
| Unpaid data | Deleted after 2 hours, or after 24 hours above 200 MB |

Limits count per internet connection, and you can ask for more at contact@tar.fun.
