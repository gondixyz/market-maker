# Command line guide

How to run the bot from the command line, what the tasks file holds, and how each strategy decides.

## Before you start

- Use a **dedicated wallet** holding only the WETH you are willing to have bid with. A filled bid
  is a real purchase.
- Let Seaport spend that WETH once (this one sends a transaction):

  ```bash
  MARKET_MAKER_PRIVATE_KEY=0x... bun start approve 3
  ```

## Run

```bash
bun install
cp tasks.example.json tasks.json   # edit it
MARKET_MAKER_PRIVATE_KEY=0x... bun start run tasks.json
```

A fork's own order book rarely holds realistic prices. Set `MARKET_MAKER_PRICE_API_URL` to another
lending GraphQL endpoint, such as production's `https://api2.gondi.xyz/lending/graphql`, and the bot
reads market prices from there: the floor, the best competing bid, the cheapest competing listing
and ETH's USD price. Its own bids, listings, holdings and sales still come from `GONDI_API_URL`, so
it trades on the fork at production's prices. Collections are matched by slug.

To test over more market than a run lasts, record a stretch of it and replay it faster:

```sh
MARKET_MAKER_PRICE_API_URL=https://api2.gondi.xyz/lending/graphql \
  bun start record-prices tasks.json history.json 7
MARKET_MAKER_PRICE_REPLAY_FILE=history.json bun start run tasks.json
```

`record-prices` samples each collection's floor every 15 minutes over the last 7 days. The API keeps
a top bid only per day, so each sample's best bid is its floor times that day's top bid over that
day's floor. The run then reads its prices from the file instead, on a clock 168 times faster than
the wall clock (`MARKET_MAKER_PRICE_REPLAY_SPEED`) that stood at the first sample when the file was
recorded, so a week plays in an hour and starts over. Every process replaying the file reads the
same moment. ETH's USD price stays at the recording's.

`Ctrl+C` cancels every bid the run placed before exiting. Listings stay live until they expire:
cancelling a listing costs a transaction, so the bot never does it (see Listings below).
`bun start cancel-all tasks.json` cancels the bids for a run that is no longer alive (it crashed, was
killed, or the machine slept). It does not stop a run that is still going, which bids again on its
next round: stop that one with `Ctrl+C`. GONDI and OpenSea refuse to cancel a bid in its first
minutes; either command cancels the rest, fails naming that bid and when it can be cancelled, and is
run again from then. A task that halts on a fill or a floor move withdraws such a bid itself, on the
first round after it can.

Set `MARKET_MAKER_RPC_URL` to your own Ethereum RPC endpoint for reliable balance reads. Instead of
`MARKET_MAKER_PRIVATE_KEY`, `MARKET_MAKER_PRIVATE_KEY_FILE` can name a file holding the key, such as
a mounted secret; set exactly one of them.

`SIGTERM` (what `docker stop` and process managers send) cancels the bids too, like `Ctrl+C`.

### Against a local fork

To try a strategy before it touches real funds, run the bot against a local fork of Ethereum (for
example Anvil's `anvil --fork-url <rpc>`) and a GONDI API serving that fork:

| Variable                | Points the bot at                                                                 |
| ----------------------- | --------------------------------------------------------------------------------- |
| `MARKET_MAKER_CHAIN_ID` | The fork's chain id (Anvil's default is `31337`). Unset, the bot runs on mainnet. |
| `MARKET_MAKER_RPC_URL`  | The fork's RPC endpoint; required with `MARKET_MAKER_CHAIN_ID`.                   |
| `GONDI_URL`             | The API the `gondi` SDK signs in to and publishes and cancels orders through.     |
| `GONDI_API_URL`         | The lending GraphQL endpoint market data is read from (`<api>/lending/graphql`).  |

The bot trades on Ethereum only, so it refuses any other network's chain id, such as HyperEVM's or
Robinhood Chain's, and a task whose collection is on another network fails with a message that names
it. The `gondi` SDK knows one local chain id, `ANVIL_CHAIN_ID` (`31337` unless set), and reads that
chain's GONDI contract addresses from `GONDI_*` variables (see the SDK). WETH, Seaport and its
conduits keep their mainnet addresses on a mainnet fork.

```bash
MARKET_MAKER_CHAIN_ID=31337 MARKET_MAKER_RPC_URL=http://localhost:8545 \
GONDI_URL=http://localhost:4000 GONDI_API_URL=http://localhost:4000/lending/graphql \
MARKET_MAKER_PRIVATE_KEY=0x... bun start run tasks.json
```

## Tasks file

