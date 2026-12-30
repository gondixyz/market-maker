import type {
  BidScope,
  BidSnapshot,
  ExitOffer,
  ExitSale,
  Fill,
  ItemListing,
  ListingMarket,
  ListingScope,
  Market,
  MirrorListing,
  MirrorVenue,
  OwnBid,
  OwnListing,
  SaleTerms,
  Venue,
} from '../engine/market';
import { netOf } from '../engine/pnl';
import { openSeaListingStep, wethBidStep } from '../engine/priceStep';
import { type RoundReport, Runner } from '../engine/runner';
import type { TasksFile } from '../engine/task';
import { requiredRoyaltyBps } from './market';
import type { PriceHistory, RecordedSale, ReplayCollection } from './replay';

const BPS = 10_000n;
const ROUND_MS = 5 * 60_000;
/** A bid accepted above this share of the floor was an offer on one item, not on the collection. */
const NEAR_FLOOR_BID_BPS = 9_800n;
/** A listing bought above this share of the floor was a chosen item, not the cheapest one. */
const NEAR_FLOOR_ASK_BPS: Record<FillModel, bigint> = { strict: 10_200n, loose: 11_000n };
/** A sale below this share of the floor is noise (a wash or a mispriced test), not a market. */
const LOWEST_SALE_BPS = 5_000n;
/** The marketplaces the bot trades on, whose recorded sales can fill its orders. */
const VENUES: readonly Venue[] = ['gondi', 'opensea'];
const BACKTEST_ACCOUNT = '0x000000000000000000000000000000000000b4c7';

/**
 * How a recorded sale fills the bot's orders. `strict`: a seller who accepted a bid at or below
 * the bot's bid would have taken the bot's instead, and a buyer within 2% of the floor the bot's
 * listing. `loose`: also every seller who accepted a higher bid near the floor while the bot's was
 * at or above the recorded best bid, at the price they accepted, and every buyer within 10% of the
 * floor would have taken the bot's listing, the cheapest. Either way a listing under the floor
 * reaches further, as floor sweepers take the cheapest item: by as much over the floor as it sits
 * under it. A sale only fills orders on its own marketplace: a GONDI sale the bot's GONDI bids and
 * listings, an OpenSea sale its OpenSea bids and `openSeaListing`s, and a sale anywhere else nothing.
 */
export type FillModel = 'strict' | 'loose';

type BacktestBid = OwnBid & { slug: string };
/** A listing of the bot's on GONDI. */
type BacktestListing = OwnListing & { slug: string; tokenId: bigint };
/** A listing of the bot's on OpenSea. */
type BacktestMirror = MirrorListing & { slug: string };

/** The wallet's profit at one round, in wei: what its sales made plus its held items at the floor. */
export type ProfitPoint = { at: Date; profit: bigint };

export type BacktestResult = {
  fills: Fill[];
  /** The last round's report, whose `pnl` is the backtest's outcome. */
  report: RoundReport;
  profits: ProfitPoint[];
  /** The deepest fall of `profit` from an earlier high, in wei. */
  worstDrawdown: bigint;
  /** The file's trait bids, left out: a recorded sale does not say its item's traits. */
  skippedTaskIds: string[];
};

const shareOf = (amount: bigint, bps: bigint) => (amount * bps) / BPS;

/** The latest sample at or before `at`, the first one before the history starts. */
const sampleAt = (collection: ReplayCollection, at: Date) =>
  collection.samples.findLast((sample) => sample.at <= at) ?? collection.samples[0]!;

/**
 * A market played from a recorded `PriceHistory`: prices are the recording's at the clock's
 * moment, and the bot's orders fill only when `fillWith` is handed a recorded sale that would
 * have taken them. Nothing is signed or sent.
 */
export class BacktestMarket implements Market {
  readonly account = BACKTEST_ACCOUNT;
  now: Date;
  private readonly bids: BacktestBid[] = [];
  private readonly listings: BacktestListing[] = [];
  private mirrors: BacktestMirror[] = [];
  private readonly held = new Map<string, Set<bigint>>();
  private readonly madeTrades: Fill[] = [];
  private nextOrderId = 1;
  private nextTokenId = 1n;

  constructor(
    private readonly history: PriceHistory,
    private readonly fillModel: FillModel,
  ) {
    this.now = this.start();
  }

  /** Backtest bids are never short of WETH, so there is never ETH to wrap. */
  async walletBalances() {
    return { eth: 0n, weth: 2n ** 128n, pending: false };
  }

  async wrapEth(): Promise<void> {
    throw new Error('a backtest wraps no ETH');
  }

