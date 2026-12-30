import { EventEmitter } from 'node:events';

import { belowBy } from './basisPoints';
import { decideExit, type ExitSale, rebuyCeiling, resalePrice, saleCooldowns } from './exit';
import { highestOf, lowestOf } from './extremes';
import {
  decideInventoryItem,
  decideListing,
  isCrossed,
  type ItemCost,
  itemListingMarket,
  itemReferencePrice,
  type ListingDecision,
  type ListingWaitReason,
  refreshMarginMs,
} from './listing';
import { decideLoanOffer, isVisibleLoanOffer } from './loan';
import type {
  BidScope,
  BidSnapshot,
  ExitOffer,
  Fill,
  ListingMarket,
  ListingScope,
  LoanBook,
  Market,
  MirrorListing,
  MirrorVenue,
  OwnBid,
  OwnListing,
  SaleTerms,
  TopOfBook,
  Trait,
  TraitListing,
  Venue,
} from './market';
import { decideMirror, type MirrorFees } from './mirror';
import {
  carriedCollections,
  type ClosedSale,
  dayStart,
  itemKey,
  ledgerOf,
  type LossReport,
  lossReport,
  type PerWindow,
  pnlOf,
  type PnlReport,
  type Position,
  salesWithProfit,
  tradedCollections,
  type TraitFloors,
  valuedCollections,
  weekStart,
} from './pnl';
import { offerPrices } from './pricing';
import {
  cancellableAt,
  type Decision,
  type HaltReason,
  isResaleWait,
  rebuyCapped,
  reconcile,
  remaining,
  type ResaleWaitReason,
  type WaitReason,
} from './reconcile';
import { nextReference, type ReferencePrice } from './reference';
import {
  type BidTask,
  type ListingTask,
  type LossLimits,
  rebuyAfterSaleOf,
  resaleExitOf,
  type Task,
  type TasksFile,
} from './task';
import { wrapAmount } from './wrap';

/** What one listed item shows. */
export type ListingItemState =
  | { status: 'listing'; listingId: number; price: bigint }
  | { status: 'waiting'; reason: ListingWaitReason }
  /** Sold into a bid on `venue` this round, for `netPrice` before gas (`bidExit`). */
  | { status: 'sold'; venue: Venue; netPrice: bigint }
  | { status: 'failing'; error: string };

export type TaskState =
  | { status: 'starting' }
  /**
   * `bidId` and `price` are the top offer's; `offers` counts every live one. `resale` names the
   * cap the task's one `resaleBid` offer stands in for, when that is what it keeps up.
   */
  | {
      status: 'bidding';
      bidId: string;
      price: bigint;
      offers: number;
      resale?: ResaleWaitReason;
    }
  | { status: 'listing'; listingId: number; price: bigint }
  | { status: 'listingInventory'; items: { tokenId: bigint; state: ListingItemState }[] }
  | { status: 'waiting'; reason: WaitReason | ListingWaitReason }
  | { status: 'halted'; reason: HaltReason | 'cancelledAll' | 'disabled' }
  | { status: 'failing'; error: string; failures: number };

/** A bid or listing of the task's that is live on the marketplace. */
export type LiveOrder = {
  side: 'bid' | 'listing';
  id: string;
  /** Where it is posted: a bid on its own venue, a listing always on GONDI. */
  venue: Venue;
  /** The item a listing sells; `undefined` for a bid. */
  tokenId: bigint | undefined;
  price: bigint;
  /** How many items it may still buy or sell. */
  remaining: number;
  expiration: Date;
};

type TaskRun<RunTask extends Task = Task> = {
  task: RunTask;
  state: TaskState;
  referenceFloor: bigint | null;
  /** What the task's live bids commit: see `commitmentOf`. */
  commitment: bigint;
  /** What its live `resaleBid` offers commit against `resaleLimit` instead; `0n` without one. */
  resaleCommitment: bigint;
  /**
   * The ids of the task's live bids that are `resaleBid` offers, told apart by id because one the
   * marketplace will not cancel yet outlives the resale price it was placed at.
   */
  resaleBidIds: ReadonlySet<string>;
  /** The floor and the items held as the task's latest bid snapshot read them; `null` before one. */
  floorPrice: bigint | null;
  held: number | null;
  /** The book as the task's latest read saw it, the wallet's own orders excluded; `null` before. */
  bestCompetingBid: bigint | null;
  lowestCompetingAsk: bigint | null;
  /**
   * Whether the marketplace may move the collection's items, as a listing task last read it; `null`
   * before a read and for a bid.
   */
  approved: boolean | null;
  /**
   * The top price the task's latest bid snapshot priced its offers at, whether or not a cap kept
   * them down; `null` before one or when it could not be priced.
   */
  targetPrice: bigint | null;
  /** The orders the task's latest round left live; a failing round keeps the previous ones. */
  orders: LiveOrder[];
};

/** One task as a round left it. */
export type TaskReport = TaskRun;

/** What a round's `wrapEth` top-up did: wrapped `amount` wei of ETH, or failed with `error`. */
export type WrapReport =
  | { status: 'wrapped'; amount: bigint }
  | { status: 'failed'; error: string };

/**
 * What an `bidExit` did: sold `tokenId` into an offer for `netPrice` before gas, or failed
 * with `error`, on the item or, with no `tokenId`, on reading the offer.
 */
export type ExitReport =
  | {
      status: 'sold';
      taskId: string;
      tokenId: bigint;
      venue: Venue;
      netPrice: bigint;
      reason: 'profit' | 'stopLoss';
    }
  | { status: 'failed'; taskId: string; tokenId: bigint | undefined; error: string };

/**
 * What an `openSeaListing` did on OpenSea: listed `tokenId` at `price`, cancelled listings of
 * `tokenId`, or failed with `error`, on the item or, with no `tokenId`, on reading the listings.
 */
export type MirrorReport =
  | { status: 'listed'; taskId: string; tokenId: bigint; price: bigint }
  | { status: 'cancelled'; taskId: string; tokenId: bigint; count: number }
  | { status: 'failed'; taskId: string; tokenId: bigint | undefined; error: string };

/** What a listing task's `loanOffer` did for one item, or why it could not. */
export type LendReport =
  | {
      status: 'offered';
      taskId: string;
      tokenId: bigint;
      principal: bigint;
      aprBps: bigint;
      durationSeconds: bigint;
      fee: bigint;
    }
  | { status: 'hidden'; taskId: string; tokenId: bigint; count: number }
  | {
      status: 'waiting';
      taskId: string;
      tokenId: bigint;
      reason: 'insufficientBalance' | 'insufficientAllowance';
    }
  | { status: 'failed'; taskId: string; tokenId: bigint | undefined; error: string };

/** What a round saw and did, emitted as `round` once every task has advanced. */
export type RoundReport = {
  finishedAt: Date;
  durationMs: number;
  exposureLimit: bigint;
  /** What every live bid commits against `exposureLimit`, as `exposureOf` counts it. */
  committed: bigint;
  lossLimits: LossLimits | undefined;
  /** `undefined` without `lossLimits`. */
  loss: LossReport | undefined;
  /** The fills read since `lossLimits.since`; empty without `lossLimits`. */
  fills: Fill[];
  /** The profit since `lossLimits.since`; `undefined` without `lossLimits` or while unmeasured. */
  pnl: PnlReport | undefined;
  tasks: TaskReport[];
  /**
   * The top of book of every task's collection on the market's own book, for the dashboards;
   * empty when the market cannot tell. A collection whose read failed is left out.
   */
  topOfBook: CollectionTopOfBook[];
};

/** One collection's `TopOfBook`, by its slug. */
export type CollectionTopOfBook = TopOfBook & { collection: string };

type RunnerEvents = {
  state: [taskId: string, state: TaskState];
  loss: [report: LossReport];
  round: [report: RoundReport];
  wrap: [report: WrapReport];
  exit: [report: ExitReport];
  mirror: [report: MirrorReport];
  lend: [report: LendReport];
};

/** The best other wallet's bid on a collection and the gas price, as a round reads them. */
type ExitOfferRead = { offer: ExitOffer | null; gasPrice: bigint };

/** What an `openSeaListing` reads once a round: the wallet's OpenSea listings and `decideMirror`'s fees. */
type MirrorBook = { listings: MirrorListing[]; fees: MirrorFees | null };

/** What a `bidExit` reads once a round, before deciding on each held item. */
type ExitMarket = ExitOfferRead & { pendingTransaction: boolean };

/** How long a measured loss stands in for a read that fails, before bidding stops. */
const LOSS_READ_GRACE_MS = 2 * 60_000;

/** How far before the latest fill read each round re-reads, for sales the API indexes late. */
const FILL_REREAD_MS = 60 * 60_000;
const HOUR_MS = 60 * 60_000;
/**
 * How many collections' trait bids a round advances: each takes four API reads, so a file with ten
 * on each of many collections would otherwise stretch every round and spend the API's request budget.
 */
const TRAIT_COLLECTIONS_PER_ROUND = 4;
/**
 * How far a collection's floor falls from its trait bids' last turn before they stop
 * waiting for the next one: a bid just under the old floor could otherwise pay more than the new one.
 */
const URGENT_FLOOR_DROP_PERCENT = 1;
/** How far either side of a loss window's start `readWindowFloors` also samples the floor. */
const WINDOW_FLOOR_SAMPLE_MS = HOUR_MS;
/** The most floor samples a `reference` is seeded from: one market read of a few dozen. */
const MAX_REFERENCE_SEED_SAMPLES = 72;

const fillKey = (fill: Fill) =>
  `${fill.slug}#${fill.tokenId}#${fill.side}#${fill.timestamp.getTime()}#${fill.price}`;

const scopeOf = (task: BidTask): BidScope => ({
  ...(task.kind === 'traitBid'
    ? { kind: 'trait' as const, trait: task.trait }
    : { kind: 'collection' as const }),
  slug: task.collection,
  venue: task.venue,
  ...(task.pricing.mode === 'level' && { levels: task.pricing.level }),
});

