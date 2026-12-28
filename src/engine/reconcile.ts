import { basisPoints, BPS } from './basisPoints';
import { isCrossed, refreshMarginMs } from './listing';
import type { BidSnapshot, OwnBid } from './market';
import { ladderPrices, offerPrices } from './pricing';
import type { BidTask } from './task';

export type HaltReason = 'filled' | 'floorMoved';
export type WaitReason =
  | 'actionsDisabled'
  | 'noPrice'
  | 'maxItemsHeld'
  | 'maxHeldValue'
  | 'insufficientBalance'
  | 'insufficientAllowance'
  | 'exposureLimit'
  | 'lossLimit'
  | 'crossedBook'
  | 'rebuyCooldown';

/**
 * The waits a `resaleBid` offer stands in for: the caps on what the wallet holds, commits or has
 * lost. The runner offers no resale price at a loss cap whose loss it could not measure.
 */
const RESALE_WAITS = ['maxItemsHeld', 'maxHeldValue', 'exposureLimit', 'lossLimit'] as const;
export type ResaleWaitReason = (typeof RESALE_WAITS)[number];

/** Whether a `resaleBid` offer may stand in for a wait on `reason`. */
export const isResaleWait = (reason: WaitReason): reason is ResaleWaitReason =>
  RESALE_WAITS.some((wait) => wait === reason);

/** An offer to place: its price and how many items it may buy. */
export type Placement = { price: bigint; quantity: number };

/**
 * What to do with a task's bids this round. Every variant names the wallet's bids to cancel, so a
 * decision is carried out the same way whatever it is: place first (when it places), then cancel.
 * A `bid` keeps the task's offers that already sit where they should and places the missing ones;
 * a `resale` does the same for the one `resaleBid` offer the task keeps instead of waiting on
 * `reason`.
 */
export type Decision = { cancel: OwnBid[] } & (
  | { type: 'bid'; keep: OwnBid[]; place: Placement[] }
  | { type: 'resale'; reason: ResaleWaitReason; price: bigint; keep: OwnBid[]; place: Placement[] }
  | { type: 'wait'; reason: WaitReason }
  | { type: 'halt'; reason: HaltReason }
);

export type ReconcileInput = {
  task: BidTask;
  snapshot: BidSnapshot;
  now: Date;
  /** The pause between two rounds, which the refresh margin must outlast. */
  pollSeconds: number;
  /** The floor when the task started, what `haltOnFloorMovePercent` is measured against. */
  referenceFloor: bigint | null;
  /** How much the task's bid may commit, after every other task's live bid. */
  exposureAvailable: bigint;
  /** Whether the wallet's or the task's collection's loss reached a cap of `lossLimits`, or could not be measured. */
  lossLimitReached: boolean;
  /**
   * The price of the task's `resaleBid` offer this round (see `resalePrice`), or `null` when it
   * keeps none: no `resaleBid`, no price, or no room left under `resaleLimit`.
   */
  resalePrice: bigint | null;
  /** The task's smoothed floor, which caps the bid with a `reference`; `null` without one. */
  referencePrice?: bigint | null;
  /**
   * The most the task may pay while a `bidExit` sale on its collection is in its cooldown (see
   * `rebuyCeiling`); `null` or omitted when none is.
   */
  rebuyCeiling?: bigint | null;
};

/** `task` with its `maxPrice` lowered to `rebuyCeiling`, when that is lower. */
export const rebuyCapped = (task: BidTask, rebuyCeiling: bigint | null = null): BidTask =>
  rebuyCeiling === null || rebuyCeiling >= task.maxPrice
    ? task
    : { ...task, maxPrice: rebuyCeiling };

const floorMoved = (task: BidTask, floor: bigint | null, referenceFloor: bigint | null) => {
  if (task.haltOnFloorMovePercent === undefined || floor === null || !referenceFloor) return false;
  const movedBps =
    ((floor > referenceFloor ? floor - referenceFloor : referenceFloor - floor) * BPS) /
    referenceFloor;
  return movedBps > basisPoints(task.haltOnFloorMovePercent);
};

const waitReason = (
  commitment: bigint,
  snapshot: BidSnapshot,
  exposureAvailable: bigint,
): WaitReason | null => {
  if (snapshot.balance < commitment) return 'insufficientBalance';
  if (snapshot.allowance < commitment) return 'insufficientAllowance';
  if (exposureAvailable < commitment) return 'exposureLimit';
  return null;
};

/** How many more items `bid` may still buy. */
export const remaining = (bid: OwnBid) => bid.maxExecutions - bid.executions;

/** Newest first: by when each bid was placed, and by id between two placed in the same second. */
const byNewest = (first: OwnBid, second: OwnBid) =>
  second.placedAt.getTime() - first.placedAt.getTime() ||
  second.id.localeCompare(first.id, 'en', { numeric: true });

/** The bids of `bids` the marketplace takes an off-chain cancel of at `now`. */
export const cancellableAt = (bids: OwnBid[], now: Date) =>
  bids.filter((bid) => bid.cancellableFrom === undefined || bid.cancellableFrom <= now);

