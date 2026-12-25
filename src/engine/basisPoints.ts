/** One whole in basis points: 100% is 10,000 bps. */
export const BPS = 10_000n;

/** `percent` in basis points, rounded to the nearest one: 2.5 becomes 250n. */
export const basisPoints = (percent: number) => BigInt(Math.round(percent * 100));

/** `percent` of `amount`, rounded down to the wei. */
export const percentOf = (amount: bigint, percent: number) => (amount * basisPoints(percent)) / BPS;

/** `dividend` over `divisor`, rounded up to the wei. */
export const divideUp = (dividend: bigint, divisor: bigint) => (dividend + divisor - 1n) / divisor;

/** `price` less `percent` of it. */
export const belowBy = (price: bigint, percent: number) =>
  (price * (BPS - basisPoints(percent))) / BPS;

/** `price` plus `percent` of it, rounded up so it never lands under that share. */
export const aboveBy = (price: bigint, percent: number) =>
  divideUp(price * (BPS + basisPoints(percent)), BPS);
