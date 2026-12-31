import { basisPoints, BPS, percentOf } from './basisPoints';
import { lowestOf } from './extremes';
import type { ExitOffer } from './market';
import { type ClosedSale, netOf, type Position } from './pnl';
import { floorToStep, type PriceStep } from './priceStep';
import { belowBy } from './reference';
import type { BidExit, RebuyAfterSale } from './task';

const HOUR_MS = 60 * 60_000;

/**
 * The gas one sale into a collection bid is priced at before it is sent: Seaport's
 * `fulfillAdvancedOrder` with a criteria resolver and a signed-zone check stays under it.
 * `ExitSale.minProceeds` leaves the market room to refuse a sale whose real gas costs more.
 */
export const EXIT_GAS_UNITS = 250_000n;

/** Why a held item is not sold into the offer this round. */
export type ExitHoldReason =
  | 'noOffer'
  | 'pricedByTrait'
  | 'unknownCost'
  | 'dailyLimit'
  | 'pendingTransaction'
  | 'gasTooHigh'
  | 'belowMinPrice'
  | 'ownBidHigher'
  | 'belowMinProfit'
  | 'belowCost'
  | 'stillBidding'
  | 'lossTooLarge';

export type ExitDecision =
  | {
      type: 'sell';
      offer: ExitOffer;
      /** What the sale brings in once its gas is paid, at this round's gas price. */
      proceeds: bigint;
      minProceeds: bigint;
      reason: 'profit' | 'stopLoss';
    }
  | { type: 'hold'; reason: ExitHoldReason };

/** The least `cost` may come back as and still lose at most `maxLossPercent` of it. */
const stopLossFloor = (cost: bigint, maxLossPercent: number) =>
  cost - percentOf(cost, maxLossPercent);

/** The least that is `cost` plus `percent` of it, rounded up to the wei. */
const profitFloor = (cost: bigint, percent: number) =>
  (cost * (BPS + basisPoints(percent)) + BPS - 1n) / BPS;

/**
 * Whether to sell a held item into the best collection bid of GONDI and OpenSea this round, and the least the sale must
 * pay once its gas is paid (`minProceeds`). The proceeds are the offer's `netPrice` minus the gas
 * `EXIT_GAS_UNITS` would cost now. It sells when the proceeds are at least what the item cost
 * (`profit`), or, once the item has been held `afterHours`, when they lose at most
 * `maxLossPercent` of it (`stopLoss`). With `minProfit`, an item held less than its `hours` sells
 * only when the proceeds are `percent` over the cost (`belowMinProfit`), unless a `resaleBid` offer
 * bought it (`boughtToResell`), as that offer already priced its margin in. Never under the listing
 * task's `minPrice`, never more than `maxPerDay` items a UTC day, never above `maxGasGwei`, and never while a transaction of the
 * wallet's is unmined. A collection bid pays the same for any item, so an item listed at the price
 * of one of its traits (`pricedByTrait`) is held for a buyer of the trait. An item with no buy in
 * the ledger has no known cost, so it is held. It also holds while the wallet's own bid on the
 * collection, live or the one the sale would let it place again, is at or above the proceeds
 * (`ownBidHigher`), which would buy the item back for more than it sold for. A stop loss also waits
 * until the collection's bids can buy no more (`bidsFull`): while they still can, the item is not
 * sold at a loss (`stillBidding`).
 */
