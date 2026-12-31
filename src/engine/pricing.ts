import { aboveBy, belowBy, percentOf } from './basisPoints';
import { lowestOf } from './extremes';
import type { BidSnapshot } from './market';
import {
  ceilToStep,
  floorToStep,
  type PriceStep,
  stepAbove,
  stepBelow,
  stepsAbove,
  stepsBelow,
} from './priceStep';
import type { BidTask, PricingRule } from './task';

/**
 * `percent` above the best competing bid, rounded up onto the step so rounding never takes it
 * below that share, and at least one step above the bid so a small share still outbids it.
 */
const outbidByPercent = (bestCompetingBid: bigint, percent: number, priceStep: PriceStep) => {
  const stepped = ceilToStep(aboveBy(bestCompetingBid, percent), priceStep);
  const nextStep = stepAbove(bestCompetingBid, priceStep);
  return stepped > nextStep ? stepped : nextStep;
};

/**
 * The `steps`-th price step strictly below the floor: one step is the highest price a bid can take
 * without reaching the cheapest listing. Without a price step it is the floor itself.
 */
const stepsBelowFloor = (floorPrice: bigint, steps: number, priceStep: PriceStep) =>
  stepsBelow(ceilToStep(floorPrice, priceStep), steps, priceStep);

const ruleBidPrice = (rule: PricingRule, snapshot: BidSnapshot, minPrice: bigint) => {
  switch (rule.mode) {
    case 'fixed':
      return rule.price;
    case 'floor':
      if (snapshot.floorPrice === null) return null;
      return rule.percent === undefined
        ? stepsBelowFloor(snapshot.floorPrice, rule.steps, snapshot.priceStep)
        : percentOf(snapshot.floorPrice, rule.percent);
    case 'outbid':
      if (snapshot.bestCompetingBid === null) return minPrice;
      return rule.percent === undefined
        ? stepsAbove(snapshot.bestCompetingBid, rule.steps, snapshot.priceStep)
        : outbidByPercent(snapshot.bestCompetingBid, rule.percent, snapshot.priceStep);
    case 'level':
      return snapshot.competingBidLevels?.[rule.level - 1] ?? null;
  }
};

/**
 * The most the task may bid: `maxPrice`, or less under `maxFloorPercent` of the floor, under a trait
 * bid's `maxCollectionFloorPercent` of the collection's floor, under its
 * `reference`'s `belowPercent` below `referencePrice`, and, with `behindGondi`, under a best
 * competing bid on GONDI by its `percent` and at least one price step. `null` when either share is
 * set and there is no floor to measure it against.
 */
const bidCeiling = (task: BidTask, snapshot: BidSnapshot, referencePrice: bigint | null) => {
  const { floorPrice, bestCompetingBid, priceStep } = snapshot;
  if (task.maxFloorPercent !== undefined && floorPrice === null) return null;
  const caps = [task.maxPrice];
  if (task.maxFloorPercent !== undefined && floorPrice !== null) {
    caps.push(percentOf(floorPrice, task.maxFloorPercent));
  }
  if (task.kind === 'traitBid' && task.maxCollectionFloorPercent !== undefined) {
    if (snapshot.collectionFloorPrice === null) return null;
    caps.push(percentOf(snapshot.collectionFloorPrice, task.maxCollectionFloorPercent));
  }
  if (task.reference && referencePrice !== null) {
    caps.push(belowBy(referencePrice, task.reference.belowPercent));
  }
  if (task.behindGondi && snapshot.bestCompetingBidOnGondi && bestCompetingBid !== null) {
    caps.push(
      lowestOf([
        belowBy(bestCompetingBid, task.behindGondi.percent),
        stepBelow(bestCompetingBid, priceStep),
      ]),
    );
  }
  return lowestOf(caps);
};

/**
 * The price a bid should sit at now: the task's rule, rounded down onto the marketplace's price
 * step and held between `minPrice` and the `bidCeiling`, which `referencePrice`, the task's
 * smoothed floor, lowers with a `reference`. `null` when there is nothing to price from (no floor
 * yet, for a floor rule or a floor cap, or fewer competing price levels than a level rule names)
 * or no step lies within the limits.
 */