  /**
   * The recorded best bid as an OpenSea offer, where nearly every accepted bid is. The recording has
   * one best bid ratio a day, so it misses the higher bids that came and went within it.
   */
  async exitOffer(slug: string): Promise<ExitOffer | null> {
    const collection = this.collection(slug);
    const { bestBid } = sampleAt(collection, this.now);
    if (bestBid === null) return null;
    return {
      id: slug,
      venue: 'opensea',
      netPrice: netOf(bestBid, collection.openSeaFeeBps),
    };
  }

  async gasPrice() {
    return 0n;
  }

  /** Sells the item into the recorded best bid `exitOffer` read, at no gas. */
  async sellToOffer({ scope, minProceeds }: ExitSale): Promise<void> {
    const { bestBid } = sampleAt(this.collection(scope.slug), this.now);
    const offer = await this.exitOffer(scope.slug);
    if (bestBid === null || offer === null || offer.netPrice < minProceeds)
      throw new Error(`no recorded bid on ${scope.slug} pays ${minProceeds}`);
    this.sell(scope, bestBid, 'opensea');
  }

  /** The bot's OpenSea listings, which recorded OpenSea buyers take. */
  readonly mirror: MirrorVenue = {
    priceStep: openSeaListingStep,
    mirrorListings: async (slug) =>
      this.mirrors
        .filter((mirror) => mirror.slug === slug)
        .map(({ slug: _slug, ...mirror }) => ({ ...mirror })),
    mirrorFeeBps: async (slug) => this.collection(slug).openSeaFeeBps,
    placeMirrorListing: async ({ scope, price, expiration }) => {
      const placed = { id: String(this.nextOrderId++), tokenId: scope.tokenId, price, expiration };
      this.mirrors.push({ ...placed, slug: scope.slug });
      return placed;
    },
    cancelMirrorListings: async (cancelled) => {
      const ids = new Set(cancelled.map((mirror) => mirror.id));
      this.mirrors = this.mirrors.filter((mirror) => !ids.has(mirror.id));
    },
  };

  /** The first moment the history covers. */
  start() {
    return new Date(
      Math.min(...this.collections().map(([, collection]) => +collection.samples[0]!.at)),
    );
  }

  /** The last moment the history covers. */
  end() {
    return new Date(
      Math.max(...this.collections().map(([, collection]) => +collection.samples.at(-1)!.at)),
    );
  }

  /** Every recorded sale, oldest first, with its collection. */
  sales() {
    return this.collections()
      .flatMap(([slug, collection]) => collection.sales.map((sale) => ({ ...sale, slug })))
      .sort((first, second) => +first.at - +second.at);
  }

  /** Every trade the backtest made so far. */
  trades() {
    return [...this.madeTrades];
  }

  /**
   * Plays one recorded sale against the bot's live orders on the same marketplace, at its moment: a
   * sale into a bid fills the bot's best bid there, a sale of a listing its cheapest listing there,
   * at most one order either way. Returns whether it filled one.
   */
  fillWith(sale: RecordedSale & { slug: string }) {
    this.advanceTo(sale.at);
    const floor = this.floor(sale.slug);
    const venue = VENUES.find((candidate) => candidate === sale.marketplace);
    if (!venue || floor === null || sale.price < shareOf(floor, LOWEST_SALE_BPS)) return false;
    if (!sale.tookAsk) {
      const bid = this.bestBid(sale.slug, venue);
      const fills =
        bid !== undefined &&
        (sale.price <= bid.price ||
          (this.fillModel === 'loose' &&
            this.isBestBid(sale.slug, bid) &&
            sale.price <= shareOf(floor, NEAR_FLOOR_BID_BPS)));
      if (fills) this.buy(bid, sale.price > bid.price ? sale.price : bid.price);
      return fills;
    }
    const listing = this.cheapestListing(sale.slug, venue);
    const fills =
      listing !== undefined &&
      sale.price >= listing.price &&
      sale.price <= this.sweeperReach(floor, listing.price);
    if (fills) this.sell({ slug: sale.slug, tokenId: listing.tokenId }, listing.price, venue);
    return fills;
  }

  /**
   * The most a recorded buyer of a listing can have paid and still have taken the bot's at
   * `listingPrice`: the fill model's share of the floor, plus however far under the floor the
   * listing sits, since a floor sweeper takes the cheapest item and a cheaper one draws buyers who
   * would otherwise have paid more.
   */
  private sweeperReach(floor: bigint, listingPrice: bigint) {
    const discount = floor > listingPrice ? floor - listingPrice : 0n;
    return shareOf(floor, NEAR_FLOOR_ASK_BPS[this.fillModel]) + discount;
  }