export const decideExit = ({
  exit,
  minPrice,
  position,
  pricedByTrait,
  boughtToResell,
  offer,
  gasPrice,
  pendingTransaction,
  ownTopBid,
  bidsFull,
  soldToday,
  now,
}: {
  exit: BidExit;
  minPrice: bigint;
  position: Position | undefined;
  pricedByTrait: boolean;
  /** Whether a `resaleBid` offer bought the item, to sell it again at once. */
  boughtToResell: boolean;
  offer: ExitOffer | null;
  gasPrice: bigint;
  pendingTransaction: boolean;
  /**
   * The most the wallet's own bids on the collection pay, on any venue, live or bid again once
   * the sale makes room; `null` without one.
   */
  ownTopBid: bigint | null;
  /** Whether no bid task on the collection can buy another item (halted, full, or capped). */
  bidsFull: boolean;
  soldToday: number;
  now: Date;
}): ExitDecision => {
  if (!offer) return { type: 'hold', reason: 'noOffer' };
  if (pricedByTrait) return { type: 'hold', reason: 'pricedByTrait' };
  if (!position) return { type: 'hold', reason: 'unknownCost' };
  if (soldToday >= exit.maxPerDay) return { type: 'hold', reason: 'dailyLimit' };
  if (pendingTransaction) return { type: 'hold', reason: 'pendingTransaction' };
  if (gasPrice > BigInt(Math.round(exit.maxGasGwei * 1e9)))
    return { type: 'hold', reason: 'gasTooHigh' };
  const proceeds = offer.netPrice - gasPrice * EXIT_GAS_UNITS;
  if (proceeds < minPrice) return { type: 'hold', reason: 'belowMinPrice' };
  if (ownTopBid !== null && ownTopBid >= proceeds) return { type: 'hold', reason: 'ownBidHigher' };
  const atLeast = (floor: bigint) => (floor > minPrice ? floor : minPrice);
  const heldMs = now.getTime() - position.boughtAt.getTime();
  const profitWanted =
    exit.minProfit && !boughtToResell && heldMs < exit.minProfit.hours * HOUR_MS
      ? profitFloor(position.cost, exit.minProfit.percent)
      : position.cost;
  if (proceeds >= profitWanted) {
    return { type: 'sell', offer, proceeds, minProceeds: atLeast(profitWanted), reason: 'profit' };
  }
  if (profitWanted > position.cost) return { type: 'hold', reason: 'belowMinProfit' };
  if (!bidsFull) return { type: 'hold', reason: 'stillBidding' };
  if (heldMs < exit.afterHours * HOUR_MS) {
    return { type: 'hold', reason: 'belowCost' };
  }
  const floor = stopLossFloor(position.cost, exit.maxLossPercent);
  if (proceeds < floor) return { type: 'hold', reason: 'lossTooLarge' };
  return { type: 'sell', offer, proceeds, minProceeds: atLeast(floor), reason: 'stopLoss' };
};

/** A `bidExit` sale: what it brought in once its gas was paid, and until when bids stay under it. */
export type ExitSale = { proceeds: bigint; until: Date };

/**
 * The most a bid on the collection may pay at `now` after its `bidExit` sales: one wei under the
 * least `proceeds` of the sales whose `rebuyCooldownMinutes` have not run out, so the wallet that
 * bought an item cannot sell it straight back to the bot for more than the bot got for it. A sale
 * into a collection bid leaves the bid's other executions up, and the bot's outbid rule would
 * otherwise top that same bid the next round. `null` once every cooldown has run out.
 */
export const rebuyCeiling = (sales: ExitSale[], now: Date): bigint | null => {
  const live = sales.filter((sale) => sale.until > now).map((sale) => sale.proceeds);
  if (live.length === 0) return null;
  return lowestOf(live) - 1n;
};

/**
 * The cooldowns a listing task's `rebuyAfterSale` puts on its collection's bids, one per sale of
 * `sales` whose cooldown has not run out at `now`: each holds the bids under what the sale brought
 * in once `feeBps` of its price is paid away, less `marginPercent`, for `cooldownMinutes` from the
 * sale. `rebuyCeiling` takes the lowest of them, so a buyer who sells the item straight back into
 * a bid leaves the bot at least that margin.
 */
export const saleCooldowns = (
  sales: ClosedSale[],
  feeBps: bigint,
  { cooldownMinutes, marginPercent }: RebuyAfterSale,
  now: Date,
): ExitSale[] =>
  sales
    .map((sale) => ({
      proceeds: belowBy(netOf(sale.price, feeBps), marginPercent),
      until: new Date(sale.timestamp.getTime() + cooldownMinutes * 60_000),
    }))
    .filter((cooldown) => cooldown.until > now);

/**
 * The price of a `resaleBid` offer: the most it may pay for an item and still make `marginPercent`
 * of that price when `decideExit` sells the item into `offer` at once, `offer`'s fees and the
 * sale's gas at `gasPrice` taken out, rounded down onto `priceStep`. Never at or above `floorPrice`,
 * where buying the cheapest listing would cost less, nor above `maxPrice`. `null` with no offer,
 * while `bidExit` would not sell (gas above its `maxGasGwei`), or when no step above zero fits.
 */
export const resalePrice = ({
  offer,
  gasPrice,
  maxGasGwei,
  marginPercent,
  floorPrice,
  maxPrice,
  priceStep,
}: {
  offer: ExitOffer | null;
  gasPrice: bigint;
  maxGasGwei: number;
  marginPercent: number;
  floorPrice: bigint | null;
  maxPrice: bigint;
  priceStep: PriceStep;
}): bigint | null => {
  if (!offer || gasPrice > BigInt(Math.round(maxGasGwei * 1e9))) return null;
  const proceeds = offer.netPrice - gasPrice * EXIT_GAS_UNITS;
  const profitable = (proceeds * BPS) / (BPS + basisPoints(marginPercent));
  const belowFloor = floorPrice === null ? profitable : floorToStep(floorPrice - 1n, priceStep);
  const capped = lowestOf([profitable, belowFloor, maxPrice]);
  const stepped = floorToStep(capped, priceStep);
  return stepped > 0n ? stepped : null;
};