/**
 * Whether the round measured the loss itself, rather than not at all or by standing in an earlier
 * measure for a failed read: a `resaleBid` offer stands in for a loss cap only then.
 */
const freshlyMeasured = (loss: LossReport | undefined) =>
  loss?.status === 'measured' && loss.staleReason === undefined;

/**
 * Whether bidding on the collection `slug` stops for the loss: the wallet's or the collection's at
 * a cap, or not measured at all.
 */
const lossLimitReached = (loss: LossReport | undefined, slug: string) =>
  loss !== undefined &&
  (loss.status === 'unmeasured' ||
    loss.reached ||
    loss.collections.some((collection) => collection.slug === slug && collection.reached));

const bidOrder = (bid: OwnBid): LiveOrder => ({
  side: 'bid',
  id: bid.id,
  venue: bid.venue,
  tokenId: undefined,
  price: bid.price,
  remaining: remaining(bid),
  expiration: bid.expiration,
});

const listingOrder = (listing: OwnListing, tokenId: bigint): LiveOrder => ({
  side: 'listing',
  id: String(listing.id),
  venue: 'gondi',
  tokenId,
  price: listing.price,
  remaining: 1,
  expiration: listing.expiration,
});

/**
 * What a task's live bids commit against `exposureLimit`: the highest price times the most any one
 * may still buy. A ladder's offers share the top offer's WETH, and so do the leftovers of a task
 * that replaced its offer while the marketplace would not cancel the old one yet.
 */
const commitmentOf = (bids: OwnBid[]) => {
  const highestPrice = bids.reduce(
    (highest, bid) => (bid.price > highest ? bid.price : highest),
    0n,
  );
  const mostRemaining = Math.max(0, ...bids.map(remaining));
  return highestPrice * BigInt(mostRemaining);
};

/**
 * Which of a task's `activeBids` are `resaleBid` offers under `decision`: those `known` to be, and
 * any at a `resale` decision's price, such as one a restart adopts. Once the task bids as usual, one
 * at a price of its `ordinaryPrices` serves as that bid, and is a resale offer no longer.
 */
const resaleBidIdsOf = (
  activeBids: OwnBid[],
  known: ReadonlySet<string>,
  decision: Decision,
  ordinaryPrices: bigint[],
): ReadonlySet<string> =>
  new Set(
    activeBids
      .filter((bid) =>
        decision.type === 'bid'
          ? known.has(bid.id) && !ordinaryPrices.includes(bid.price)
          : known.has(bid.id) || (decision.type === 'resale' && bid.price === decision.price),
      )
      .map((bid) => bid.id),
  );

/**
 * The tasks that bid one collection's WETH together: the collection and trait bids of the same
 * collection share a key, every other task has its own.
 */
const exposureKey = (task: Task) =>
  task.kind === 'listing' ? `task:${task.id}` : `collection:${task.collection}`;

/**
 * Whether `run` and `other` share WETH against `exposureLimit`: bids of one collection in
 * different lanes (see `laneOf`). Each holds the same WETH, and the wallet's WETH balance, which
 * every bid checks its own price against, still stops a second buy that leaves too little of it.
 * Collection bids on one venue still add up, since they can fill one after another before the next
 * round counts the items.
 */
const sharesWeth = (run: TaskRun, other: TaskRun) =>
  exposureKey(run.task) === exposureKey(other.task) && laneOf(run.task) !== laneOf(other.task);

/**
 * What a bid shares its collection's WETH across: a collection bid its venue, so a GONDI and an
 * OpenSea bid count once, and each trait bid its own lane, so it counts once beside them too.
 */
const laneOf = (task: Task) => {
  if (task.kind === 'listing') return undefined;
  return task.kind === 'traitBid' ? `trait:${task.id}` : `venue:${task.venue}`;
};

/**
 * What `runs` commit together against `exposureLimit`: per collection, the most any one lane's
 * tasks commit, the lanes sharing WETH (see `sharesWeth`), summed over the collections.
 */
const exposureOf = (runs: TaskRun[]) => {
  const collections = new Map<string, Map<string | undefined, bigint>>();
  for (const run of runs) {
    const lanes = collections.get(exposureKey(run.task)) ?? new Map<string | undefined, bigint>();
    const lane = laneOf(run.task);
    lanes.set(lane, (lanes.get(lane) ?? 0n) + run.commitment);
    collections.set(exposureKey(run.task), lanes);
  }
  return [...collections.values()].reduce(
    (total, lanes) =>
      total + [...lanes.values()].reduce((most, sum) => (sum > most ? sum : most), 0n),
    0n,
  );
};

/** The waits that last until the wallet holds less or the loss window rolls over, not a round. */
const HOLDING_CAPS = new Set<WaitReason | ListingWaitReason>([
  'maxItemsHeld',
  'maxHeldValue',
  'lossLimit',
]);

/**
 * The waits a sale into a bid can end: it frees a `maxItems` slot, lowers what is held, and pays
 * WETH, which the task's balance and `exposureLimit` checks count.
 */
const WAITS_A_SALE_ENDS = new Set<WaitReason | ListingWaitReason>([
  'maxItemsHeld',
  'maxHeldValue',
  'insufficientBalance',
  'exposureLimit',
]);

/**
 * The cap a task is held back by: the reason it waits on, or the one its `resaleBid` offer stands
 * in for, so the exit guards treat a resale offer as the wait it replaces; `undefined` otherwise.
 */
const heldBackBy = (state: TaskState) =>
  state.status === 'waiting' ? state.reason : state.status === 'bidding' ? state.resale : undefined;

/** Whether the task is held back by what the wallet holds or has lost (`HOLDING_CAPS`). */
const isHeldBackByHolding = (state: TaskState) => {
  const reason = heldBackBy(state);
  return reason !== undefined && HOLDING_CAPS.has(reason);
};

/** Whether the task is held back by a cap a sale into a bid would not end (`WAITS_A_SALE_ENDS`). */
const isHeldBackPastSale = (state: TaskState) => {
  const reason = heldBackBy(state);
  return reason !== undefined && !WAITS_A_SALE_ENDS.has(reason);
};

/** Names `bids`, which the marketplace will not cancel yet, and when the last of them can be. */
const describeNotYetCancellable = (bids: OwnBid[]) => {
  const from = Math.max(...bids.map((bid) => bid.cancellableFrom?.getTime() ?? 0));
  const ids = bids.map((bid) => bid.id).join(', ');
  return `bids ${ids} cannot be cancelled before ${new Date(from).toISOString()}`;
};

const isTraitRun = (run: TaskRun) => run.task.kind === 'traitBid';
const isBidRun = (run: TaskRun): run is TaskRun<BidTask> => run.task.kind !== 'listing';
const isListingRun = (run: TaskRun): run is TaskRun<ListingTask> => run.task.kind === 'listing';

/**
 * Runs every task of a tasks file against a market, one round at a time: each round snapshots
 * every task that is not halted, in order (a disabled task starts halted and never runs), and carries out its `reconcile` decision. Tasks run one
 * after another rather than concurrently, so the exposure each one sees already counts the bids the
 * earlier ones placed this round. The trait bids of one collection are the exception: they count
 * against the exposure limit as the largest of them, never as their sum, so they run at once, where
 * the first of them sits in the file. With trait bids on more than `TRAIT_COLLECTIONS_PER_ROUND`
 * collections, the collections take turns, that many a round (`dueTraitCollections`), and one whose
 * floor fell does not wait for its turn (`floorFell`).
 *
 * With `wrapEth`, each round, once the loss is measured and before any task advances, wraps ETH
 * into WETH when the bids are short of it (`topUpWeth`).
 *
 * With `lossLimits`, each round first measures the wallet's loss from its fills and emits it as
 * `loss`; while the wallet's is at a cap, or cannot be measured, every bid task withdraws its bids
 * and waits (`lossLimit`), and while a collection's is at a cap of `perCollection`, its bid tasks
 * do; listings run on.
 *
 * A failing round leaves the task's bid as it is and is retried on the next round; nothing is
 * placed from a snapshot that could not be read whole. Listing tasks run in the same rounds but
 * never cancel and never count against the exposure limit, which only bids draw on.
 *
 * A listing task with `bidExit` first offers each held item to `decideExit`, at most one sale a
 * round, and lists only the items it did not sell; each sale or failed one is emitted as `exit`.
 * What each item cost comes from the fills `lossLimits` reads.
 *
 * A listing task with `openSeaListing` then mirrors each item's GONDI listing on OpenSea at a
 * markup (`decideMirror`), and cancels the OpenSea listings of items it no longer lists; each
 * listing, cancel or failure is emitted as `mirror`, and none of them changes what the item shows.
 *
 * A task with `reference` prices against its smoothed price too (`referenceOf`), and a listing
 * with `aboveCost` against what the item cost, from the same fills as `bidExit`, grossed up for the
 * collection's royalties and fees.
 *
 * A listing task with `loanOffer`, on a market that lends, then keeps one single-loan offer
 * against each item it lists, priced off the item's GONDI listing (`decideLoanOffer`), so a buyer
 * can buy it now and pay later, and hides the offers of items it no longer lists; each offer,
 * hide, wait or failure is emitted as `lend`. Loan offers draw on the wallet's WETH but not on
 * `exposureLimit`: a loan only starts as the item it lends against is bought from the wallet.
 */