| Field                               | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `exposureLimit`                     | The most, in ETH, all live bids may commit together; a collection's GONDI and OpenSea collection bids and its trait bids count once (see "OpenSea bids" and "Trait bids").                                                                                                                                                                                                                                                                                                                                                                       |
| `resaleLimit`                       | The most, in ETH, the `resaleBid` offers may commit together, apart from `exposureLimit` (needed with any `resaleBid`).                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `pollSeconds`                       | How often every task is re-checked (at least 5). Orders are refreshed at least two intervals before they expire, so they never lapse between rounds.                                                                                                                                                                                                                                                                                                                                                                                             |
| `lossLimits`                        | `{ "dailyUsd", "weeklyUsd", "perCollection", "since" }`: stop bidding once the loss reaches a cap (optional; see "Loss limits" below).                                                                                                                                                                                                                                                                                                                                                                                                           |
| `wrapEth`                           | `{ "keepEth": "0.05" }`: wrap ETH into WETH when the bids are short of it, keeping that much ETH for gas (optional; see "Wrapping ETH" below).                                                                                                                                                                                                                                                                                                                                                                                                   |
| `tasks[].enabled`                   | `false` keeps the task in the file without running it: it places nothing, and bids it left stay up until they expire or are cancelled (default `true`).                                                                                                                                                                                                                                                                                                                                                                                          |
| `tasks[].kind`                      | `collectionBid` (a bid any item of the collection can fill), `traitBid` (a bid any item with one trait can fill, see "Trait bids" below) or `listing` (below).                                                                                                                                                                                                                                                                                                                                                                                   |
| `tasks[].venue`                     | `collectionBid` only: `gondi` (the default) or `opensea` (see "OpenSea bids" below). A `traitBid` is posted on GONDI.                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `tasks[].collection`                | The collection's slug, as in its GONDI or OpenSea URL.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `tasks[].trait`                     | `traitBid` only: `{ "type": "Background", "value": "Blue" }`, the trait as the collection's metadata names it, matched exactly.                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `tasks[].tokenId`                   | `listing` only: the item's token id, as a string; leave it out to list every item of the collection the wallet holds.                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `tasks[].pricing`                   | `{ "mode": "fixed", "price": "1.5" }`, `{ "mode": "floor", "percent": 90 }`, `{ "mode": "floor", "steps": 1 }` (that many price steps under the floor: 1 is the highest bid still below the cheapest listing), `{ "mode": "outbid", "steps": 1 }` (best competing collection bid plus that many price steps), or `{ "mode": "outbid", "percent": 0.5 }` (that bid plus 0.5%, rounded up onto the price step and at least one step above it); or `{ "mode": "level", "level": 5 }` (the fifth highest competing price, see "OpenSea bids" below). |
| `tasks[].minPrice` / `maxPrice`     | Hard limits in ETH; the bid never leaves them.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `tasks[].quantity`                  | How many items the bid may buy (default 1).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `tasks[].expirationMinutes`         | Bid lifetime; refreshed before it ends (default 60, at least 10).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `tasks[].haltOnFloorMovePercent`    | Stop the task when the floor moves this much from where it started.                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `tasks[].maxFloorPercent`           | Never bid above this share of the floor, and do not bid without a floor (optional).                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `tasks[].maxItems`                  | Keep bidding after a fill while the wallet holds fewer than this many items the bid can fill with: of the collection, or with the trait (optional).                                                                                                                                                                                                                                                                                                                                                                                              |
| `tasks[].maxCollectionItems`        | `traitBid` only: bid only while the wallet holds fewer than this many items of the collection, with the trait or not; needs `maxItems` (optional; see "Trait bids" below).                                                                                                                                                                                                                                                                                                                                                                       |
| `tasks[].maxCollectionFloorPercent` | `traitBid` only: never bid above this share of the collection's floor, and do not bid without one (optional; see "Trait bids" below).                                                                                                                                                                                                                                                                                                                                                                                                            |
| `tasks[].maxHeldValue`              | Keep bidding after a fill while the items held, valued at the floor, plus the live bid stay within this many ETH (optional).                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `tasks[].ladder`                    | `{ "offers": 5, "spacing": "0.02" }` keeps that many offers live, the others on the multiples of `spacing` ETH from one spacing below the top one; `{ "offers": 6, "gapLevels": 5 }` puts them on consecutive levels of the price grid instead; `wallItems` keeps the lower ones up at `maxItems`, `wallOnly` never places the top one (optional, at most 10; see "Ladders" below).                                                                                                                                                              |
| `tasks[].resaleBid`                 | `{ "marginPercent": 2 }`: while the task would wait on `maxItems`, `maxHeldValue` or `exposureLimit`, keep one offer up that the collection's `bidExit` can resell at once at that margin (optional; see "Resale bids" below).                                                                                                                                                                                                                                                                                                                   |
| `tasks[].reference`                 | `{ "halfLifeHours": 24, "belowPercent": 2 }`: never bid above 2% under the 24-hour moving average of the floor (optional; see "Smoothed prices" below).                                                                                                                                                                                                                                                                                                                                                                                          |
| `tasks[].behindGondi`               | `{ "percent": 1 }`: when the best competing bid is on GONDI, bid at least 1% and one price step under it (optional; see "Sitting behind GONDI" below).                                                                                                                                                                                                                                                                                                                                                                                           |

Without `maxItems`, a task stops for good once its bids have bought `quantity` items; a partly
filled bid keeps bidding for what it has left. With `maxItems`, a fill does not stop it: the task
withdraws its bid while the wallet holds `maxItems` items of the collection (`maxItemsHeld`) and bids
again when one leaves, for example when a listing sells. `maxHeldValue` works the same way by value:
the bid buys only as many items as fit under the cap beside what the wallet holds at the floor, and
is withdrawn (`maxHeldValue`) while not even one does. With both set, the tighter one wins. It
pauses, withdrawing its bid, while its price cannot be backed by the wallet's balance, Seaport
allowance or the exposure limit, and resumes when it can.

### Ladders

A bid task keeps one offer. With `ladder`, it keeps `offers` of them, to show the wallet at several
price levels of the book:

```json
"ladder": { "offers": 4, "spacing": "0.02" }
```

The top offer sits at the price `pricing` sets, as without a ladder. The others sit on the multiples
of `spacing` from at least one spacing below it, rounded down onto the marketplace's price step, and
none goes under `minPrice`: a top of 2.013 with that ladder bids 2.013, 1.98, 1.96 and 1.94, so the
wallet never holds the top two prices of the book by itself. Since the lower offers
stay on the same multiples while the top moves within one spacing, such a move replaces only the top
offer.

To fill the book on consecutive price levels instead, give `gapLevels` in place of `spacing`:

```json
"ladder": { "offers": 6, "gapLevels": 5 }
```

The lower offers then sit one grid level apart (GONDI's bid step: 0.0001 below 0.1, 0.001 from 0.1,
0.01 from 1), the highest of them on a multiple of `gapLevels` levels at least `gapLevels` levels
under the top: a top of 0.41 with that ladder bids 0.41, 0.405, 0.404, 0.403, 0.402 and 0.401. The
lower offers stay put while the top moves within those `gapLevels` levels, so such a move replaces
only the top offer. Each offer buys what the task still wants (`quantity`, after `maxItems` and `maxHeldValue`).

A ladder normally withdraws with the rest of the task once the wallet holds `maxItems`. With
`"wallItems": 1` (beside `spacing` or `gapLevels`), it keeps its lower offers up there instead, as a
wall, and withdraws only the top one, the one sellers fill. The wall buys at most `wallItems` items
past `maxItems`, then withdraws too. While it is up, and until a sale brings the wallet back to `maxItems`, the task keeps no
`resaleBid` offer, unless the wall itself cannot be paid for. Several
lower offers can still fill in one round, before the next one counts what the wallet holds, so the
wallet can briefly hold more than `maxItems + wallItems`; its WETH, `exposureLimit` and `lossLimits`
still bound it.

With `"wallOnly": true` as well, the task never places its top offer and keeps only the lower ones,
below `maxItems` as at it. That leaves the best bid to the same collection's task on another venue,
such as a GONDI task beside an OpenSea one, while this one shows only the wall. Its balance and
`exposureLimit` checks then price its highest lower offer.