/** Whether a fill leaves the task bidding, held back by what the wallet holds instead. */
const keepsBiddingAfterFills = (task: BidTask) =>
  task.maxItems !== undefined || task.maxHeldValue !== undefined;

/** How many more items a trait bid's `maxCollectionItems` leaves room for; `Infinity` without one. */
const collectionRoom = (task: BidTask, snapshot: BidSnapshot) =>
  task.kind === 'traitBid' && task.maxCollectionItems !== undefined
    ? task.maxCollectionItems - snapshot.heldInCollection
    : Infinity;

/**
 * How many items the task's bid should buy now, before `maxHeldValue`: what is left of `quantity`
 * after its fills, or, when fills do not halt it, `quantity`, at most what `maxItems` and a trait
 * bid's `maxCollectionItems` still allow.
 */
const wantedQuantity = (task: BidTask, snapshot: BidSnapshot) => {
  if (!keepsBiddingAfterFills(task)) {
    return task.quantity - snapshot.ownBids.reduce((total, bid) => total + bid.executions, 0);
  }
  return task.maxItems === undefined
    ? task.quantity
    : Math.min(task.quantity, task.maxItems - snapshot.held, collectionRoom(task, snapshot));
};

/**
 * How many of `quantity` items at `price` fit under the task's `maxHeldValue` beside what the
 * wallet already holds, valued at the floor; all of them without one. `null` when it holds items
 * but there is no floor to value them at.
 */
const cappedQuantity = (
  task: BidTask,
  snapshot: BidSnapshot,
  price: bigint,
  quantity: number,
): number | null => {
  if (task.maxHeldValue === undefined) return quantity;
  if (snapshot.held > 0 && snapshot.floorPrice === null) return null;
  const room = task.maxHeldValue - BigInt(snapshot.held) * (snapshot.floorPrice ?? 0n);
  if (room <= 0n) return 0;
  return price === 0n ? quantity : Math.min(quantity, Number(room / price));
};

const needsRefresh = (bid: OwnBid, task: BidTask, now: Date, pollSeconds: number) =>
  bid.expiration.getTime() - now.getTime() <= refreshMarginMs(task.expirationMinutes, pollSeconds);

/**
 * The `bid` decision for offers at `prices`, each for `quantity` items: each price keeps the newest
 * active bid at it for that quantity that is not near expiry, and places one otherwise; every other
 * active bid is cancelled. While one of those the marketplace will not cancel yet is up, nothing is
 * placed: the task keeps it beside the matched bids and cancels only what it can.
 */
const bidDecision = (
  prices: bigint[],
  quantity: number,
  activeBids: OwnBid[],
  task: BidTask,
  now: Date,
  pollSeconds: number,
): Decision => {
  const newestFirst = [...activeBids].sort(byNewest);
  const keep = prices.flatMap(
    (price) =>
      newestFirst.find(
        (bid) =>
          bid.price === price &&
          remaining(bid) === quantity &&
          !needsRefresh(bid, task, now, pollSeconds),
      ) ?? [],
  );
  const offLadder = activeBids.filter((bid) => !keep.includes(bid));
  const withdrawable = cancellableAt(offLadder, now);
  if (withdrawable.length < offLadder.length) {
    const locked = offLadder.filter((bid) => !withdrawable.includes(bid));
    return { type: 'bid', keep: [...keep, ...locked], place: [], cancel: withdrawable };
  }
  const place = prices
    .filter((price) => !keep.some((bid) => bid.price === price))
    .map((price) => ({ price, quantity }));
  return { type: 'bid', keep, place, cancel: offLadder };
};

/**
 * What a task at its `maxItems` does with a ladder's `wallItems`: keeps the ladder's lower offers
 * up, without the top one, each for what is left of `wallItems` past `maxItems` (and of
 * `quantity`, after `maxHeldValue`), priced and paid for like any bid. `null`, so the task waits on
 * `maxItemsHeld` as without a wall, when the ladder has no wall, the wallet holds
 * `maxItems + wallItems` already, there is no lower offer to keep, or the wall cannot be paid for.
 */
const wallDecision = (
  task: BidTask,
  snapshot: BidSnapshot,
  referencePrice: bigint | null,
  exposureAvailable: bigint,
  activeBids: OwnBid[],
  now: Date,
  pollSeconds: number,
): Decision | null => {
  const wallItems = task.ladder?.wallItems;
  if (wallItems === undefined || task.maxItems === undefined) return null;
  const wanted = Math.min(
    task.quantity,
    task.maxItems + wallItems - snapshot.held,
    collectionRoom(task, snapshot),
  );
  const prices = ladderPrices(task, snapshot, referencePrice).slice(1);
  const price = prices.at(0);
  if (wanted <= 0 || price === undefined) return null;
  const quantity = cappedQuantity(task, snapshot, price, wanted);
  if (quantity === null || quantity <= 0) return null;
  if (waitReason(price * BigInt(quantity), snapshot, exposureAvailable)) return null;
  return bidDecision(prices, quantity, activeBids, task, now, pollSeconds);
};