export class Runner extends EventEmitter<RunnerEvents> {
  private readonly runs: TaskRun[];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private looping = false;
  private currentRound: Promise<void> = Promise.resolve();
  /** Every fill read since `lossLimits.since`, kept in memory so a round re-reads only the latest. */
  private readonly fillsRead = new Map<string, Fill>();
  private latestFill: Date | undefined;
  /** Each collection's floor when a loss window started, by `<slug>@<start>`, once its samples are past. */
  private readonly windowFloorsRead = new Map<string, bigint | null>();
  /**
   * The trait floor each item was last valued at. A sold item keeps its last one, which its sale is
   * measured against; a restart forgets it, and the sale is measured from the collection's floor.
   */
  private readonly traitFloorsRead: TraitFloors = new Map();
  /** The loss and profit the latest fresh round measured, and when; `undefined` when it could not. */
  private lastMeasured:
    | { loss: Extract<LossReport, { status: 'measured' }>; pnl: PnlReport; at: Date }
    | undefined;
  /** The items the fills read so far say the wallet bought and still holds, with their cost. */
  private positions: Position[] = [];
  /** The sales of items the wallet bought that the fills read so far, for `rebuyAfterSale`. */
  private sales: ClosedSale[] = [];
  /**
   * Each collection's sale terms as the latest loss measure read them, for `rebuyAfterSale` and
   * `coverFees`.
   */
  private readonly saleTermsRead = new Map<string, SaleTerms>();
  /**
   * How many sales into offers each task tried, by task id and UTC day, failed ones included so a
   * sale that keeps reverting cannot spend gas all day; in memory only.
   */
  private readonly exitsByDay = new Map<string, number>();
  /**
   * The items this run sold into offers, by `itemKey`, until the holdings index drops them: it
   * trails a sale by up to a minute, and such an item must not be sold or listed again meanwhile.
   * One held again after that was bought back.
   */
  private readonly exited = new Set<string>();
  /**
   * The `bidExit` sales this run made, by collection slug, while their `rebuyCooldownMinutes` last:
   * the collection's bids stay under what each brought in (`rebuyCeiling`). In memory only, so a
   * restart lifts the cooldown.
   */
  private readonly exitSales = new Map<string, ExitSale[]>();
  /**
   * The `openSeaListing` tasks whose latest read found OpenSea listings, or that placed one since: a
   * task that holds nothing
   * reads OpenSea again only while one may be left to cancel, which spares OpenSea's rate limit.
   */
  private readonly mirrored = new Set<string>();
  /**
   * The `loanOffer` tasks whose latest read found visible loan offers, or that signed one since: a
   * task that holds nothing reads its offers again only while one may be left to hide.
   */
  private readonly lending = new Set<string>();
  /**
   * When this run first found each listed item held, by `taskId#tokenId`: where a listing's
   * `decay` starts. In memory only, so a restart lists at the full price again.
   */
  private readonly listedSince = new Map<string, Date>();
  /**
   * Each task's smoothed prices for its `reference`, by task id and trait: the collection's is
   * seeded from the market's floor history the first time and a trait's starts at its first price,
   * then every price a round reads moves them. A collection's trait bids share one more, of the
   * collection's floor (`bidReferenceOf`). In memory only, so a restart starts them again.
   */
  private readonly references = new Map<string, ReferencePrice>();
  /** The `seedReference` reads in flight, by reference key: trait bids that share one run at once. */
  private readonly referenceSeeds = new Map<string, Promise<ReferencePrice | undefined>>();
  /**
   * Each collection's `ExitOfferRead` this round, by slug, so a `resaleBid` and the `bidExit` that
   * sells what it buys read the offer once between them; emptied at the start of every round.
   */
  private readonly exitOfferReads = new Map<string, Promise<ExitOfferRead>>();
  /**
   * Per collection, the task that last kept a `resaleBid` offer up there and what the wallet held,
   * as that task's snapshot counts it, when it did: that task holding more since means the offer
   * filled and its item is not sold yet, so no task on the collection puts another one up. Dropped
   * once that task bids as usual; in memory only, so after a restart only the `maxItems` check
   * stands in for it. `since` is when the offer went up: an item bought from then on is the one it
   * bought.
   */
  private readonly resaleHeldAt = new Map<string, { taskId: string; held: number; since: Date }>();
  /** The collection whose trait bids had the last turn (see `dueTraitCollections`). */
  private lastTraitTurn: string | undefined;
  /** When each collection's trait bids last had a turn, by slug, and the seconds since the turn before. */
  private readonly traitTurns = new Map<string, { at: Date; gapSeconds: number }>();
  /** Each collection's floor as a GONDI bid on it last read it, by slug. */
  private readonly lastFloors = new Map<string, bigint>();
  /** `lastFloors` as it was at the last turn of each collection's trait bids. */
  private readonly traitTurnFloors = new Map<string, bigint>();

  constructor(
    private readonly market: Market,
    private readonly file: TasksFile,
    private readonly startedAt: Date = new Date(),
    private readonly now: () => Date = () => new Date(),
  ) {
    super();
    this.runs = file.tasks.map((task) => ({
      task,
      state: task.enabled ? { status: 'starting' } : { status: 'halted', reason: 'disabled' },
      referenceFloor: null,
      commitment: 0n,
      resaleCommitment: 0n,
      resaleBidIds: new Set(),
      floorPrice: null,
      held: null,
      bestCompetingBid: null,
      lowestCompetingAsk: null,
      approved: null,
      targetPrice: null,
      orders: [],
    }));
  }

  /** Runs a round now, then one every `pollSeconds` until `stop`. */
  start() {
    this.looping = true;
    const loop = async () => {
      this.currentRound = this.round();
      await this.currentRound;
      if (this.looping) this.timer = setTimeout(loop, this.file.pollSeconds * 1_000);
    };
    void loop();
  }

  /**
   * Ends the loop; a round already under way finishes, and none follows it. Resolves once that
   * round has, so a caller that starts another runner after it cannot overlap the two.
   */
  stop() {
    this.looping = false;
    clearTimeout(this.timer);
    this.timer = undefined;
    return this.currentRound;
  }

  states() {
    return new Map(this.runs.map((run) => [run.task.id, run.state]));
  }

  /**
   * Counts what disabled bid tasks' leftover bids commit, then advances every task that is not
   * halted, withdraws what a halt left up (`withdrawHaltedBids`), and emits the round's
   * `RoundReport` as `round`.
   */
  async round() {
    const startedAt = this.now();
    this.exitOfferReads.clear();
    const { loss, pnl } = await this.reportLoss();
    if (this.file.lossLimits) {
      const ledger = ledgerOf([...this.fillsRead.values()], this.file.lossLimits.since);
      this.positions = ledger.positions;
      this.sales = ledger.sales;
    }
    await this.topUpWeth();
    for (const run of this.runs) {
      if (isBidRun(run) && !run.task.enabled) await this.countLeftBids(run);
    }
    const dueTraits = this.dueTraitCollections(loss);
    const traitCollections = new Set<string>();
    for (const run of this.runs) {
      const { collection } = run.task;
      if (!isTraitRun(run)) await this.advanceOrWithdraw(run, loss);
      else if (!traitCollections.has(collection)) {
        traitCollections.add(collection);
        if (dueTraits.has(collection) || this.floorFell(collection)) {
          await this.advanceTraits(collection, loss);
        }
      }
    }
    const topOfBook = await this.readTopOfBook();
    const finishedAt = this.now();
    this.emit('round', {
      finishedAt,
      durationMs: finishedAt.getTime() - startedAt.getTime(),
      exposureLimit: this.file.exposureLimit,
      committed: exposureOf(this.runs),
      lossLimits: this.file.lossLimits,
      loss,
      fills: [...this.fillsRead.values()],
      pnl,
      tasks: this.runs.map((run) => ({ ...run })),
      topOfBook,
    });
  }

  /** Advances the task, or withdraws what a halt left up. */
  private async advanceOrWithdraw(run: TaskRun, loss: LossReport | undefined) {
    if (run.state.status !== 'halted') await this.advance(run, loss);
    else if (isBidRun(run) && run.task.enabled && run.orders.length > 0) {
      await this.withdrawHaltedBids(run);
    }
  }

  private traitRunsOf(slug: string) {
    return this.runs.filter((run) => isTraitRun(run) && run.task.collection === slug);
  }

  /**
   * The collections whose trait bids advance this round: the next `TRAIT_COLLECTIONS_PER_ROUND` in
   * file order after the last turn, and any with a bid up that must not wait for its turn, as its
   * collection's loss is at a cap or a recent sale's cooldown now holds bids under its price.
   */
  private dueTraitCollections(loss: LossReport | undefined) {
    const slugs = [...new Set(this.runs.filter(isTraitRun).map((run) => run.task.collection))];
    const next = this.lastTraitTurn === undefined ? 0 : slugs.indexOf(this.lastTraitTurn) + 1;
    const turn = [...slugs.slice(next), ...slugs.slice(0, next)].slice(
      0,
      TRAIT_COLLECTIONS_PER_ROUND,
    );
    this.lastTraitTurn = turn.at(-1);
    const urgent = slugs.filter((slug) => {
      const orders = this.traitRunsOf(slug).flatMap((run) => run.orders);
      const ceiling = this.rebuyCeilingOf(slug);
      return (
        (orders.length > 0 && lossLimitReached(loss, slug)) ||
        (ceiling !== null && orders.some((order) => order.price > ceiling))
      );
    });
    return new Set([...turn, ...urgent]);
  }

  /** Gives the collection's trait bids their turn, all at once. */
  private async advanceTraits(slug: string, loss: LossReport | undefined) {
    const at = this.now();
    const previous = this.traitTurns.get(slug)?.at ?? at;
    this.traitTurns.set(slug, { at, gapSeconds: (at.getTime() - previous.getTime()) / 1_000 });
    await Promise.all(this.traitRunsOf(slug).map((run) => this.advanceOrWithdraw(run, loss)));
    const floor = this.lastFloors.get(slug);
    if (floor !== undefined) this.traitTurnFloors.set(slug, floor);
  }

  /**
   * Whether the collection's floor fell `URGENT_FLOOR_DROP_PERCENT` since its trait bids' last turn.
   * Between turns only the collection's own bid reads the floor, so without one this is never true.
   */
  private floorFell(slug: string) {
    const floor = this.lastFloors.get(slug);
    const turnFloor = this.traitTurnFloors.get(slug);
    return (
      floor !== undefined &&
      turnFloor !== undefined &&
      floor <= belowBy(turnFloor, URGENT_FLOOR_DROP_PERCENT)
    );
  }