The offers share the top offer's WETH: the balance, allowance and `exposureLimit` checks count the
task as its top offer alone. That is what lets a ladder sit in a book on the WETH of one bid, and it
has a cost: several offers can fill within one round, before the next one counts what the wallet
holds, so a ladder can buy up to `offers` × `quantity` items before `quantity`, `maxItems` or
`maxHeldValue` stops it. Each fill spends WETH, so an offer the balance no longer covers simply fails
to fill.

### Resale bids

A task that holds its `maxItems`, or waits on `maxHeldValue`, `exposureLimit` or a loss cap of
`lossLimits`, withdraws its bids.
With `resaleBid`, it keeps one offer for one item up instead, priced so the collection's `bidExit`
can sell the item again at once at a profit:

```json
"resaleBid": { "marginPercent": 2 }
```

The price is what selling into the best other wallet's collection bid pays (GONDI or OpenSea, its
royalties and fees taken out, as `bidExit` reads it), less the sale's gas at the current price,
divided by 1 + `marginPercent`% (default 2), rounded down onto the price step, kept one step under
the floor and within `maxPrice`. A seller takes the highest bid, so the offer only fills when it
beats every other bid on its own venue while the best bid elsewhere pays more: a GONDI offer priced
off a higher OpenSea bid, for example. So a task keeps no resale offer while the best other bid is
on its own venue; a task on the other venue keeps it instead, which is why a collection's GONDI and
OpenSea bid tasks both take `resaleBid`. Once it fills, `bidExit` sells the item at once, as it does
any item worth more than it cost.

The offer counts against the file's `resaleLimit` rather than `exposureLimit`, and the file needs a
listing with `bidExit` on the collection. It counts there for as long as it is live, even once the
price has moved and the marketplace does not take its cancel yet (a restart forgets which offers
were resale ones, so until then such an offer counts against `exposureLimit`). A collection keeps
one resale offer however many bid tasks it has, and none while the wallet holds more than when the
offer went up, or more than `maxItems` (an item a resale offer bought is not sold yet; a restart
keeps only the `maxItems` check), once its `bidExit` has tried its `maxPerDay` sales today, while
gas is over `bidExit`'s `maxGasGwei`, on a crossed book, or at a loss cap the bot could not measure
this round (a loss cap it measured does not stop it, since the offer only buys what sells again at a
profit). The desktop app ignores `bidExit`, so it keeps no resale offers either.

### Loss limits

`lossLimits` stops bidding by itself once the bot has lost too much, on the whole wallet, on one
collection, or both:

```json
"lossLimits": { "dailyUsd": 3000, "weeklyUsd": 10000, "since": "2026-11-04T00:00:00Z" }
```

```json
"lossLimits": {
  "perCollection": {
    "dailyFloorPercent": 1,
    "weeklyFloorPercent": 3,
    "minDailyEth": "0.01",
    "minWeeklyEth": "0.03"
  },
  "since": "2026-11-04T00:00:00Z"
}
```

`dailyUsd` and `weeklyUsd` cap the wallet's loss in USD and stop every bid task. `perCollection`
caps each collection's own loss at a percent of that collection's floor, in ETH, and stops only that
collection's bid tasks, so one item held underwater does not stop the bids on every other
collection. Its optional `minDailyEth` and `minWeeklyEth` set the least each cap may be, so a cheap
collection gets a larger share of its floor than an expensive one: above, a 0.4 ETH collection may
lose 0.01 ETH a day (2.5%), a 6 ETH one 0.06 ETH (1%). Set any of the three; at least one is needed.

Each round, before the bids, the bot measures its loss from the wallet's sales history on the
public API, with nothing stored locally, so a restart neither forgets it nor counts it twice:

Each window counts only what was lost during it, against what each item was worth when the window
started: what the wallet paid for it, if it bought it during the window, else the collection's floor
at the window's start (the highest it read from an hour before to an hour after, so one dust sale
at midnight cannot hide a loss) net of fees, but never more than it paid.

- **Realized:** each sale in the window, net of the collection's required royalties and GONDI's sale
  fee, minus that starting worth.
- **Unrealized:** each item it still holds, valued at today's floor net of the same royalties and
  fee, minus that starting worth. A held item only ever adds loss: one worth more counts as zero,
  since the floor may be the bot's own listing.

A held item with a trait the tasks file names, in a `traitBid` or a listing's `traits`, is valued at
that trait's floor instead: the cheapest listing of another wallet's item with it, the highest with
several traits, and never less than the collection's floor. So an item bought for its trait does not
count as a loss for costing more than the collection's floor. No history of a trait's floor is
kept, so its worth when a window started assumes the trait moved with the collection since: a fall
of the trait alone counts only for an item bought in that window, or once the item sells under it.
While nothing else with the trait is listed, or its floor cannot be read, the item is valued at the
collection's floor. After a restart, the sale of an item sold before it is measured from the
collection's floor too. The caps stay a percent of the collection's floor.

So an item bought last week and underwater since adds nothing to today unless the floor falls
further, and a loss carried from yesterday does not stop today's bids. When the floor at a window's
start cannot be read, the item counts against what it paid, the whole loss, rather than less.

The windows are the UTC day and the ISO week (from Monday 00:00 UTC). The wallet's total is
converted to USD at the current ETH price; a collection's loss stays in ETH and its caps are its
floor that round times each percent, or the minimum when that is larger, so they follow the floor. `since` starts the ledger: trades
before it never count, and neither does the sale of an item bought before it. Once either of the
wallet's losses reaches its cap, every bid task withdraws its bids and waits (`lossLimit`); once
either of a collection's does, its bid tasks do. A collection with a loss but no floor is held to
the minimums, or counts as at a cap without them. Listings keep running either way; bidding resumes when the window
rolls over and the loss is back under both caps. When the sales, a floor or the ETH price
cannot be read, the bot stops bidding the same way rather than bid blind, unless a round measured
the loss within the last two minutes: it then keeps bidding on that loss and logs that the read
failed, so a dropped connection does not withdraw every bid. The loss is logged every round. The first round reads the sales since `since` in full, later ones only from an hour before the
latest sale already read, so only a restart pays for a `since` far in the past.

### Wrapping ETH

A listing sells for ETH, but bids spend WETH, so after a sale the bids can be left short of WETH.
`wrapEth` lets the bot wrap the ETH back by itself:

```json
"wrapEth": { "keepEth": "0.05" }
```

