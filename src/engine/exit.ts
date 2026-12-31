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
  /** No collection bid to sell into. */
  | 'noOffer'
  /**
   * The item is listed at the price of one of its traits. A collection bid pays the same for any
   * item, so it is held for a buyer of the trait.
   */
  | 'pricedByTrait'
  /** The ledger has no buy of the item. */
  | 'unknownCost'
  /** `maxPerDay` items were already sold this UTC day. */
  | 'dailyLimit'
  /** A transaction of the wallet's is unmined. */
  | 'pendingTransaction'
  /** Gas is above `maxGasGwei`. */
  | 'gasTooHigh'
  /** The proceeds are under the listing task's `minPrice`. */
  | 'belowMinPrice'
  /**
   * The wallet's own bid on the collection, live or the one the sale would let it place again, is
   * at or above the proceeds, so it would buy the item back for more than it sold for.
   */
  | 'ownBidHigher'
  /**
   * The item has been held less than `minProfit`'s `hours` and the proceeds are not its `percent`
   * over the cost. An item a `resaleBid` offer bought (`boughtToResell`) is exempt, as that offer
   * already priced its margin in.
   */
  | 'belowMinProfit'
  /** The proceeds are under the cost, and the item has not been held `afterHours` yet. */
  | 'belowCost'
  /**
   * The proceeds are under the cost, and the collection's bids can still buy more: a stop loss
   * waits until they cannot (`bidsFull`).
   */
  | 'stillBidding'
  /** A stop loss would lose more than `maxLossPercent` of the cost. */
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

/** Whether gas is above the `maxGasGwei` a `bidExit` sells at. */
const isGasTooHigh = (gasPrice: bigint, maxGasGwei: number) =>
  gasPrice > BigInt(Math.round(maxGasGwei * 1e9));

/** What a sale into `offer` brings in once its gas, `EXIT_GAS_UNITS` at `gasPrice`, is paid. */
const exitProceeds = (offer: ExitOffer, gasPrice: bigint) =>
  offer.netPrice - gasPrice * EXIT_GAS_UNITS;

/**
 * Whether to sell a held item into the best collection bid of GONDI and OpenSea this round, and the
 * least the sale must pay once its gas is paid (`minProceeds`). It sells when the `exitProceeds`
 * are at least what the item cost, or `minProfit` over it in the item's first hours (`profit`), or,
 * once the item has been held `afterHours`, when they lose at most `maxLossPercent` of the cost
 * (`stopLoss`). `ExitHoldReason` says what holds it instead.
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
  if (isGasTooHigh(gasPrice, exit.maxGasGwei)) return { type: 'hold', reason: 'gasTooHigh' };
  const proceeds = exitProceeds(offer, gasPrice);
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
  if (!offer || isGasTooHigh(gasPrice, maxGasGwei)) return null;
  const proceeds = exitProceeds(offer, gasPrice);
  const profitable = (proceeds * BPS) / (BPS + basisPoints(marginPercent));
  const belowFloor = floorPrice === null ? profitable : floorToStep(floorPrice - 1n, priceStep);
  const capped = lowestOf([profitable, belowFloor, maxPrice]);
  const stepped = floorToStep(capped, priceStep);
  return stepped > 0n ? stepped : null;
};