  /**
   * The seconds until the task is next looked at, which its bids' refresh margin must outlast: the
   * poll interval, or for a trait bid the time its collection's last turn took to come round.
   */
  private pollSecondsOf(task: BidTask) {
    const gapSeconds =
      task.kind === 'traitBid' ? this.traitTurns.get(task.collection)?.gapSeconds ?? 0 : 0;
    return Math.max(this.file.pollSeconds, gapSeconds);
  }

  /**
   * The top of book of every task's collection, one collection after another, so a round adds
   * two reads per collection rather than a burst. A failed read leaves its collection out: the
   * dashboards show a gap, and the tasks, which never price from it, carry on.
   */
  private async readTopOfBook(): Promise<CollectionTopOfBook[]> {
    const { topOfBook } = this.market;
    if (!topOfBook) return [];
    const books: CollectionTopOfBook[] = [];
    for (const collection of new Set(this.runs.map((run) => run.task.collection))) {
      try {
        books.push({ collection, ...(await topOfBook.call(this.market, collection)) });
      } catch {
        continue;
      }
    }
    return books;
  }

  /**
   * The kill switch: stops the loop, waits out a round under way so it cannot place a bid after
   * the withdrawal, then withdraws every task's active bids and halts every task. Each task is
   * withdrawn on its own, so one that fails leaves the others' withdrawal intact, and the trait bids
   * of one collection at once, so a file of many still stops quickly; the failed ones are named in
   * the error thrown at the end and keep their state. A bid the marketplace will not cancel yet
   * (`cancellableFrom`) fails its task the same way, after the task's other bids are withdrawn, with
   * when to retry. Listings stay live until they expire: cancelling one costs a transaction.
   */
  async cancelAll() {
    await this.stop();
    const failures: string[] = [];
    const traitCollections = new Set<string>();
    for (const run of this.runs) {
      const { collection } = run.task;
      if (!isTraitRun(run)) failures.push(...(await this.cancelRun(run)));
      else if (!traitCollections.has(collection)) {
        traitCollections.add(collection);
        const traitRuns = this.traitRunsOf(collection);
        failures.push(...(await Promise.all(traitRuns.map((each) => this.cancelRun(each)))).flat());
      }
    }
    if (failures.length > 0) {
      throw new Error(`could not withdraw the bids of ${failures.join('; ')}`);
    }
  }

  /** Withdraws one task for `cancelAll` and halts it, and returns why it could not, if it could not. */
  private async cancelRun(run: TaskRun): Promise<string[]> {
    try {
      if (isBidRun(run)) {
        const left = await this.withdrawActiveBids(run);
        if (left.length > 0) return [`${run.task.id}: ${describeNotYetCancellable(left)}`];
      } else if (isListingRun(run)) await this.hideLoanOffers(run.task);
      this.update(run, { status: 'halted', reason: 'cancelledAll' });
      return [];
    } catch (error) {
      if (!isBidRun(run)) this.update(run, { status: 'halted', reason: 'cancelledAll' });
      return [`${run.task.id}: ${String(error)}`];
    }
  }

  /**
   * Measures the loss against `lossLimits`, and emits it, with the profit; both `undefined`
   * without `lossLimits`. A read that fails within `LOSS_READ_GRACE_MS` of one that worked reports
   * that one's loss, marked with `staleReason`, so a dropped connection does not withdraw every
   * bid; past it, the loss is unmeasured and the bidding stops. Only a fresh measure stands in:
   * a round whose loss could not be valued forgets the earlier one.
   */
  private async reportLoss(): Promise<{
    loss: LossReport | undefined;
    pnl: PnlReport | undefined;
  }> {
    const limits = this.file.lossLimits;
    if (!limits) return { loss: undefined, pnl: undefined };
    let report: { loss: LossReport; pnl: PnlReport | undefined };
    try {
      report = this.remember(await this.measureLoss(limits));
    } catch (error) {
      report = this.lossAfterFailedRead(String(error));
    }
    this.emit('loss', report.loss);
    return report;
  }

  /**
   * Keeps a fresh `report` as `lastMeasured`, or forgets the earlier one when its loss could not
   * be valued, and returns it.
   */
  private remember(report: { loss: LossReport; pnl: PnlReport }) {
    this.lastMeasured =
      report.loss.status === 'measured'
        ? { loss: report.loss, pnl: report.pnl, at: this.now() }
        : undefined;
    return report;
  }

  /** What a round whose loss read failed for `reason` reports: see `reportLoss`. */
  private lossAfterFailedRead(reason: string): { loss: LossReport; pnl: PnlReport | undefined } {
    const last = this.lastMeasured;
    if (!last || this.now().getTime() - last.at.getTime() > LOSS_READ_GRACE_MS) {
      this.lastMeasured = undefined;
      return { loss: { status: 'unmeasured', reason }, pnl: undefined };
    }
    return { loss: { ...last.loss, staleReason: reason }, pnl: last.pnl };
  }

  /**
   * The loss and the profit since `limits.since`. The loss reads the terms it needs all or
   * nothing, as a failed read must stop the bidding; the profit also reads the collections of
   * older sales and leaves out one whose terms fail, so a gauge never stops the bidding.
   */
  private async measureLoss(limits: LossLimits) {
    const now = this.now();
    const [fills, ethUsd] = await Promise.all([
      this.readFills(limits.since),
      this.market.ethUsdPrice(),
    ]);
    const ledger = ledgerOf(fills, limits.since);
    const valued = valuedCollections(ledger, now);
    const terms = new Map(
      await Promise.all(
        valued.map(async (slug) => [slug, await this.market.saleTerms(slug)] as const),
      ),
    );
    const windowFloors = await this.readWindowFloors(carriedCollections(ledger, now), now);
    await this.readTraitFloors(ledger.positions);
    const traitFloors = this.traitFloorsRead;
    const loss = lossReport({ ledger, terms, ethUsd, now, limits, windowFloors, traitFloors });
    const older = tradedCollections(ledger).filter((slug) => !valued.includes(slug));
    const olderTerms = await Promise.allSettled(older.map((slug) => this.market.saleTerms(slug)));
    for (const [index, result] of olderTerms.entries()) {
      if (result.status === 'fulfilled') terms.set(older[index], result.value);
    }
    for (const [slug, slugTerms] of terms) this.saleTermsRead.set(slug, slugTerms);
    const collections = pnlOf(ledger, terms, traitFloors);
    return { loss, pnl: { ethUsd, collections, sales: salesWithProfit(ledger, terms) } };
  }

  /**
   * Reads into `traitFloorsRead` the floor of each held item with a trait the tasks file names, in
   * a trait bid or a listing's `traits`: the highest of its traits' cheapest listings by another
   * wallet. An item with none, or whose trait's read fails, is left to the collection's floor, which
   * only values it lower.
   */
  private async readTraitFloors(positions: Position[]) {
    const reads = await Promise.allSettled(
      [...new Set(positions.map((position) => position.slug))].flatMap((slug) =>
        this.traitsOf(slug).map(async (trait) => ({
          slug,
          listing: await this.market.traitListing?.(slug, trait),
        })),
      ),
    );
    const listings = reads.flatMap((read) => (read.status === 'fulfilled' ? [read.value] : []));
    for (const position of positions) {
      const asks = listings
        .filter(
          ({ slug, listing }) => slug === position.slug && listing?.held.includes(position.tokenId),
        )
        .map(({ listing }) => listing?.lowestCompetingAsk ?? 0n);
      const floor = highestOf([0n, ...asks]);
      if (floor > 0n) this.traitFloorsRead.set(itemKey(position), floor);
      else this.traitFloorsRead.delete(itemKey(position));
    }
  }

  /** The traits of the collection the tasks file names, each once. */
  private traitsOf(slug: string): Trait[] {
    const traits = this.file.tasks
      .filter((task) => task.collection === slug)
      .flatMap((task) =>
        task.kind === 'traitBid' ? [task.trait] : task.kind === 'listing' ? task.traits ?? [] : [],
      );
    return traits.filter(
      (trait, index) =>
        traits.findIndex(({ type, value }) => type === trait.type && value === trait.value) ===
        index,
    );
  }

