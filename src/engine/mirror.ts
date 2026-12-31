import { aboveBy, BPS, divideUp } from './basisPoints';
import { cheapestListing, isLive } from './listing';
import type { MirrorListing, OwnListing } from './market';
import { ceilToStep, type PriceStep } from './priceStep';

/**
 * What to do with one item's OpenSea listings this round: list it at `place` (none when `null`),
 * and cancel `cancel`, every one of which the venue takes an off-chain cancel of now.
 */
export type MirrorDecision = { place: bigint | null; cancel: MirrorListing[] };

/** What a sale pays in royalties and fees on GONDI and on the mirror venue, in basis points. */
export type MirrorFees = { gondiBps: bigint; mirrorBps: bigint };

export type DecideMirrorInput = {
  markupPercent: number;
  /** The fees the mirror price evens out, or `null` for the markup alone. */
  fees: MirrorFees | null;
  /** The item's GONDI listings, live or not; none when the wallet no longer holds the item. */
  gondiListings: OwnListing[];
  /** What the item is priced from instead when GONDI takes no listings of its collection. */
  unlistedPrice?: bigint;
  /** The item's listings on the mirror venue. */
  mirrors: MirrorListing[];
  /** The step the venue prices listings on; the mirror price rounds up onto its grid. */
  priceStep: PriceStep;
  /** How long before its expiration a mirror is placed again: `refreshMarginMs`. */
  refreshMarginMs: number;
  now: Date;
};

/**
 * `price` raised by `markupPercent`, or, when that is more, to where a sale on the venue pays the
 * wallet what one at `price` on GONDI does, each net of its own `fees`; rounded up onto the venue's
 * grid, so it never undercuts GONDI.
 */
export const mirrorPrice = (
  price: bigint,
  markupPercent: number,
  fees: MirrorFees | null,
  priceStep: PriceStep,
) => {
  const markedUp = aboveBy(price, markupPercent);
  const coveringFees = fees ? divideUp(price * (BPS - fees.gondiBps), BPS - fees.mirrorBps) : 0n;
  return ceilToStep(markedUp > coveringFees ? markedUp : coveringFees, priceStep);
};

const isCancellable = (mirror: MirrorListing, now: Date) =>
  !mirror.cancellableFrom || mirror.cancellableFrom.getTime() <= now.getTime();

/**
 * Decides one item's OpenSea listing, from its GONDI listing. Pure: the runner carries it out. The
 * item is listed at `mirrorPrice` of its cheapest live GONDI listing, so a buyer always finds it
 * cheaper on GONDI. A live mirror at that price that is not close to expiring stays; otherwise a
 * new one is placed. Every other live mirror is cancelled once the venue takes it off-chain, and
 * left up until then: a cheaper stale one still sells above GONDI's price, and a dearer one never
 * sells first. With no live GONDI listing (the item sold, moved, or is waiting), every live mirror
 * is cancelled, as nothing prices it. `unlistedPrice` stands in for the GONDI listing when GONDI
 * takes none of the collection, so the item stays listed on OpenSea alone.
 */
export const decideMirror = ({
  markupPercent,
  fees,
  gondiListings,
  unlistedPrice,
  mirrors,
  priceStep,
  refreshMarginMs,
  now,
}: DecideMirrorInput): MirrorDecision => {
  const live = mirrors.filter((mirror) => mirror.expiration.getTime() > now.getTime());
  const gondi = cheapestListing(gondiListings.filter((listing) => isLive(listing, now)));
  const basePrice = unlistedPrice ?? gondi?.price;
  const price =
    basePrice === undefined ? null : mirrorPrice(basePrice, markupPercent, fees, priceStep);
  const kept = live.find(
    (mirror) =>
      mirror.price === price && mirror.expiration.getTime() - now.getTime() > refreshMarginMs,
  );
  return {
    place: kept ? null : price,
    cancel: live.filter((mirror) => mirror !== kept && isCancellable(mirror, now)),
  };
};