  /** Fills a bid any listing now sits at or below, as a trader would buy it and sell into the bid. */
  fillCrossedBids() {
    for (const [slug] of this.collections()) {
      const bid = this.bestBid(slug);
      const floor = this.floor(slug);
      if (bid && floor !== null && floor <= bid.price) this.buy(bid, bid.price);
    }
  }

  /** Moves the clock to `at` and expires the orders whose time has passed. */
  advanceTo(at: Date) {
    this.now = at;
    for (const order of [...this.bids, ...this.listings]) {
      if (order.active && order.expiration <= at) order.active = false;
    }
    this.mirrors = this.mirrors.filter((mirror) => mirror.expiration > at);
  }

  async snapshot(scope: BidScope): Promise<BidSnapshot> {
    const collection = this.collection(scope.slug);
    const sample = sampleAt(collection, this.now);
    return {
      floorPrice: sample.floorPrice,
      collectionFloorPrice: sample.floorPrice,
      bestCompetingBid: sample.bestBid,
      priceStep: wethBidStep,
      ownBids: this.bids
        .filter(
          (bid) =>
            bid.slug === scope.slug &&
            bid.venue === scope.venue &&
            (bid.active || bid.executions > 0),
        )
        .map(({ slug: _slug, ...bid }) => ({ ...bid })),
      held: this.heldOf(scope.slug).size,
      heldInCollection: this.heldOf(scope.slug).size,
      balance: 2n ** 128n,
      allowance: 2n ** 128n,
    };
  }

  async placeBid(bid: { scope: BidScope; price: bigint; quantity: number; expiration: Date }) {
    const placed: BacktestBid = {
      id: String(this.nextOrderId++),
      venue: bid.scope.venue,
      placedAt: this.now,
      slug: bid.scope.slug,
      price: bid.price,
      expiration: bid.expiration,
      executions: 0,
      maxExecutions: bid.quantity,
      active: true,
      cancelsOffChain: true,
    };
    this.bids.push(placed);
    const { slug: _slug, ...own } = placed;
    return { ...own };
  }

  async cancelBids(bids: OwnBid[]) {
    for (const bid of bids) {
      const own = this.bids.find((candidate) => candidate.id === bid.id);
      if (own) own.active = false;
    }
  }

  async heldItems(slug: string) {
    return [...this.heldOf(slug)];
  }

  async listingMarket(slug: string): Promise<ListingMarket> {
    const collection = this.collection(slug);
    const sample = sampleAt(collection, this.now);
    return {
      lowestCompetingAsk: sample.floorPrice,
      bestCompetingBid: sample.bestBid,
      approved: true,
    };
  }

  async itemListing(scope: ListingScope): Promise<ItemListing> {
    return {
      owned: this.heldOf(scope.slug).has(scope.tokenId),
      ownListings: this.listings
        .filter((listing) => listing.slug === scope.slug && listing.tokenId === scope.tokenId)
        .map(({ slug: _slug, tokenId: _tokenId, ...listing }) => ({ ...listing })),
    };
  }

  async placeListing(listing: { scope: ListingScope; price: bigint; expiration: Date }) {
    const placed: BacktestListing = {
      id: this.nextOrderId++,
      slug: listing.scope.slug,
      tokenId: listing.scope.tokenId,
      price: listing.price,
      expiration: listing.expiration,
      executions: 0,
      active: true,
    };
    this.listings.push(placed);
    const { slug: _slug, tokenId: _tokenId, ...own } = placed;
    return { ...own };
  }

  async fills(since: Date) {
    return this.madeTrades.filter((fill) => fill.timestamp >= since);
  }

  async saleTerms(slug: string): Promise<SaleTerms> {
    const collection = this.collection(slug);
    return {
      floorPrice: this.floor(slug),
      feeBps: requiredRoyaltyBps(collection.royalties) + collection.saleFeeBps,
    };
  }

  async ethUsdPrice() {
    return this.history.ethUsdPrice;
  }

  private collections() {
    return Object.entries(this.history.collections);
  }

  private collection(slug: string) {
    const collection = this.history.collections[slug];
    if (!collection) throw new Error(`${slug} is not in the recorded history`);
    return collection;
  }

  private floor(slug: string) {
    return sampleAt(this.collection(slug), this.now).floorPrice;
  }

  private heldOf(slug: string) {
    const held = this.held.get(slug) ?? new Set<bigint>();
    this.held.set(slug, held);
    return held;
  }

  /** Whether the bot's bid is at or above the recorded best bid. */
  private isBestBid(slug: string, bid: BacktestBid) {
    const { bestBid } = sampleAt(this.collection(slug), this.now);
    return bestBid === null || bid.price >= bestBid;
  }