  /**
   * Each of `slugs`' floor at the start of `now`'s day and week, which `lossReport` values carried
   * items against: the largest of the samples `WINDOW_FLOOR_SAMPLE_MS` either side of each start,
   * up to `now`, so one dust print at the boundary cannot shrink the loss; a larger start only
   * counts more. A start is cached once all its samples are past. A collection whose read fails is
   * left out, so its items count against their cost, the whole loss: a failed read never makes the
   * loss look smaller.
   */
  private async readWindowFloors(slugs: string[], now: Date) {
    const starts = [dayStart(now), weekStart(now)];
    const samplesOf = (start: Date) =>
      [-WINDOW_FLOOR_SAMPLE_MS, 0, WINDOW_FLOOR_SAMPLE_MS].map(
        (offset) => new Date(Math.min(start.getTime() + offset, now.getTime())),
      );
    const settled = (start: Date) => start.getTime() + WINDOW_FLOOR_SAMPLE_MS <= now.getTime();
    const keyOf = (slug: string, start: Date) => `${slug}@${start.getTime()}`;
    const results = await Promise.allSettled(
      slugs.map(async (slug) => {
        const floors = new Map(
          starts.map((start) => [start.getTime(), this.windowFloorsRead.get(keyOf(slug, start))]),
        );
        const missing = starts.filter((start) => floors.get(start.getTime()) === undefined);
        if (missing.length > 0) {
          if (!this.market.floorHistory) throw new Error('the market keeps no floor history');
          const samples = await this.market.floorHistory(slug, missing.flatMap(samplesOf));
          missing.forEach((start, index) => {
            const floor = samples
              .slice(index * 3, index * 3 + 3)
              .reduce<
                bigint | null
              >((largest, sample) => (sample !== null && (largest === null || sample > largest) ? sample : largest), null);
            floors.set(start.getTime(), floor);
            if (settled(start)) this.windowFloorsRead.set(keyOf(slug, start), floor);
          });
        }
        const [day, week] = starts.map((start) => floors.get(start.getTime()) ?? null);
        return [slug, { day, week }] as const;
      }),
    );
    return new Map<string, PerWindow<bigint | null>>(
      results.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : [])),
    );
  }

  /**
   * The wallet's fills since `since`. The first round reads them all; later ones read only from
   * an hour before the latest fill already read, so the cost of a round does not grow with the
   * ledger, and add what they had not read yet. A restart reads them all again.
   */
  private async readFills(since: Date) {
    const from = this.latestFill
      ? new Date(Math.max(since.getTime(), this.latestFill.getTime() - FILL_REREAD_MS))
      : since;
    for (const fill of await this.market.fills(from)) {
      this.fillsRead.set(fillKey(fill), fill);
      if (!this.latestFill || fill.timestamp > this.latestFill) this.latestFill = fill.timestamp;
    }
    return [...this.fillsRead.values()];
  }

  /**
   * With `wrapEth`, wraps the ETH `wrapAmount` decides before any bid is placed, so the round's
   * bids see the WETH it adds, and emits what it did as `wrap`. A failure is reported and the
   * round goes on: the bids then wait on the WETH they lack, as they would without `wrapEth`.
   * Nothing is wrapped while the wallet has a transaction unmined, such as a wrap that timed out,
   * since the balances do not count it yet and a second wrap would double it.
   */
  private async topUpWeth() {
    const settings = this.file.wrapEth;
    if (!settings) return;
    try {
      const { eth, weth, pending } = await this.market.walletBalances();
      if (pending) return;
      const amount = wrapAmount({
        eth,
        weth,
        target: this.file.exposureLimit,
        keepEth: settings.keepEth,
      });
      if (amount === 0n) return;
      await this.market.wrapEth(amount);
      this.emit('wrap', { status: 'wrapped', amount });
    } catch (error) {
      this.emit('wrap', { status: 'failed', error: String(error) });
    }
  }

  private async advance(run: TaskRun, loss: LossReport | undefined) {
    try {
      if (isBidRun(run)) await this.advanceBid(run, loss);
      if (isListingRun(run)) {
        if (run.task.tokenId === undefined) await this.advanceInventory(run);
        else await this.advanceListing(run, run.task.tokenId);
      }
    } catch (error) {
      const failures = run.state.status === 'failing' ? run.state.failures + 1 : 1;
      this.update(run, { status: 'failing', error: String(error), failures });
    }
  }

  /**
   * A disabled bid task never reconciles, but the bids it left up (disabling cancels nothing) still
   * commit WETH, so each round reads them and counts them against `exposureLimit`, until they fill,
   * expire or are cancelled. A failed read keeps the last count.
   */
  private async countLeftBids(run: TaskRun<BidTask>) {
    try {
      const snapshot = await this.market.snapshot(scopeOf(run.task), this.startedAt);
      this.book(
        run,
        snapshot.ownBids.filter((bid) => bid.active),
      );
    } catch {
      return;
    }
  }

  /**
   * Withdraws the bids a halt left up because the marketplace would not cancel them yet
   * (`cancellableFrom`), each once it can, so a halted task keeps nothing up past that. A failed
   * read or cancel keeps the task halted and is retried on the next round.
   */
  private async withdrawHaltedBids(run: TaskRun<BidTask>) {
    try {
      await this.withdrawActiveBids(run);
    } catch {
      return;
    }
  }

  private async advanceBid(run: TaskRun<BidTask>, loss: LossReport | undefined) {
    const snapshot = await this.market.snapshot(scopeOf(run.task), this.startedAt);
    if (!isCrossed(snapshot.floorPrice, snapshot.bestCompetingBid)) {
      run.referenceFloor ??= snapshot.floorPrice;
    }
    if (run.task.venue === 'gondi' && snapshot.collectionFloorPrice !== null) {
      this.lastFloors.set(run.task.collection, snapshot.collectionFloorPrice);
    }
    run.floorPrice = snapshot.floorPrice;
    run.held = snapshot.held;
    run.bestCompetingBid = snapshot.bestCompetingBid;
    const referencePrice = await this.bidReferenceOf(run.task, snapshot);
    const ceiling = this.rebuyCeilingOf(run.task.collection);
    const ordinaryPrices = offerPrices(rebuyCapped(run.task, ceiling), snapshot, referencePrice);
    run.targetPrice = ordinaryPrices.at(0) ?? null;
    const input = {
      rebuyCeiling: ceiling,
      referencePrice,
      task: run.task,
      snapshot,
      now: this.now(),
      pollSeconds: this.pollSecondsOf(run.task),
      referenceFloor: run.referenceFloor,
      exposureAvailable: this.file.exposureLimit - this.committedByOthers(run),
      lossLimitReached: lossLimitReached(loss, run.task.collection),
    };
    let decision: Decision = reconcile({ ...input, resalePrice: null });
    if (
      decision.type === 'wait' &&
      isResaleWait(decision.reason) &&
      (decision.reason !== 'lossLimit' || freshlyMeasured(loss)) &&
      run.task.resaleBid
    ) {
      decision = reconcile({
        ...input,
        resalePrice: await this.resalePriceOf(run, snapshot, ceiling),
      });
    }
    run.resaleBidIds = resaleBidIdsOf(
      snapshot.ownBids.filter((bid) => bid.active),
      run.resaleBidIds,
      decision,
      ordinaryPrices,
    );
    const slug = run.task.collection;
    if (decision.type === 'resale') {
      const earlier = this.resaleHeldAt.get(slug);
      const stillUp = earlier?.taskId === run.task.id && earlier.held === snapshot.held;
      this.resaleHeldAt.set(slug, {
        taskId: run.task.id,
        held: snapshot.held,
        since: stillUp ? earlier.since : this.now(),
      });
    }
    if (decision.type === 'bid' && this.resaleHeldAt.get(slug)?.taskId === run.task.id) {
      this.resaleHeldAt.delete(slug);
    }
    const cancelled = new Set(decision.cancel.map((bid) => bid.id));
    const leftUp = snapshot.ownBids.filter((bid) => bid.active && !cancelled.has(bid.id));
    const placements = decision.type === 'bid' || decision.type === 'resale' ? decision.place : [];
    for (const { price, quantity } of placements) {
      const placed = await this.market.placeBid({
        scope: scopeOf(run.task),
        price,
        quantity,
        expiration: new Date(this.now().getTime() + run.task.expirationMinutes * 60_000),
      });
      leftUp.push(placed);
      if (decision.type === 'resale') {
        run.resaleBidIds = new Set([...run.resaleBidIds, placed.id]);
      }
      this.book(run, leftUp);
    }
    if (decision.cancel.length > 0) await this.market.cancelBids(decision.cancel);
    this.book(run, leftUp);
    if ((decision.type === 'bid' || decision.type === 'resale') && leftUp.length > 0) {
      const top = leftUp.reduce((best, bid) => (bid.price > best.price ? bid : best));
      this.update(run, {
        status: 'bidding',
        bidId: top.id,
        price: top.price,
        offers: leftUp.length,
        ...(decision.type === 'resale' && { resale: decision.reason }),
      });
    }
    if (decision.type === 'wait') this.update(run, { status: 'waiting', reason: decision.reason });
    if (decision.type === 'halt') this.update(run, { status: 'halted', reason: decision.reason });
  }

  /**
   * Books `bids`, the task's bids still live once its decision is carried out, as its orders and
   * its commitment: a bid the marketplace would not cancel yet stays up through a `wait` or beside
   * a kept bid, and still counts against `exposureLimit` for every other task. The task's
   * `resaleBid` offers (`resaleBidIds`) count against `resaleLimit` instead, for as long as they
   * are live.
   */
  private book(run: TaskRun, bids: OwnBid[]) {
    const isResale = (bid: OwnBid) => run.resaleBidIds.has(bid.id);
    run.commitment = commitmentOf(bids.filter((bid) => !isResale(bid)));
    run.resaleCommitment = commitmentOf(bids.filter(isResale));
    run.orders = bids.map(bidOrder);
  }

  /**
   * Withdraws the task's active bids the marketplace will cancel now, then books and returns the
   * ones it will not cancel yet (`cancellableFrom`). A failed read or cancel throws and books
   * nothing.
   */
  private async withdrawActiveBids(run: TaskRun<BidTask>) {
    const snapshot = await this.market.snapshot(scopeOf(run.task), this.startedAt);
    const active = snapshot.ownBids.filter((bid) => bid.active);
    const withdrawable = cancellableAt(active, this.now());
    if (withdrawable.length > 0) await this.market.cancelBids(withdrawable);
    const left = active.filter((bid) => !withdrawable.includes(bid));
    this.book(run, left);
    return left;
  }

  /**
   * The price of the task's `resaleBid` offer this round, or `null` when it keeps none: without a
   * `resaleLimit` or an enabled listing with `bidExit` on the collection (the desktop app drops
   * every `bidExit`), once that `bidExit` has tried its `maxPerDay` sales today, while the wallet
   * holds more than when a task last kept one up on the collection (`resaleHeldAt`) or more than `maxItems` (an
   * item an earlier offer bought is not sold yet), while another task
   * keeps one on the collection, when the offer or the gas cannot be read, when the best other bid
   * is on the task's own venue (an offer under it there never fills, so a task on the other venue
   * keeps the collection's resale offer), or when the price does not fit in what `resaleLimit` has
   * left.
   */
  private async resalePriceOf(
    run: TaskRun<BidTask>,
    snapshot: BidSnapshot,
    ceiling: bigint | null,
  ) {
    const task = rebuyCapped(run.task, ceiling);
    const exitTask = resaleExitOf(this.file, task.collection);
    const exit = exitTask?.bidExit;
    if (!task.resaleBid || this.file.resaleLimit === undefined || !exitTask || !exit) return null;
    const dayKey = `${exitTask.id}#${dayStart(this.now()).toISOString()}`;
    const others = this.runs.filter((other) => other !== run);
    if (
      this.resaleItemUnsold(task.collection) ||
      (this.exitsByDay.get(dayKey) ?? 0) >= exit.maxPerDay ||
      (task.maxItems !== undefined && snapshot.held > task.maxItems) ||
      others.some(
        (other) => other.task.collection === task.collection && other.resaleCommitment > 0n,
      )
    ) {
      return null;
    }
    let read: ExitOfferRead;
    try {
      read = await this.readExitOffer(task.collection);
    } catch {
      return null;
    }
    if (read.offer?.venue === task.venue) return null;
    const price = resalePrice({
      ...read,
      maxGasGwei: exit.maxGasGwei,
      marginPercent: task.resaleBid.marginPercent,
      floorPrice: snapshot.floorPrice,
      maxPrice: task.maxPrice,
      priceStep: snapshot.priceStep,
    });
    const room =
      this.file.resaleLimit - others.reduce((total, other) => total + other.resaleCommitment, 0n);
    return price !== null && price <= room ? price : null;
  }

  /**
   * The most the collection's bids may pay now (`rebuyCeiling`): under its `bidExit` sales, dropping
   * those whose cooldown has run out, and under the cooldowns an enabled listing task's
   * `rebuyAfterSale` puts on its sales (`saleCooldowns`). A sale of a collection whose terms no loss
   * measure has read yet counts at its full price. `null` when no cooldown is left.
   */
  private rebuyCeilingOf(slug: string) {
    const now = this.now();
    const sales = (this.exitSales.get(slug) ?? []).filter((sale) => sale.until > now);
    if (sales.length === 0) this.exitSales.delete(slug);
    else this.exitSales.set(slug, sales);
    const rule = rebuyAfterSaleOf(this.file, slug);
    const listingCooldowns = rule
      ? saleCooldowns(
          this.sales.filter((sale) => sale.slug === slug),
          this.saleTermsRead.get(slug)?.feeBps ?? 0n,
          rule,
          now,
        )
      : [];
    return rebuyCeiling([...sales, ...listingCooldowns], now);
  }

  /**
   * Whether the task that last kept a resale offer up on the collection holds more than it did
   * then, by its latest snapshot (see `resaleHeldAt`).
   */
  private resaleItemUnsold(slug: string) {
    const heldAt = this.resaleHeldAt.get(slug);
    const setter = heldAt && this.runs.find((run) => run.task.id === heldAt.taskId);
    return !!heldAt && !!setter && (setter.held ?? 0) > heldAt.held;
  }

  /** Whether the collection's latest `resaleBid` offer bought `position`, not sold again yet. */
  private boughtToResell(position: Position | undefined) {
    if (!position || !this.resaleItemUnsold(position.slug)) return false;
    const offer = this.resaleHeldAt.get(position.slug);
    return offer !== undefined && position.boughtAt >= offer.since;
  }

  /** The collection's `ExitOfferRead`, read once a round (see `exitOfferReads`). */
  private readExitOffer(slug: string) {
    const cached = this.exitOfferReads.get(slug);
    if (cached) return cached;
    const read = Promise.all([this.market.exitOffer(slug), this.market.gasPrice()]).then(
      ([offer, gasPrice]) => ({ offer, gasPrice }),
    );
    read.catch(() => this.exitOfferReads.delete(slug));
    this.exitOfferReads.set(slug, read);
    return read;
  }

  private async advanceListing(run: TaskRun<ListingTask>, tokenId: bigint) {
    const scope = { slug: run.task.collection, tokenId };
    const listingMarket = await this.market.listingMarket(scope.slug);
    const itemListing = await this.market.itemListing(scope, this.startedAt);
    run.lowestCompetingAsk = listingMarket.lowestCompetingAsk;
    run.approved = listingMarket.approved;
    const snapshot = { ...listingMarket, ...itemListing };
    const now = this.now();
    const decision = decideListing({
      task: run.task,
      snapshot,
      referencePrice: await this.listingReferenceOf(run.task, listingMarket),
      itemCost: await this.itemCostOf(run.task, tokenId),
      now,
      pollSeconds: this.file.pollSeconds,
      listedSince: this.listedSinceOf(run.task, tokenId, now, snapshot.owned),
    });
    if (decision.type === 'halt') {
      run.orders = [];
      this.update(run, { status: 'halted', reason: decision.reason });
      return;
    }
    const { state, listing } = await this.carryOutListing(run.task, scope, decision);
    run.orders = listing ? [listingOrder(listing, tokenId)] : [];
    this.update(run, state);
  }

  /**
   * Lists every item of the collection the wallet holds, each decided on its own. The collection is
   * read once and the items all at once, so a round costs about one item's latency rather than one
   * per item; an item that fails shows `failing` without holding up the others.
   */
  private async advanceInventory(run: TaskRun<ListingTask>) {
    const slug = run.task.collection;
    const [listingMarket, tokenIds, traitListings] = await Promise.all([
      this.market.listingMarket(slug),
      this.market.heldItems(slug),
      this.traitListingsOf(run.task),
    ]);
    const itemListings = await Promise.allSettled(
      tokenIds.map((tokenId) => this.market.itemListing({ slug, tokenId }, this.startedAt)),
    );
    run.lowestCompetingAsk = listingMarket.lowestCompetingAsk;
    run.approved = listingMarket.approved;
    const collectionReference = await this.listingReferenceOf(run.task, listingMarket);
    const traitReferences = await Promise.all(
      traitListings.map(async ({ trait, held, lowestCompetingAsk }) => ({
        held,
        referencePrice: await this.listingReferenceOf(
          run.task,
          { ...listingMarket, lowestCompetingAsk },
          trait,
        ),
      })),
    );
    const feeBps = tokenIds.length > 0 ? await this.feeBpsOf(run.task) : undefined;
    const heldKeys = new Set(tokenIds.map((tokenId) => `${run.task.id}#${tokenId}`));
    for (const key of this.listedSince.keys()) {
      if (key.startsWith(`${run.task.id}#`) && !heldKeys.has(key)) this.listedSince.delete(key);
    }
    const reportedKeys = new Set(tokenIds.map((tokenId) => itemKey({ slug, tokenId })));
    for (const key of this.exited) {
      if (key.startsWith(`${slug}#`) && !reportedKeys.has(key)) this.exited.delete(key);
    }
    const items: { tokenId: bigint; state: ListingItemState }[] = [];
    const orders: LiveOrder[] = [];
    const held = tokenIds.filter((tokenId) => !this.exited.has(itemKey({ slug, tokenId })));
    const mirrors =
      held.length > 0 || this.mirrored.has(run.task.id)
        ? await this.readMirrors(run.task)
        : undefined;
    const loanBook =
      held.length > 0 || this.lending.has(run.task.id)
        ? await this.readLoanBook(run.task)
        : undefined;
    const gondiListings = new Map<bigint, OwnListing[]>();
    const unlistedPrices = new Map<bigint, bigint>();
    const unread = new Set<bigint>();
    let exitMarket = held.length > 0 ? await this.readExitMarket(run.task) : undefined;
    for (const [index, tokenId] of tokenIds.entries()) {
      const itemListing = itemListings[index];
      const scope = { slug, tokenId };
      if (!held.includes(tokenId)) continue;
      const { market: itemMarket, pricedByTrait } = itemListingMarket(
        listingMarket,
        tokenId,
        traitListings,
      );
      const exited =
        exitMarket &&
        (await this.exitItem(run.task, scope, exitMarket, held.length, pricedByTrait));
      if (exited) exitMarket = undefined;
      if (exited?.status === 'sold') {
        const { venue, netPrice } = exited.offer;
        items.push({ tokenId, state: { status: 'sold', venue, netPrice } });
        continue;
      }
      if (itemListing.status === 'rejected') unread.add(tokenId);
      try {
        if (itemListing.status === 'rejected') throw itemListing.reason;
        const snapshot = {
          ...itemMarket,
          ...itemListing.value,
        };
        const now = this.now();
        const decision = decideInventoryItem({
          task: run.task,
          snapshot,
          referencePrice: itemReferencePrice(collectionReference, tokenId, traitReferences),
          itemCost: this.itemCost(slug, tokenId, feeBps),
          now,
          pollSeconds: this.file.pollSeconds,
          listedSince: this.listedSinceOf(run.task, tokenId, now, snapshot.owned),
        });
        if (!decision) continue;
        if (decision.type === 'wait' && decision.reason === 'tradingDisabled') {
          unlistedPrices.set(tokenId, decision.price);
        } else {
          gondiListings.set(tokenId, snapshot.ownListings);
        }
        const { state, listing } = await this.carryOutListing(run.task, scope, decision);
        items.push({ tokenId, state });
        if (listing) orders.push(listingOrder(listing, tokenId));
        if (listing) gondiListings.set(tokenId, [...snapshot.ownListings, listing]);
      } catch (error) {
        items.push({ tokenId, state: { status: 'failing', error: String(error) } });
      }
    }
    if (mirrors) await this.mirrorItems(run.task, mirrors, gondiListings, unlistedPrices, unread);
    if (loanBook) await this.lendItems(run.task, loanBook, gondiListings, unread);
    run.orders = orders;
    this.update(run, { status: 'listingInventory', items });
  }

  /**
   * The listings of the task's `traits` this round, none without them or on a market that cannot
   * tell, which lists every item against the whole collection.
   */
  private async traitListingsOf(task: ListingTask): Promise<TraitListing[]> {
    if (!task.traits || !this.market.traitListing) return [];
    const traitListing = this.market.traitListing.bind(this.market);
    return Promise.all(task.traits.map((trait) => traitListing(task.collection, trait)));
  }

  /**
   * The task's smoothed price after `sample`, the price this round read (`null` when it read none,
   * which leaves the price as it was), or `null` for a task without a `reference`. The first time
   * it is seeded from the collection's floor history over three half-lives, hourly at most, so a
   * restart does not start it over from today's floor; a `trait`'s price, which has no history, a
   * market without history, or a read that fails, starts it at the first sample instead. A listing
   * keeps one for each of its `traits` beside the collection's.
   */
  private async referenceOf(
    task: Task,
    sample: bigint | null,
    trait: Trait | undefined = task.kind === 'traitBid' ? task.trait : undefined,
  ): Promise<bigint | null> {
    if (!task.reference) return null;
    const { halfLifeHours } = task.reference;
    const key = JSON.stringify([task.id, trait?.type, trait?.value]);
    return this.smoothedPrice(key, sample, halfLifeHours, trait ? undefined : task.collection);
  }

  /**
   * The reference at `key` after `sample`, kept in `references`. The first time it is seeded from
   * the floor history of the collection `seedSlug`, or starts at `sample` without one.
   */
  private async smoothedPrice(
    key: string,
    sample: bigint | null,
    halfLifeHours: number,
    seedSlug: string | undefined,
  ): Promise<bigint | null> {
    const now = this.now();
    let reference = this.references.get(key);
    if (!reference && seedSlug !== undefined) {
      const seed = this.referenceSeeds.get(key) ?? this.seedReference(seedSlug, halfLifeHours, now);
      this.referenceSeeds.set(key, seed);
      reference = await seed;
      this.referenceSeeds.delete(key);
    }
    if (sample !== null) reference = nextReference(reference, sample, now, halfLifeHours);
    if (reference) this.references.set(key, reference);
    return reference?.price ?? null;
  }

  /**
   * A bid task's `referenceOf` the floor, which a crossed book leaves out. A trait bid with
   * `maxCollectionFloorPercent` trades at the collection's price, so it takes the lower of its
   * trait's average and the collection's, which has a history to seed from where the trait's starts
   * at the first floor read: a bid started right after a jump would otherwise follow it.
   */
  private async bidReferenceOf(task: BidTask, snapshot: BidSnapshot): Promise<bigint | null> {
    const { floorPrice, collectionFloorPrice, bestCompetingBid } = snapshot;
    const crossed = isCrossed(floorPrice, bestCompetingBid);
    const ownReference = await this.referenceOf(task, crossed ? null : floorPrice);
    if (
      !task.reference ||
      task.kind !== 'traitBid' ||
      task.maxCollectionFloorPercent === undefined
    ) {
      return ownReference;
    }
    const { halfLifeHours } = task.reference;
    const collectionReference = await this.smoothedPrice(
      JSON.stringify(['collection', task.collection, halfLifeHours]),
      isCrossed(collectionFloorPrice, bestCompetingBid) ? null : collectionFloorPrice,
      halfLifeHours,
      task.collection,
    );
    const references = [ownReference, collectionReference].filter((price) => price !== null);
    return references.length > 0 ? lowestOf(references) : null;
  }

  /**
   * A listing task's `referenceOf` the cheapest competing listing, of the collection or of one
   * `trait`, which a crossed book leaves out, as a dust ask would otherwise drag the average down.
   */
  private async listingReferenceOf(task: ListingTask, market: ListingMarket, trait?: Trait) {
    const crossed = isCrossed(market.lowestCompetingAsk, market.bestCompetingBid);
    return this.referenceOf(task, crossed ? null : market.lowestCompetingAsk, trait);
  }

  /** The collection's floor history folded into a `ReferencePrice`, or `undefined` without one. */
  private async seedReference(
    slug: string,
    halfLifeHours: number,
    now: Date,
  ): Promise<ReferencePrice | undefined> {
    if (!this.market.floorHistory) return undefined;
    const spanMs = 3 * halfLifeHours * HOUR_MS;
    const stepMs = Math.max(HOUR_MS, spanMs / MAX_REFERENCE_SEED_SAMPLES);
    const timestamps = Array.from(
      { length: Math.floor(spanMs / stepMs) },
      (_, index) => new Date(now.getTime() - spanMs + index * stepMs),
    );
    try {
      const floors = await this.market.floorHistory(slug, timestamps);
      return floors.reduce<ReferencePrice | undefined>(
        (reference, floor, index) =>
          floor === null
            ? reference
            : nextReference(reference, floor, timestamps[index], halfLifeHours),
        undefined,
      );
    } catch {
      return undefined;
    }
  }

  /** The royalties and fees a sale of the collection pays, for a listing with `aboveCost`. */
  private async feeBpsOf(task: ListingTask) {
    return task.aboveCost ? (await this.market.saleTerms(task.collection)).feeBps : undefined;
  }

  /** What the item cost and what its sale pays away, when the fills say what it cost. */
  private itemCost(
    slug: string,
    tokenId: bigint,
    feeBps: bigint | undefined,
  ): ItemCost | undefined {
    const position = this.positions.find((held) => held.slug === slug && held.tokenId === tokenId);
    return position && feeBps !== undefined ? { cost: position.cost, feeBps } : undefined;
  }

  private async itemCostOf(task: ListingTask, tokenId: bigint) {
    return this.itemCost(task.collection, tokenId, await this.feeBpsOf(task));
  }

  /**
   * When this run first found `tokenId` held for `task`, noting `now` the first time. An item not
   * held has no clock, so one that leaves the wallet and comes back starts again.
   */
  private listedSinceOf(task: ListingTask, tokenId: bigint, now: Date, owned: boolean) {
    const key = `${task.id}#${tokenId}`;
    if (!owned) {
      this.listedSince.delete(key);
      return now;
    }
    const since = this.listedSince.get(key) ?? now;
    this.listedSince.set(key, since);
    return since;
  }

  /**
   * With `openSeaListing` and an OpenSea key, the wallet's OpenSea listings of the collection, noted
   * in `mirrored`, and the fees `coverFees` evens out, read once for the round; `undefined`
   * otherwise, or when a read fails, which is reported as `mirror` and leaves the OpenSea listings
   * as they are this round.
   */
  private async readMirrors(task: ListingTask): Promise<MirrorBook | undefined> {
    const mirror = this.market.mirror;
    if (!task.openSeaListing || !mirror) return undefined;
    try {
      const listings = await mirror.mirrorListings(task.collection);
      if (listings.length > 0) this.mirrored.add(task.id);
      else this.mirrored.delete(task.id);
      const fees = task.openSeaListing.coverFees
        ? await this.mirrorFees(mirror, task.collection)
        : null;
      return { listings, fees };
    } catch (error) {
      this.emit('mirror', {
        status: 'failed',
        taskId: task.id,
        tokenId: undefined,
        error: String(error),
      });
      return undefined;
    }
  }

  /** What a sale pays on GONDI, as the loss measure read it when it did, and on `mirror`. */
  private async mirrorFees(mirror: MirrorVenue, slug: string): Promise<MirrorFees> {
    const terms = this.saleTermsRead.get(slug) ?? (await this.market.saleTerms(slug));
    return { gondiBps: terms.feeBps, mirrorBps: await mirror.mirrorFeeBps(slug) };
  }

  /**
   * Carries out `decideMirror` for every item the round listed or that has an OpenSea listing,
   * cancelling before placing; an item whose GONDI read failed is left as it is. `gondiListings`
   * holds each listed item's GONDI listings, and `unlistedPrices` the price of each item GONDI takes
   * no listing of, so an item missing from both (sold, moved, or no longer held) has its OpenSea
   * listings cancelled. Each item fails on its own, reported as `mirror`.
   */
  private async mirrorItems(
    task: ListingTask,
    { listings: mirrors, fees }: MirrorBook,
    gondiListings: Map<bigint, OwnListing[]>,
    unlistedPrices: Map<bigint, bigint>,
    unread: Set<bigint>,
  ) {
    const mirror = this.market.mirror;
    if (!task.openSeaListing || !mirror) return;
    const { markupPercent, expirationMinutes } = task.openSeaListing;
    const tokenIds = new Set([
      ...gondiListings.keys(),
      ...unlistedPrices.keys(),
      ...mirrors.map((item) => item.tokenId),
    ]);
    for (const tokenId of tokenIds) {
      if (unread.has(tokenId)) continue;
      const now = this.now();
      const decision = decideMirror({
        markupPercent,
        fees,
        gondiListings: gondiListings.get(tokenId) ?? [],
        unlistedPrice: unlistedPrices.get(tokenId),
        mirrors: mirrors.filter((item) => item.tokenId === tokenId),
        priceStep: mirror.priceStep,
        refreshMarginMs: refreshMarginMs(expirationMinutes, this.file.pollSeconds),
        now,
      });
      try {
        if (decision.cancel.length > 0) {
          await mirror.cancelMirrorListings(decision.cancel);
          this.emit('mirror', {
            status: 'cancelled',
            taskId: task.id,
            tokenId,
            count: decision.cancel.length,
          });
        }
        if (decision.place !== null) {
          await mirror.placeMirrorListing({
            scope: { slug: task.collection, tokenId },
            price: decision.place,
            expiration: new Date(now.getTime() + expirationMinutes * 60_000),
          });
          this.mirrored.add(task.id);
          this.emit('mirror', {
            status: 'listed',
            taskId: task.id,
            tokenId,
            price: decision.place,
          });
        }
      } catch (error) {
        this.emit('mirror', { status: 'failed', taskId: task.id, tokenId, error: String(error) });
      }
    }
  }

  /**
   * With `loanOffer` on a market that lends, the wallet's loan offers on the collection and its
   * WETH, read once for the round; `undefined` otherwise, or when the read fails, which is reported
   * as `lend` and leaves the offers as they are this round.
   */
  private async readLoanBook(task: ListingTask): Promise<LoanBook | undefined> {
    if (!task.loanOffer || !this.market.loans) return undefined;
    try {
      const book = await this.market.loans.loanBook(task.collection);
      const now = this.now();
      if (book.offers.some((offer) => isVisibleLoanOffer(offer, now))) this.lending.add(task.id);
      else this.lending.delete(task.id);
      return book;
    } catch (error) {
      this.emit('lend', {
        status: 'failed',
        taskId: task.id,
        tokenId: undefined,
        error: String(error),
      });
      return undefined;
    }
  }

  /**
   * Carries out `decideLoanOffer` for every item the round listed or that has a loan offer, hiding
   * after signing, as a bid is placed before the old one is cancelled; an item whose GONDI read
   * failed is left as it is. An item missing from `gondiListings` (sold, moved, or no longer held)
   * has its visible offers hidden. Each item fails on its own, reported as `lend`.
   */
  private async lendItems(
    task: ListingTask,
    book: LoanBook,
    gondiListings: Map<bigint, OwnListing[]>,
    unread: Set<bigint>,
  ) {
    const loans = this.market.loans;
    if (!task.loanOffer || !loans) return;
    const { expirationMinutes } = task.loanOffer;
    const tokenIds = new Set([
      ...gondiListings.keys(),
      ...book.offers.map((offer) => offer.tokenId),
    ]);
    for (const tokenId of tokenIds) {
      if (unread.has(tokenId)) continue;
      const now = this.now();
      const decision = decideLoanOffer({
        terms: task.loanOffer,
        minPrice: task.minPrice,
        gondiListings: gondiListings.get(tokenId) ?? [],
        offers: book.offers.filter((offer) => offer.tokenId === tokenId),
        balance: book.balance,
        allowance: book.allowance,
        refreshMarginMs: refreshMarginMs(expirationMinutes, this.file.pollSeconds),
        now,
      });
      try {
        if (decision.type === 'place') {
          await loans.placeLoanOffer({
            scope: { slug: task.collection, tokenId },
            ...decision.terms,
            expiration: new Date(now.getTime() + expirationMinutes * 60_000),
          });
          this.lending.add(task.id);
          this.emit('lend', { status: 'offered', taskId: task.id, tokenId, ...decision.terms });
        }
        if (decision.type === 'wait' && decision.reason !== 'notListed') {
          this.emit('lend', {
            status: 'waiting',
            taskId: task.id,
            tokenId,
            reason: decision.reason,
          });
        }
        if (decision.hide.length > 0) {
          await loans.hideLoanOffers(decision.hide);
          this.emit('lend', {
            status: 'hidden',
            taskId: task.id,
            tokenId,
            count: decision.hide.length,
          });
        }
      } catch (error) {
        this.emit('lend', { status: 'failed', taskId: task.id, tokenId, error: String(error) });
      }
    }
  }

  /** Hides every visible loan offer of a `loanOffer` task, for `cancelAll`; they lend until they expire. */
  private async hideLoanOffers(task: ListingTask) {
    if (!task.loanOffer || !this.market.loans) return;
    const now = this.now();
    const { offers } = await this.market.loans.loanBook(task.collection);
    const visible = offers.filter((offer) => isVisibleLoanOffer(offer, now));
    if (visible.length > 0) await this.market.loans.hideLoanOffers(visible);
    this.lending.delete(task.id);
  }

  /**
   * Carries out a listing decision for one item: what the item shows, and its live listing, which a
   * `needsOnChainCancel` wait still leaves up.
   */
  private async carryOutListing(
    task: ListingTask,
    scope: ListingScope,
    decision: Exclude<ListingDecision, { type: 'halt' }>,
  ): Promise<{
    state: Exclude<ListingItemState, { status: 'failing' | 'sold' }>;
    listing: OwnListing | undefined;
  }> {
    if (decision.type === 'wait') {
      return { state: { status: 'waiting', reason: decision.reason }, listing: decision.listing };
    }
    const listing =
      decision.type === 'keep'
        ? decision.listing
        : await this.market.placeListing({
            scope,
            price: decision.price,
            expiration: new Date(this.now().getTime() + task.expirationMinutes * 60_000),
          });
    return { state: { status: 'listing', listingId: listing.id, price: listing.price }, listing };
  }

  /**
   * With `bidExit`, the best bid of GONDI and OpenSea, the gas price and whether a transaction is
   * unmined, read once for the round; `undefined` without it, or when a read fails, which is reported as `exit`
   * and leaves the items to their listings.
   */
  private async readExitMarket(task: ListingTask): Promise<ExitMarket | undefined> {
    if (!task.bidExit) return undefined;
    try {
      const [{ offer, gasPrice }, balances] = await Promise.all([
        this.readExitOffer(task.collection),
        this.market.walletBalances(),
      ]);
      return { offer, gasPrice, pendingTransaction: balances.pending };
    } catch (error) {
      this.emit('exit', {
        status: 'failed',
        taskId: task.id,
        tokenId: undefined,
        error: String(error),
      });
      return undefined;
    }
  }

  /**
   * Sells the held item into the round's offer when `decideExit` says so, and reports it as
   * `exit`; what it tried, or `undefined` when it held. A failed sale counts against `maxPerDay`,
   * is reported, and the item goes on to its listing; either way the round tries no other item.
   */
  private async exitItem(
    task: ListingTask,
    scope: ListingScope,
    exitMarket: ExitMarket,
    held: number,
    pricedByTrait: boolean,
  ) {
    const exit = task.bidExit;
    if (!exit) return undefined;
    const now = this.now();
    const dayKey = `${task.id}#${dayStart(now).toISOString()}`;
    const position = this.positions.find(
      (held) => held.slug === scope.slug && held.tokenId === scope.tokenId,
    );
    const decision = decideExit({
      exit,
      minPrice: task.minPrice,
      position,
      pricedByTrait,
      boughtToResell: this.boughtToResell(position),
      ...exitMarket,
      ownTopBid: this.ownTopBid(task.collection, held),
      bidsFull: this.bidsFull(task.collection, held),
      soldToday: this.exitsByDay.get(dayKey) ?? 0,
      now,
    });
    if (decision.type === 'hold') return undefined;
    this.exitsByDay.set(dayKey, (this.exitsByDay.get(dayKey) ?? 0) + 1);
    try {
      await this.market.sellToOffer({
        scope,
        offer: decision.offer,
        minProceeds: decision.minProceeds,
      });
    } catch (error) {
      this.emit('exit', {
        status: 'failed',
        taskId: task.id,
        tokenId: scope.tokenId,
        error: String(error),
      });
      return { status: 'failed' as const };
    }
    this.exited.add(itemKey(scope));
    if (exit.rebuyCooldownMinutes > 0) {
      const until = new Date(now.getTime() + exit.rebuyCooldownMinutes * 60_000);
      const sales = this.exitSales.get(scope.slug) ?? [];
      this.exitSales.set(scope.slug, [...sales, { proceeds: decision.proceeds, until }]);
    }
    this.emit('exit', {
      status: 'sold',
      taskId: task.id,
      tokenId: scope.tokenId,
      venue: decision.offer.venue,
      netPrice: decision.offer.netPrice,
      reason: decision.reason,
    });
    return { status: 'sold' as const, offer: decision.offer };
  }

  /**
   * Whether no bid task on the collection can buy another item, so a held one may be sold at a
   * loss. A task cannot buy once it is halted (disabled, `filled`, `floorMoved`, cancelled), while it
   * waits on what it holds or has lost (`HOLDING_CAPS`), or keeps a `resaleBid` offer in place of
   * such a wait (`heldBackBy`), or once `held` items reach its `maxItems`; a collection with no bid
   * task cannot buy either. A wait on balance, allowance or exposure passes,
   * so it does not count.
   */
  private bidsFull(slug: string, held: number) {
    return !this.runs
      .filter(isBidRun)
      .filter((run) => run.task.collection === slug)
      .some(
        (run) =>
          run.state.status !== 'halted' &&
          !isHeldBackByHolding(run.state) &&
          (run.task.maxItems === undefined || held < run.task.maxItems),
      );
  }

  /**
   * The most the bid tasks on the collection pay for an item, on any venue, now or once a sale
   * makes room: their live bids, and the `targetPrice` of each task that bids, or waits only on
   * what the sale ends (`WAITS_A_SALE_ENDS`), as long as one fewer than `held` items is under its
   * `maxItems`. A task waiting on `maxItemsHeld` has withdrawn its bids, bids its target price
   * again the round after a sale, and a seller could hand the same item straight back into it. A
   * halted task, one waiting on what a sale leaves as it is (`lossLimit`, allowance, a crossed
   * book), and one still at its `maxItems` after the sale stay out.
   */
  private ownTopBid(slug: string, held: number) {
    const runs = this.runs.filter(isBidRun).filter((run) => run.task.collection === slug);
    const targets = runs
      .filter(
        (run) =>
          run.state.status !== 'halted' &&
          !isHeldBackPastSale(run.state) &&
          (run.task.maxItems === undefined || held - 1 < run.task.maxItems),
      )
      .flatMap((run) => (run.targetPrice === null ? [] : [run.targetPrice]));
    return [...runs.flatMap((run) => run.orders.map((order) => order.price)), ...targets].reduce<
      bigint | null
    >((top, price) => (top === null || price > top ? price : top), null);
  }

  /**
   * What every other task's live bids commit against `exposureLimit`, before `current` bids: the
   * tasks that share WETH with it (see `sharesWeth`) are left out, since its bid takes no more WETH
   * than theirs already does, and the rest are counted by `exposureOf`.
   */
  private committedByOthers(current: TaskRun) {
    return exposureOf(this.runs.filter((run) => run !== current && !sharesWeth(run, current)));
  }

  private update(run: TaskRun, state: TaskState) {
    run.state = state;
    this.emit('state', run.task.id, state);
  }
}