Each round, after the loss and before the bids, the bot reads the wallet's ETH and WETH. When the
WETH is under `exposureLimit`, it wraps the ETH over `keepEth` (up to what reaches `exposureLimit`)
and waits for that transaction to be mined, so the round's bids already see the WETH. `keepEth` must be
above 0, since the wrap itself needs ETH for gas. A wrap under
0.01 ETH is skipped, as its gas would cost more than it adds. Each wrap, and each one that fails, is
logged; a failed wrap leaves the bids waiting on the WETH they lack until a later round wraps.
While the wallet has a transaction sent but not yet mined, such as a wrap that timed out, no round
wraps again, so a slow wrap is never doubled. The desktop app ignores `wrapEth`.

The bot sends a transaction on its own only with `wrapEth` in the file, or a listing's `bidExit`
(see "Selling into other bids"); a listing's `openSeaListing` and `loanOffer` only sign. Without `wrapEth`, wrap by hand (this sends a transaction):

```bash
MARKET_MAKER_PRIVATE_KEY=0x... bun start wrap 1.5
```

### Swapping USDC into WETH

`swap-usdc` turns the wallet's USDC into WETH for the bids, on Uniswap's 0.05% USDC/WETH pool.
Without `send` it only prints the quote and the least WETH it would accept; with `send` it swaps,
approving the router for exactly that amount of USDC first when needed (up to two transactions):

```bash
MARKET_MAKER_PRIVATE_KEY=0x... bun start swap-usdc 4000
MARKET_MAKER_PRIVATE_KEY=0x... bun start swap-usdc 4000 send
```

The least it accepts is what GONDI's ETH price says the USDC is worth, less 1%, so a pool pushed
against the swap cannot lower it: it refuses a quote under that, and the swap reverts if it would
pay less. It also refuses while gas is over 30 gwei.

## Listings

A `listing` task sells one ERC-721 item for ETH:

```json
{
  "id": "pudgy-3950",
  "kind": "listing",
  "collection": "pudgypenguins",
  "tokenId": "3950",
  "pricing": { "mode": "undercut", "amount": "0.01" },
  "minPrice": "2.2",
  "maxPrice": "3",
  "expirationMinutes": 5
}
```