/**
 * Decides what a task does with its bids this round, from one snapshot. Pure: the runner carries
 * the decision out. Buying the whole `quantity` or a floor move halts the task; with `maxItems` or
 * `maxHeldValue` a fill does not, and the task withdraws its bid only while the wallet holds that
 * many items, or items worth that much at the floor with no room for one more at the bid, and
 * while the loss is at a cap of `lossLimits` for the task's collection (`lossLimitReached`), or while the floor sits
 * under the best competing bid (`crossedBook`), as a dust floor would have it value held items at
 * nothing and cap the bid at nothing; a crossed floor never counts as a floor move. A collection
 * GONDI has disabled actions on (`actionsDisabled`) is not bid on, on any venue, not even with a
 * resale offer: GONDI takes no order that could sell the item again. A bid
 * that cannot be priced or paid for is withdrawn rather than left at a stale price; otherwise the
 * task keeps exactly one active bid per `ladderPrices` price (one without a `ladder`) for what it
 * still wants to buy, replaced when either changes or the bid nears expiry. The quantity, balance
 * and exposure checks price the top offer alone, as the offers share its WETH. A bid the
 * marketplace will not cancel yet (`cancellableFrom`) is left up: while one is off the ladder, the
 * task places nothing beside it, and a wait cancels only the bids it can, so a later round
 * withdraws the rest.
 * A halt does the same, and the runner withdraws what it left up in the rounds after it.
 * At `maxItems`, a ladder's `wallItems` keeps its lower offers up instead (`wallDecision`); a
 * `wallOnly` ladder keeps only those lower offers below `maxItems` too (`offerPrices`).
 * While a `bidExit` sale is in its cooldown, every price is held under `rebuyCeiling`; when that
 * leaves no price the task would have had without it, it waits on `rebuyCooldown`.
 * With a `resalePrice`, a wait on what the wallet holds, commits or has lost (`RESALE_WAITS`) keeps one offer
 * for one item at that price instead (`resale`), when the wallet's WETH and allowance cover it.
 */
export const reconcile = (input: ReconcileInput): Decision => {
  const decision = reconcileBids(input);
  const { snapshot, resalePrice, task, now, pollSeconds } = input;
  if (decision.type !== 'wait' || resalePrice === null) return decision;
  const reason = decision.reason;
  if (!isResaleWait(reason) || snapshot.balance < resalePrice || snapshot.allowance < resalePrice) {
    return decision;
  }
  const activeBids = snapshot.ownBids.filter((bid) => bid.active);
  const resale = bidDecision([resalePrice], 1, activeBids, task, now, pollSeconds);
  if (resale.type !== 'bid') return resale;
  return { ...resale, type: 'resale', reason, price: resalePrice };
};

const reconcileBids = ({
  task: uncapped,
  snapshot,
  now,
  pollSeconds,
  referenceFloor,
  exposureAvailable,
  lossLimitReached,
  referencePrice = null,
  rebuyCeiling = null,
}: ReconcileInput): Decision => {
  const task = rebuyCapped(uncapped, rebuyCeiling);
  const activeBids = snapshot.ownBids.filter((bid) => bid.active);
  const withdrawable = cancellableAt(activeBids, now);
  const wanted = wantedQuantity(task, snapshot);
  if (!keepsBiddingAfterFills(task) && wanted <= 0) {
    return { type: 'halt', reason: 'filled', cancel: withdrawable };
  }
  if (snapshot.actionsEnabled === false) {
    return { type: 'wait', reason: 'actionsDisabled', cancel: withdrawable };
  }
  if (isCrossed(snapshot.floorPrice, snapshot.bestCompetingBid)) {
    return { type: 'wait', reason: 'crossedBook', cancel: withdrawable };
  }
  if (floorMoved(task, snapshot.floorPrice, referenceFloor)) {
    return { type: 'halt', reason: 'floorMoved', cancel: withdrawable };
  }
  if (lossLimitReached) return { type: 'wait', reason: 'lossLimit', cancel: withdrawable };
  if (wanted <= 0) {
    return (
      wallDecision(
        task,
        snapshot,
        referencePrice,
        exposureAvailable,
        activeBids,
        now,
        pollSeconds,
      ) ?? {
        type: 'wait',
        reason: 'maxItemsHeld',
        cancel: withdrawable,
      }
    );
  }
  const prices = offerPrices(task, snapshot, referencePrice);
  const price = prices.at(0) ?? null;
  const quantity = price === null ? wanted : cappedQuantity(task, snapshot, price, wanted);
  if (price === null || quantity === null) {
    const capped = price === null && offerPrices(uncapped, snapshot, referencePrice).length > 0;
    return { type: 'wait', reason: capped ? 'rebuyCooldown' : 'noPrice', cancel: withdrawable };
  }
  if (quantity <= 0) return { type: 'wait', reason: 'maxHeldValue', cancel: withdrawable };
  const reason = waitReason(price * BigInt(quantity), snapshot, exposureAvailable);
  if (reason) return { type: 'wait', reason, cancel: withdrawable };
  return bidDecision(prices, quantity, activeBids, task, now, pollSeconds);
};