  /** The bot's highest live bid on the collection, on `venue` alone when given. */
  private bestBid(slug: string, venue?: Venue) {
    return this.bids
      .filter((bid) => bid.slug === slug && (!venue || bid.venue === venue) && bid.active)
      .sort((first, second) =>
        first.price === second.price ? 0 : first.price < second.price ? 1 : -1,
      )[0];
  }

  private cheapestListing(
    slug: string,
    venue: Venue,
  ): { tokenId: bigint; price: bigint } | undefined {
    const held = this.heldOf(slug);
    const listings =
      venue === 'gondi' ? this.listings.filter((listing) => listing.active) : this.mirrors;
    return listings
      .filter((listing) => listing.slug === slug && held.has(listing.tokenId))
      .sort((first, second) =>
        first.price === second.price ? 0 : first.price < second.price ? -1 : 1,
      )[0];
  }

  private buy(bid: BacktestBid, price: bigint) {
    bid.executions += 1;
    if (bid.executions >= bid.maxExecutions) bid.active = false;
    const tokenId = this.nextTokenId++;
    this.heldOf(bid.slug).add(tokenId);
    this.madeTrades.push({
      slug: bid.slug,
      tokenId,
      side: 'buy',
      price,
      timestamp: this.now,
      marketplace: bid.venue,
    });
  }

  /** Sells a held item on `venue` for `price`, which ends its listings on both marketplaces. */
  private sell({ slug, tokenId }: ListingScope, price: bigint, venue: Venue) {
    const isSold = (order: ListingScope) => order.slug === slug && order.tokenId === tokenId;
    for (const listing of this.listings.filter(isSold)) {
      if (listing.active && venue === 'gondi') listing.executions = 1;
      listing.active = false;
    }
    this.mirrors = this.mirrors.filter((mirror) => !isSold(mirror));
    this.heldOf(slug).delete(tokenId);
    this.madeTrades.push({
      slug,
      tokenId,
      side: 'sell',
      price,
      timestamp: this.now,
      marketplace: venue,
      ...(venue === 'opensea' && { feeBps: this.collection(slug).openSeaFeeBps }),
    });
  }
}

/** The round's profit across collections, in wei: sales made plus held items at the floor. */
const profitOf = (report: RoundReport) =>
  (report.pnl?.collections ?? []).reduce(
    (total, collection) => total + collection.realized + (collection.unrealized ?? 0n),
    0n,
  );

/** The deepest fall of a profit series from an earlier high. */
const worstDrawdownOf = (profits: ProfitPoint[]) => {
  let high = 0n;
  let worst = 0n;
  for (const { profit } of profits) {
    if (profit > high) high = profit;
    if (high - profit > worst) worst = high - profit;
  }
  return worst;
};

/**
 * Runs the tasks file through the engine over a recorded history, as if the bot had traded it:
 * a round every five minutes and one straight after each fill, its loss limits counted from the
 * history's start. Trait bids are left out (`skippedTaskIds`). `onRound` sees every round at its
 * replayed moment, such as to push its metrics.
 */
export const runBacktest = async ({
  history,
  file,
  fillModel,
  onRound,
}: {
  history: PriceHistory;
  file: TasksFile;
  fillModel: FillModel;
  onRound?: (report: RoundReport, at: Date) => Promise<void> | void;
}): Promise<BacktestResult> => {
  const isUnlabelled = Object.values(history.collections).some((collection) =>
    collection.sales.some((sale) => sale.marketplace === undefined),
  );
  if (isUnlabelled)
    throw new Error('the history does not say where each sale happened: record it again');
  const skippedTaskIds = file.tasks
    .filter((task) => task.kind === 'traitBid')
    .map((task) => task.id);
  const tasks = file.tasks.filter((task) => task.kind !== 'traitBid');
  const market = new BacktestMarket(history, fillModel);
  const start = market.start();
  const lossLimits = file.lossLimits && { ...file.lossLimits, since: start };
  const runner = new Runner(market, { ...file, tasks, lossLimits }, start, () => market.now);
  const profits: ProfitPoint[] = [];
  let report: RoundReport | undefined;
  runner.on('round', (round) => {
    report = round;
    profits.push({ at: market.now, profit: profitOf(round) });
  });
  const round = async () => {
    await runner.round();
    await onRound?.(report!, market.now);
  };
  const sales = market.sales();
  let next = 0;
  for (let at = +start; at <= +market.end(); at += ROUND_MS) {
    for (; next < sales.length && +sales[next]!.at <= at; next++) {
      if (market.fillWith(sales[next]!)) await round();
    }
    market.advanceTo(new Date(at));
    market.fillCrossedBids();
    await round();
  }
  return {
    fills: market.trades(),
    report: report!,
    profits,
    worstDrawdown: worstDrawdownOf(profits),
    skippedTaskIds,
  };
};