| Field                   | Meaning                                                                                                                                                                                                                                                           |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tokenId`               | The item to sell, which the bot wallet must hold. Leave it out to list every item of the collection the wallet holds (below).                                                                                                                                     |
| `pricing`               | `{ "mode": "fixed", "price": "2.5" }`, `{ "mode": "floor", "percent": 105 }` (a share of the cheapest other listing in the collection), or `{ "mode": "undercut", "amount": "0.01" }` (that listing minus that many ETH; `maxPrice` when nothing else is listed). |
| `minPrice` / `maxPrice` | Hard limits in ETH; the item is never listed outside them. `minPrice` must be above 0.                                                                                                                                                                            |
| `expirationMinutes`     | Listing lifetime; listed again before it ends (default and minimum 5).                                                                                                                                                                                            |
| `decay`                 | `{ "percent": 5, "everyHours": 6 }` lowers the `pricing` price 5% every 6 hours the bot has been listing the item, down to `minPrice` (optional; see "Lowering the price over time" below).                                                                       |
| `bidExit`               | Without `tokenId` only: also sell held items into the best collection bid on GONDI or OpenSea, with a transaction (optional; see "Selling into other bids" below).                                                                                                |
| `openSeaListing`        | Without `tokenId` only: also list held items on OpenSea, above their GONDI price, with no transaction (optional; see "Listing on OpenSea too" below).                                                                                                             |
| `traits`                | Without `tokenId` only: `[{ "type": "Eyes", "value": "Zombie" }]` lists each held item with one of these traits against the other listings of its trait, not the collection (optional; see "Trait bids" below).                                                   |
| `loanOffer`             | Without `tokenId` only: also offer a loan against each listed item, so a buyer can buy it now and pay later, with no transaction (optional; see "Loans against listed items" below).                                                                              |
| `aboveCost`             | `{ "marginPercent": 0 }`: never list an item for less than it cost plus that margin, once royalties and fees are paid; needs `lossLimits` (optional; see "Never selling at a loss" below).                                                                        |
| `rebuyAfterSale`        | `{ "cooldownMinutes": 360, "marginPercent": 2 }`: after each sale, keep the collection's bids under what it brought in, net of fees, less 2%; needs `lossLimits` (optional; see "Not buying back dearer" below).                                                  |
| `reference`             | `{ "halfLifeHours": 24, "maxBelowPercent": 1 }`: never list more than 1% under the 24-hour moving average of the cheapest other listing (optional; see "Smoothed prices" below).                                                                                  |
| `behindGondi`           | `{ "percent": 1 }`: when the cheapest other listing is on GONDI, list at least 1% above it (optional; see "Sitting behind GONDI" below).                                                                                                                          |

Let Seaport move the collection's items once (this one sends a transaction). For a collection
whose transfers are restricted to an approved operator (ERC721-C), this approves the Seaport
conduit GONDI lists it through instead:

```bash
MARKET_MAKER_PRIVATE_KEY=0x... bun start approve-nft pudgypenguins
```

In the desktop app, pick the collection in Settings' collection approval card instead; it asks
nothing when the collection is already approved.

A GONDI listing can only be cancelled on-chain, so the bot never cancels one. To go lower it lists again at
the new price and lets the older, dearer listing expire: a buyer takes the cheapest. It never goes
higher on its own: while a cheaper listing of yours is live, the task waits (`needsOnChainCancel`)
until that listing expires or you cancel it. Keep `expirationMinutes` short so that wait stays short.
Required collection royalties are added to the listing as fees. The task stops for good when the
item sells, and waits while the wallet does not hold the item or Seaport is not approved.

### Lowering the price over time

`decay` lowers what a listing asks the longer it goes unsold, down to `minPrice`:

```json
{
  "id": "pudgy-3950",
  "kind": "listing",
  "collection": "pudgypenguins",
  "tokenId": "3950",
  "pricing": { "mode": "fixed", "price": "3" },
  "minPrice": "2.2",
  "maxPrice": "3",
  "decay": { "percent": 5, "everyHours": 6 }
}
```

This lists at 3 ETH, then at 2.85 after 6 hours, 2.7 after 12, and so on until 2.2. The drop is a
share of what `pricing` asks at the moment, capped at `maxPrice`, so it works with every mode: with
`{ "mode": "floor", "percent": 110 }` it starts 10% above the cheapest other listing and follows
that listing as it moves. The price only changes once per step, so each step is one new listing, and
the dearer one expires as usual.

The clock lives in the bot's memory. It starts when the run first finds the item held: when the bot
starts, or when an inventory listing picks up an item later. Stopping the bot resets it, so the next
run lists at the full price again (it waits on `needsOnChainCancel` until the cheaper listing it
left expires).

### Never selling at a loss

`aboveCost` keeps a listing at or above what the item cost:

```json
"aboveCost": { "marginPercent": 0 }
```

The least the item lists at is its cost plus `marginPercent`, grossed up for the royalties and fees
a sale pays, so a sale there at least breaks even. The listing still follows `pricing` and `decay`
whenever they ask more. This can lift it over `maxPrice`. The cost is the item's latest buy in the
fills `lossLimits` reads, so it needs `lossLimits`, and an item bought before `lossLimits.since`, or
received some other way, lists without that floor. An item the market has fallen below is held
rather than sold, and keeps counting against `maxItems` and the loss caps at the floor.

### Not buying back dearer

A buyer can take a listing and sell the same item straight back into the collection's bid, which
the bot's outbid rule keeps just over the market. `rebuyAfterSale` keeps every bid on the
collection under what each sale brought in, for a while after it:

```json
"rebuyAfterSale": { "cooldownMinutes": 360, "marginPercent": 2 }
```

For `cooldownMinutes` (default 360) after each sale of an item the bot bought, by its listing, its
OpenSea listing or `bidExit`, every bid task on the collection bids at most the sale's price, net of
the collection's royalties and fees, less `marginPercent` (default 2); a task whose `minPrice`
leaves no price under that waits on `rebuyCooldown`. So a buyer who sells the item straight back
leaves the bot that margin. The sales are the fills `lossLimits` reads, so it needs `lossLimits`,
and a restart keeps the cooldown, unlike `bidExit`'s `rebuyCooldownMinutes`.

### Smoothed prices

A task's `pricing` follows the market at once: a bid one step under the floor moves up the moment
the floor does. `reference` keeps a smoothed price beside it, an exponential moving average that
moves half way to a new price every `halfLifeHours` (default 24), and holds the task back from it:

```json
"reference": { "halfLifeHours": 24, "belowPercent": 2 }
```

- On a bid, the floor is averaged, and the bid never goes above `belowPercent` (default 2) under the
  average. A floor that jumps no longer pulls the bid up with it, and in a calm market the bid sits
  at least that far under the floor.
- On a listing, the cheapest other listing is averaged, and the listing never goes more than
  `maxBelowPercent` (default 1) under the average, so a sudden dip does not pull it down with it.
  With `traits`, each trait's cheapest other listing gets an average of its own, and an item is held
  to the highest among the collection's and those of the traits it has.

The average is seeded when the task first runs from the collection's floor over three half-lives,
read hourly from GONDI's price history, so a restart picks it up where it was. A trait's average,
for a trait bid or a listing's `traits`, and a price replay, which have no history, start at the
first price a round reads instead (for `traits`, once the wallet holds an item with it), so a
restart during a dip in a trait starts that average at the dip. A trait bid with
`maxCollectionFloorPercent` averages the collection's floor too, which has a history, and stays
`belowPercent` under the lower of the two averages, so a restart after a jump does not let it follow
the jump.

### Sitting behind GONDI

`behindGondi` keeps the task from being the first order a GONDI taker hits when the best price
already sits on GONDI's own book:

```json
"behindGondi": { "percent": 1 }
```

- On a bid, when the best competing bid is a GONDI bid, the bid stays at least `percent` and one
  price step under it. A best bid on OpenSea or elsewhere leaves the bid as `pricing` sets it.
- On a listing, when the cheapest other listing is a GONDI listing, the listing stays at least
  `percent` above it.

### Listing everything the wallet holds

Without `tokenId`, the task lists every item of the collection the wallet holds, each on its own and
by the same rules. It never stops: a sold item drops out, and an item the wallet receives (bought by
a bid task, or by hand) is listed from the round GONDI has indexed it, usually within a minute. One
`approve-nft` covers every item of the collection.

Next to a bid task with `maxItems`, this makes the bot a market maker: the bid buys up to `maxItems`
items, the listing sells them, and the bid buys again as they sell.

```json
[
  {
    "id": "pudgy-buy",
    "kind": "collectionBid",
    "collection": "pudgypenguins",
    "pricing": { "mode": "outbid", "steps": 1 },
    "minPrice": "2",
    "maxPrice": "2.3",
    "maxItems": 2
  },
  {
    "id": "pudgy-sell",
    "kind": "listing",
    "collection": "pudgypenguins",
    "pricing": { "mode": "undercut", "amount": "0.01" },
    "minPrice": "2.5",
    "maxPrice": "3"
  }
]
```

The bid never pays more than its `maxPrice` and the listing never sells under its `minPrice`, so each
round trip keeps at least the difference, less royalties and fees. The bot warns at start when a
listing's `minPrice` is not above the `maxPrice` of a bid on the same collection.

### Selling into other bids

A listing waits for a buyer. When the floor falls while the bot holds items, `bidExit` lets an
inventory listing (no `tokenId`) sell into the best collection bid of another wallet instead, on
GONDI or on OpenSea, which takes one transaction per item:

```json
"bidExit": {
  "afterHours": 6,
  "maxLossPercent": 1,
  "maxPerDay": 2,
  "maxGasGwei": 30,
  "rebuyCooldownMinutes": 60
}
```

Each round, before listing, the task reads the best collection bid anyone else makes on GONDI's own
book and, with `OPENSEA_API_KEY`, on OpenSea, and takes the one that pays the seller most: its price
minus the royalties and fees a sale into it pays (on GONDI, the collection's required royalties and
GONDI's sale fee). From that it takes the gas of the sale at the current price. For each held item
it sells:

- at once, when that pays at least what the item cost (a profit), or more with `minProfit` (below);
- once the item has been held `afterHours` (default 6), when it loses at most `maxLossPercent`
  (default 1) of what the item cost (a stop loss), and only while the collection's bids can buy no
  more: every bid task on the collection is halted (disabled, filled, or stopped by a floor move),
  holds its `maxItems`, or waits on `maxHeldValue` or `lossLimits` (or keeps a resale offer in place
  of that wait), or there is none. A wait on
  balance, allowance or `exposureLimit` passes, so it does not count. While a bid can still buy,
  the item is only listed or sold at a profit. Set `maxLossPercent` to 0 to never
  sell at a loss, such as for a collection the bot holds one item of.

`"minProfit": { "percent": 2, "hours": 72 }` asks for more at first: for the first `hours` an item is
held (default 72), it sells into a bid only when that pays `percent` (default 2) over what it cost,
royalties, fees and gas taken out. The stop loss waits for those hours too. After them the rules
above apply as they are, so an item no buyer took can still leave at its cost. An item a `resaleBid`
offer bought is left out, as that offer already priced its own margin in; a restart forgets which
item that was, and holds it to `minProfit` like any other.

It holds instead while one of the wallet's own bids on the collection is at or above the proceeds,
which would buy the item back for more than it sold for. That counts the bid a task waiting on
`maxItems` or `maxHeldValue` would place again once the sale makes room, not only the live ones, so
a stop loss in practice fires only once bidding has stopped (halted, or `lossLimits` reached), or
into an offer above the bot's own price. It never sells under the listing's
`minPrice`, more than one item a round, more than `maxPerDay` (default 2) times a UTC day (a failed
try counts too, so a sale that keeps reverting cannot spend gas all day), while gas costs more than
`maxGasGwei` (default 30), or while the wallet has a transaction unmined. Nor does it sell an item
listed at the price of one of the task's `traits`, worth more than a collection bid pays. What an
item cost and when it was bought come from the fills `lossLimits` reads, so `bidExit` needs `lossLimits`; an item
bought before its `since` is only listed. Before sending, the bot estimates the sale's gas again and
sends nothing when the most its gas could cost would leave less than the decision allowed; a sale
OpenSea builds is also checked to be the one asked for (one item of the collection, for WETH, paid
to the wallet, asking nothing more than WETH fees). The daily count is kept in memory, so a restart
starts it again. Each sale, and each one that fails, is logged; an item whose sale fails is listed
as usual. The desktop app ignores `bidExit`.

A sale into a collection bid usually leaves that bid up for its other items, and the bot's bids
would otherwise top it the next round, so whoever bought the item could sell it straight back to
the bot for more than the bot got. For `rebuyCooldownMinutes` (default 60) after a sale, every bid
task on the collection, on either venue, its resale offer included, bids under
what the sale brought in once its gas was paid; a task whose `minPrice` leaves no price under that
waits on `rebuyCooldown`. `0` turns this off. The cooldown is kept in memory, so a restart lifts
it.

A sale into a GONDI bid moves the item through the operator listings use, so the `approve-nft` of
"Listings" covers it. A sale into an OpenSea offer moves it through OpenSea's conduit, which the
wallet lets move the collection's items once (this sends a transaction):

```bash
MARKET_MAKER_PRIVATE_KEY=0x... bun start approve-nft pudgypenguins opensea
```

The loss caps value a sale with GONDI's sale fee and the collection's required royalties wherever
it happened, so a sale into an OpenSea offer counts with GONDI's fee rather than OpenSea's.

### Listing on OpenSea too

With `OPENSEA_API_KEY`, `openSeaListing` lists each item an inventory listing (no `tokenId`) holds
on OpenSea as well, for more buyers, at a price above its GONDI listing, so GONDI stays the cheaper
place to buy it:

```json
"openSeaListing": { "markupPercent": 3, "coverFees": true, "expirationMinutes": 60 }
```

Each round, after listing on GONDI, the task reads the wallet's OpenSea listings of the collection
and, for each item, lists it at its cheapest live GONDI listing plus `markupPercent` (default 3,
up to 100), rounded up to 0.0001 ETH. That is what an OpenSea buyer pays; the wallet receives it
less the collection's required OpenSea fees, which include the royalties a collection enforces
there. Where those take more than the markup leaves, `coverFees` (on by default) raises the price
until a sale on OpenSea pays the wallet what one on GONDI does, each net of its own fees: an item
listed for 2 ETH on GONDI, where a sale pays 0.5%, goes up for 2.175 ETH on OpenSea when that takes
8.5%. A royalty GONDI requires too is paid on both, so it adds nothing. With `"coverFees": false`
the price is the markup alone, for a collection that sells on OpenSea only. The task keeps an OpenSea listing at that price, lists again
before it expires (it lasts its own `expirationMinutes`, default 60 and at least 15, as cancelling
it costs nothing, so it needs no short life), and when the GONDI price
moves, lists at the new price and cancels the older one. Once the item sold anywhere, left the
wallet, or has no live GONDI listing, its OpenSea listings are cancelled. Listing and cancelling
are signatures, not transactions: the listings are made on OpenSea's SignedZone, which OpenSea
cancels without one, but not within about five minutes of listing, so an older listing can stay
up a few rounds. The bot manages every ETH listing the wallet has on
OpenSea for the collection, including ones made on OpenSea's site, which sit on the same zone: a
held item's other listings are cancelled once OpenSea takes it. Only listings outside the
SignedZone, or for another currency, are left alone. Each listing, cancel and failure is logged; a failure on OpenSea leaves the
GONDI listings as they are.

Seaport moves the item through OpenSea's conduit, so the wallet lets it move the collection's items
once, with the `approve-nft <collection> opensea` of "Selling into other bids"; until then each
OpenSea listing fails with that hint.

### Loans against listed items

`loanOffer` offers a loan against each item an inventory listing (no `tokenId`) lists, so a buyer
can buy it with GONDI's buy now, pay later: the loan pays most of the price, the buyer pays the
rest, and the item is the loan's collateral. If the buyer repays, the wallet earns the interest;
if not, the item comes back to the wallet, which keeps what the buyer paid.

```json
"loanOffer": { "principalPercent": 90, "aprPercent": 1, "originationFeePercent": 0.25, "durationDays": 3 }
```

| Field                   | Meaning                                                                                                                               |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `principalPercent`      | The loan, as a share of the item's GONDI listing price (default 90, up to 100).                                                       |
| `aprPercent`            | The loan's APR (default 1).                                                                                                           |
| `originationFeePercent` | A fee taken from the principal as the loan starts, as a share of it (default 0.25, up to 10): the buyer pays that much more up front. |
| `durationDays`          | How long the buyer has to repay: 3 (the default), 5, 7, 10, 15, 20, 45 or a multiple of 30, the durations GONDI takes.                |
| `expirationMinutes`     | Offer lifetime; signed again before it ends (default and minimum 10).                                                                 |

On a short loan the fee, not the APR, is most of what the wallet earns: 0.25% over 3 days is about a
30% effective APR, while 1% APR over 3 days is under 0.01% of the principal. Other lenders' offers
on these collections lend about 85 to 92% of the floor at 1% APR and no fee, for 3 to 7 days, so
an offer is picked mostly for lending more of the price than theirs.

Each round, after listing on GONDI, the task reads the wallet's loan offers on the collection and,
for each item, keeps one WETH offer for a single loan against it, at `principalPercent` of its
cheapest live GONDI listing, at most the listing's `minPrice`, rounded down to 0.01 WETH. When the listing price moves, or the offer
nears its expiration, it signs a new offer and hides the old one. Once the item sold, left the
wallet, or has no live GONDI listing, its offers are hidden. A GONDI loan offer cancels only
on-chain, so hiding only takes it off GONDI's site: its signature still lends until it expires,
which is why offers last 10 minutes. In that window whoever holds the item next, say the bidder a
`bidExit` sold it to, could still borrow against it. That is why the loan never exceeds `minPrice`:
the item never leaves the wallet for less, so nobody can borrow more than they paid for it and
walk away with the difference. Each offer, hide, wait and failure is logged; a failure
leaves the GONDI listings as they are, and `cancel-all` hides every offer.

An offer needs the WETH for its loan, and GONDI's loan contract allowed to pull it, or the item
waits without one. Loans do not count against `exposureLimit`: a loan only starts as the item it
lends against is bought from the wallet, which is paid the price in the same transaction. Let the
loan contract spend WETH once (this one sends a transaction):

```bash
MARKET_MAKER_PRIVATE_KEY=0x... bun start approve-loans 5
```

A default is not collected by the bot: once a loan is past due, liquidate it on GONDI's site to
take the item back. The desktop app and `backtest` ignore `loanOffer`.

### Backtest fills

`backtest` fills the bot's listing from a recorded sale that took a listing at or above its price.
Its `strict` fills count a buyer within 2% of the floor as one who would have taken the bot's
listing, the cheapest; `loose` counts one within 10%. A listing under the floor reaches as much
further as it sits under it, for the floor sweepers it draws: 8% under the floor, `strict` counts
a buyer up to 10% over it.

A sale only fills the bot's orders on the marketplace it happened on: a GONDI sale its GONDI bids
and listings, an OpenSea sale its OpenSea bids and `openSeaListing`s, at their marked up price. A
sale on any other marketplace fills nothing. Each sale pays the fees of its own marketplace, so
`record-prices` records both; with `OPENSEA_API_KEY` it reads OpenSea's, and without it estimates
them as 1% plus the royalties GONDI requires, which is low for a collection whose royalties only
OpenSea enforces. A history recorded before sales had a marketplace has to be recorded again.

`bidExit` and `resaleBid` sell into the recorded best bid, taken as an OpenSea offer. There is only
one best bid ratio a day, scaled to the floor, so bids that came and went within the day are
missing, and gas counts as free. Treat the profit as a way to compare two task files over the same
history, not as a forecast.

## Trait bids

A `traitBid` bids on the items of a collection with one trait, on GONDI:

```json
{
  "id": "blue-background",
  "kind": "traitBid",
  "collection": "pudgypenguins",
  "trait": { "type": "Background", "value": "Blue" },
  "pricing": { "mode": "outbid", "steps": 1 },
  "minPrice": "2",
  "maxPrice": "2.4",
  "quantity": 2
}
```

It works as a collection bid does, with three things read for the trait:

- **Competing bids** are the other bids on that trait, the OpenSea trait offers GONDI indexes
  included, and the collection's collection bids: whoever holds an item with the trait can sell it
  into either, so `outbid` prices above the best of both and `level` joins the levels of both.
- **The floor** is the cheapest listing of an item with the trait, for `floor` pricing,
  `maxFloorPercent`, `haltOnFloorMovePercent`, `maxHeldValue` and the crossed-book check, read to
  the gwei. When that listing is in a currency other than ETH or WETH there is no floor, and
  whatever needs one waits, as it does with nothing listed.
- **Items held** are the wallet's items with the trait, for `maxItems` and `maxHeldValue`. They are
  read from GONDI's index, which trails a purchase by up to a minute, so any item of the collection
  the wallet holds on-chain but the index does not show yet counts as one with the trait: a fill
  stops the task at once, and an unrelated purchase only makes it bid less for that minute.

Trait bids share the collection's WETH with its collection bids and with each other: against
`exposureLimit`, a collection's GONDI and OpenSea collection bids and its trait bids count as the
largest of them. They stop on their own counts, though: a trait bid's `maxItems` counts the items
with its trait, so after the collection bid buys an item without it, the trait bid still bids, and
several can fill within one round. The wallet's WETH is what stops a second buy, since each bid
checks its own price against the balance, so fund the wallet for as many items as it may buy.

Many trait bids on one collection would each buy up to their own `maxItems`. `maxCollectionItems`
bounds them together: once the wallet holds that many items of the collection, with the trait or
not, the trait bid is withdrawn (`maxItemsHeld`) until one leaves. Bids already live can still all
fill before the task next looks, so the wallet's WETH remains the hard limit.

`maxFloorPercent` measures the trait's own cheapest listing, which for a common trait can be one
overpriced item. When the trait sells at the collection's price, set `maxCollectionFloorPercent` too,
so nobody can draw the bid above what the item sells for by bidding on the trait.

A round advances the trait bids of one collection at once. With trait bids on more than four
collections, the collections take turns, four a round, so that a long file does not slow the other
tasks: with twelve, each is looked at every third round. A trait bid is refreshed early enough to
last until its next turn; give it an `expirationMinutes` of 60 to be safe. A loss cap, a collection
floor that fell 1% or more since the last turn, or a cooldown that puts the ceiling under a live bid,
withdraws or reprices it on the next round without waiting for its turn. The floor is read between
turns by the collection's own `collectionBid`, so put one before its trait bids.

An item bought for its trait is worth that trait's price, not the collection's floor, so an
inventory listing takes the same traits to sell it at that price:

```json
{
  "id": "bayc-sell",
  "kind": "listing",
  "collection": "boredapeyachtclub",
  "pricing": { "mode": "floor", "percent": 99.5 },
  "minPrice": "5.2",
  "maxPrice": "12",
  "traits": [{ "type": "Eyes", "value": "Zombie" }]
}
```

Each held item with one of `traits` is priced against the cheapest listing of another wallet's
item with that trait, in ETH or WETH, rather than the collection's cheapest; with several, against
the trait whose cheapest is highest. An item without them, and a trait listed under the
collection's floor, leave the collection's floor. When none of the item's traits has another
listing, its price is unknown rather than the collection's floor: the listing waits (`noPrice`),
or asks `maxPrice` with `undercut`, and a live listing stays as it is, since a lower one could not
be taken back. `minPrice` and `maxPrice` still bound the price, though a `reference` can lift it over
`maxPrice`. Only the traits of items the wallet holds are read, so a long list costs little until the
bot buys one. `bidExit` leaves an item priced by a trait alone: a collection bid pays the same for
any item, so the item waits for a buyer of the trait.

Name traits that sell often and have several listings. An item is priced from the highest of its
traits' cheapest listings, so one overpriced listing of a rarely listed trait would price it out.

The trait is looked up by name on every round, so a typo fails the task (`unknown trait
Background: Blu`) while the other tasks run. A trait bid takes one trait; trait offers on OpenSea
and bids on a single item come later. A backtest skips trait bids and names them, since a recorded
sale does not say its item's traits.

## OpenSea bids

A collection bid can be posted on OpenSea instead, as a WETH collection offer, for example to keep
the bot's name in OpenSea's offer list without leading it:

```json
{
  "id": "bayc-opensea",
  "kind": "collectionBid",
  "venue": "opensea",
  "collection": "boredapeyachtclub",
  "pricing": { "mode": "level", "level": 5 },
  "minPrice": "4",
  "maxPrice": "5.5",
  "maxItems": 1,
  "expirationMinutes": 30
}
```

`{ "mode": "level", "level": 5 }` bids the fifth highest price anyone else offers on OpenSea, one
level per distinct price, so four better prices sit above it; it waits (`noPrice`) while fewer than
five exist. It is still a real offer that fills if the levels above it are taken or withdrawn before
the next round reprices it, so it counts against `exposureLimit` like any bid. An OpenSea and a GONDI
collection bid on the same collection share their WETH there: the pair counts as the larger of the
two, since `maxItems` counts what the wallet holds of the collection and a fill on either venue
stops both on the next round. Both can still fill within one round, before that count, so the pair
can buy one item more than `maxItems` while committing only one bid's WETH. OpenSea refuses an
offer the wallet's WETH does not cover. The other bid pricing modes work on OpenSea too, against its
best offer.

Bids on both venues sit on one price grid, which steps by the price: 0.0001 WETH below 0.1, 0.001
from 0.1 and 0.01 from 1. GONDI and OpenSea both refuse a bid off it, so a bid price is rounded down
onto it, and a price step in `pricing`, `behindGondi` or `resaleBid` is the step at that price.

GONDI bids take `level` too. There the levels come from GONDI's collection bid book, which also
lists the OpenSea offers GONDI indexes, each at its own price; the bot
reads it 20 bids at a time until it holds that many distinct prices, and at most 500 bids, so a
level deeper than those hold waits (`noPrice`) rather than bid higher.

It needs:

- An OpenSea API key (https://docs.opensea.io/reference/api-keys): `OPENSEA_API_KEY` in the
  environment of the command line, or saved in the desktop app's OpenSea API key card. Without it
  OpenSea tasks fail each round and the rest run on. A round reads OpenSea twice per OpenSea task,
  and a reprice posts once and cancels once, so keep `pollSeconds` within the key's rate limits.
- `maxItems`: once an offer fills, OpenSea stops listing it, so the bot cannot count its fills and
  stops buying only when the wallet holds `maxItems` items of the collection.
- OpenSea's conduit allowed to spend the WETH, since OpenSea offers pay through it, not through
  Seaport directly (this one sends a transaction):

  ```bash
  MARKET_MAKER_PRIVATE_KEY=0x... bun start approve-opensea 5
  ```

  or, in the desktop app, the WETH allowance card with OpenSea selected.

Offers are cancelled off-chain through OpenSea, with a signature and no transaction. OpenSea refuses
that for an offer under about five minutes old, so a task keeps a new offer up for its first five and
a half minutes, even at a stale price, rather than post another beside it, and a task that waits
withdraws it once that time is up. OpenSea bids run on mainnet only.

The name buyers see on the offers is the wallet's OpenSea profile. Set it on opensea.io, or from the
command line, which signs in to opensea.io as the wallet (accepting OpenSea's terms, as signing in
on the site does) and claims the username; the display name, the username unless given, takes
letters, digits, `_` and `-`:

```bash
MARKET_MAKER_PRIVATE_KEY=0x... bun start opensea-profile <username> [display-name]
```

OpenSea has no public API for profiles, so this replays the calls opensea.io makes and may break
when the site changes. A wallet keeps the first username it claims; running it again only changes
the display name.

## A crossed book

The bot posts nothing from a book where the floor or the cheapest other ask sits under the best
competing bid. No real seller stays listed there, since anyone would buy and sell straight into the
bid, so it is bad data, such as a dust listing: prod's history once read BAYC's floor at 6e-18 ETH.
Priced from it, a listing would go out at `minPrice` and a bid's caps would value held items at
nothing.

While the book is crossed, a listing task places and refreshes nothing (a live listing stays until
it expires, as the bot never cancels one), and a bid task withdraws its bid. Both wait with the
reason `crossedBook`, which the round log and the desktop app's strategy states show: a book that
stays crossed needs a look. An ask equal to the
bid is not crossed, and without a best bid there is nothing to check against. A crossed floor is
not a floor move either: `haltOnFloorMovePercent` neither halts on it nor measures from it.

## A collection GONDI has disabled

GONDI can disable actions on a collection, for example when its contract refuses the transfers a
GONDI sale needs. It then takes no collection or trait bids on it, and an item bought elsewhere
could not be sold on GONDI. So while a collection's actions are disabled, every bid task on it, on
GONDI and on OpenSea, withdraws its bids and waits with the reason `actionsDisabled`, and it bids
again once they are enabled. Listing tasks keep running, so the items the wallet already holds stay
for sale, with their `openSeaListing` copies on OpenSea.

GONDI can also stop taking every order on a collection, listings included, when nobody could fill
them there. Its bid tasks then wait the same way, and its listing tasks place nothing on GONDI and
wait with the reason `tradingDisabled`. With `openSeaListing`, an item stays listed on OpenSea
alone, at the price its GONDI listing would have had plus the usual markup.

## How it decides

Each round, every task reads one snapshot of its market (floor, best competing bid, its own bids,
balance and allowance) and makes one decision from it: keep its bids, place the missing ones and cancel
the rest, pause, or stop. The decision is a pure function (`src/engine/reconcile.ts` for bids,
`src/engine/listing.ts` for listings), so every rule is covered by tests that need no network.