export const targetBidPrice = (
  task: BidTask,
  snapshot: BidSnapshot,
  referencePrice: bigint | null = null,
): bigint | null => {
  const rulePrice = ruleBidPrice(task.pricing, snapshot, task.minPrice);
  const ceiling = bidCeiling(task, snapshot, referencePrice);
  if (rulePrice === null || ceiling === null) return null;
  const lowest = ceilToStep(task.minPrice, snapshot.priceStep);
  const highest = floorToStep(ceiling, snapshot.priceStep);
  if (lowest > highest) return null;
  const stepped = floorToStep(rulePrice, snapshot.priceStep);
  return stepped < lowest ? lowest : stepped > highest ? highest : stepped;
};

/**
 * The highest offer under `top` on a multiple of `spacing`, at least one spacing below it, and the
 * next multiples down from there: `count` prices, before rounding onto the step.
 */
const spacedBelow = (top: bigint, spacing: bigint, count: number) => {
  const oneSpacingBelowTop = top - spacing;
  const highestBelowTop = oneSpacingBelowTop - (oneSpacingBelowTop % spacing);
  return Array.from({ length: count }, (_, index) => highestBelowTop - BigInt(index) * spacing);
};

/**
 * `count` consecutive grid prices under `top`, the highest on a multiple of `gapLevels` levels and
 * at least `gapLevels` levels below it, so it lands between `gapLevels` and `2 × gapLevels - 1`
 * levels under the top and stays put while the top moves within that block.
 */
const levelsBelow = (top: bigint, gapLevels: number, count: number, priceStep: PriceStep) => {
  const gapBelowTop = stepsBelow(top, gapLevels, priceStep);
  const block = BigInt(gapLevels) * priceStep(gapBelowTop);
  const highestBelowTop = block > 0n ? gapBelowTop - (gapBelowTop % block) : gapBelowTop;
  const prices: bigint[] = count > 0 ? [highestBelowTop] : [];
  for (let index = 1; index < count; index += 1) {
    prices.push(stepBelow(prices[index - 1], priceStep));
  }
  return prices;
};

/**
 * The prices a task's offers should sit at now, best first: the `targetBidPrice` and, with a
 * `ladder`, its other offers below it, rounded down onto the price step, without repeats and none
 * under `minPrice`. A `spacing` ladder puts them on the multiples of `spacing` from at least one
 * spacing below the top; a `gapLevels` ladder on consecutive grid levels from at least `gapLevels`
 * levels below it. Either way the lower offers stay where they are while the top moves within that
 * gap, so such a move replaces only the top offer. Empty when there is no target price.
 * `referencePrice` is the task's smoothed floor, for a `reference`.
 */
export const ladderPrices = (
  task: BidTask,
  snapshot: BidSnapshot,
  referencePrice: bigint | null = null,
): bigint[] => {
  const top = targetBidPrice(task, snapshot, referencePrice);
  if (top === null) return [];
  if (!task.ladder) return [top];
  const { offers, spacing, gapLevels } = task.ladder;
  const below =
    spacing !== undefined
      ? spacedBelow(top, spacing, offers - 1)
      : levelsBelow(top, gapLevels, offers - 1, snapshot.priceStep);
  const lowest = ceilToStep(task.minPrice, snapshot.priceStep);
  const lower = below
    .map((price) => floorToStep(price, snapshot.priceStep))
    .filter((price) => price > 0n && price >= lowest && price < top);
  return [top, ...new Set(lower)];
};

/**
 * The prices the task's offers sit at below `maxItems`: `ladderPrices`, without the top one for a
 * `wallOnly` ladder, which leaves the best bid to another venue and keeps only the lower offers.
 */
export const offerPrices = (
  task: BidTask,
  snapshot: BidSnapshot,
  referencePrice: bigint | null = null,
): bigint[] => {
  const prices = ladderPrices(task, snapshot, referencePrice);
  return task.ladder?.wallOnly ? prices.slice(1) : prices;
};
