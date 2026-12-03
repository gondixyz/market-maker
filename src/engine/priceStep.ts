/**
 * The step a bid at `price` must be a multiple of on its venue, in wei; `0n` on a venue with no
 * grid. A step function rather than one step because GONDI and OpenSea step a bid by its price.
 */
export type PriceStep = (price: bigint) => bigint;

/** One step at every price, for a venue (or a test) whose grid does not depend on the price. */
export const flatPriceStep =
  (step: bigint): PriceStep =>
  () =>
    step;

const WEI_PER_ETH = 10n ** 18n;

/** The ETH tiers, highest first: from `from` up, bids step by `step`. */
const WETH_BID_TIERS: readonly { from: bigint; step: bigint }[] = [
  { from: WEI_PER_ETH, step: WEI_PER_ETH / 100n },
  { from: WEI_PER_ETH / 10n, step: WEI_PER_ETH / 1_000n },
  { from: 0n, step: WEI_PER_ETH / 10_000n },
];

/**
 * The step a WETH bid at `price` takes on GONDI and on OpenSea, which share one grid: 0.0001 below
 * 0.1, 0.001 from 0.1 and 0.01 from 1. Each tier starts on a multiple of its own step and each
 * step divides the next tier's, so a price floored onto its step never falls as the price grows.
 *
 * IMPLEMENTATION NOTE: OpenSea allows 4 decimals on an ETH/WETH offer from 0.0001 to 0.0999, 3
 * from 0.100 to 0.999 and 2 from 1.00 (https://docs.opensea.io/changelog/api-changes, "Offer
 * Precision Changes"); it refuses an off-step offer with "Bids at this price are not allowed".
 * GONDI holds bids to the same table and rejects an off-step one (the backend's
 * `compute_bid_step`, behind its `bid_steps` flag, on in production).
 */
export const wethBidStep: PriceStep = (price) =>
  (WETH_BID_TIERS.find(({ from }) => price >= from) ?? WETH_BID_TIERS[WETH_BID_TIERS.length - 1])
    .step;

/** The finest step the bot lists on OpenSea at: 0.0001 ETH. */
const OPENSEA_LISTING_FINEST_STEP = WEI_PER_ETH / 10_000n;

/**
 * The step a listing at `price` takes on OpenSea: its fourth significant digit (so at most four
 * decimals from 0.1 up), never finer than 0.0001. Below 0.1 OpenSea takes more decimals than that
 * (0.01234), so a price on 0.0001 is still one it takes. A price carried into the next digit lands
 * on a power of ten, which every step divides. OpenSea documents no step for listings.
 */
export const openSeaListingStep: PriceStep = (price) => {
  const significant = 10n ** BigInt(Math.max(price.toString().length - 4, 0));
  return significant > OPENSEA_LISTING_FINEST_STEP ? significant : OPENSEA_LISTING_FINEST_STEP;
};

/** `price` rounded down onto its step. */
export const floorToStep = (price: bigint, priceStep: PriceStep) => {
  const step = priceStep(price);
  return step > 0n ? price - (price % step) : price;
};

/** `price` rounded up onto the grid: the lowest price on it at or above `price`. */
export const ceilToStep = (price: bigint, priceStep: PriceStep) => {
  const floored = floorToStep(price, priceStep);
  return floored === price ? price : floored + priceStep(floored);
};

/** The next price on the grid strictly above `price`; `price` itself on a venue with no grid. */
export const stepAbove = (price: bigint, priceStep: PriceStep) => {
  const floored = floorToStep(price, priceStep);
  return floored + priceStep(floored);
};

/**
 * The next price on the grid strictly below `price`, never under zero; `price` itself on a venue
 * with no grid.
 */
export const stepBelow = (price: bigint, priceStep: PriceStep) => {
  const floored = floorToStep(price, priceStep);
  if (floored < price || floored === 0n) return floored;
  return floored - priceStep(floored - 1n);
};

/** `price` moved `steps` grid prices up, by `stepAbove`, one at a time. */
export const stepsAbove = (price: bigint, steps: number, priceStep: PriceStep) =>
  Array.from({ length: steps }).reduce<bigint>((moved) => stepAbove(moved, priceStep), price);

/** `price` moved `steps` grid prices down, by `stepBelow`, one at a time. */
export const stepsBelow = (price: bigint, steps: number, priceStep: PriceStep) =>
  Array.from({ length: steps }).reduce<bigint>((moved) => stepBelow(moved, priceStep), price);
