import { parseEther } from 'viem';

import type {
  BidScope,
  BidSnapshot,
  ExitOffer,
  ExitSale,
  Fill,
  ListingMarket,
  ListingScope,
  ListingSnapshot,
  LoanVenue,
  Market,
  MirrorListing,
  OwnBid,
  OwnListing,
  OwnLoanOffer,
  SaleTerms,
  TopOfBook,
  Trait,
  TraitListing,
} from '../src/engine/market';
import { flatPriceStep, openSeaListingStep } from '../src/engine/priceStep';
import { type BidTask, type ListingTask, parseTasksFile } from '../src/engine/task';

export const eth = (amount: string) => parseEther(amount);

export const snapshotOf = (overrides: Partial<BidSnapshot> = {}): BidSnapshot => ({
  floorPrice: eth('10'),
  collectionFloorPrice: eth('10'),
  bestCompetingBid: eth('8'),
  priceStep: flatPriceStep(eth('0.01')),
  ownBids: [],
  held: 0,
  heldInCollection: 0,
  balance: eth('100'),
  allowance: eth('100'),
  ...overrides,
});

export const bidOf = (overrides: Partial<OwnBid> = {}): OwnBid => ({
  id: '1',
  venue: 'gondi',
  placedAt: new Date('2029-12-31T23:00:00Z'),
  price: eth('8.01'),
  expiration: new Date('2030-01-01T01:00:00Z'),
  executions: 0,
  maxExecutions: 1,
  active: true,
  cancelsOffChain: true,
  ...overrides,
});

export const listingSnapshotOf = (overrides: Partial<ListingSnapshot> = {}): ListingSnapshot => ({
  lowestCompetingAsk: eth('10'),
  bestCompetingBid: null,
  ownListings: [],
  owned: true,
  approved: true,
  ...overrides,
});

export const listingOf = (overrides: Partial<OwnListing> = {}): OwnListing => ({
  id: 1,
  price: eth('9.99'),
  expiration: new Date('2030-01-01T01:00:00Z'),
  executions: 0,
  active: true,
  ...overrides,
});

export const listingTaskJson = (overrides: object = {}) => ({
  id: 'pudgy-3950',
  kind: 'listing',
  collection: 'pudgypenguins',
  tokenId: '3950',
  pricing: { mode: 'undercut', amount: '0.01' },
  minPrice: '9',
  maxPrice: '12',
  ...overrides,
});

export const listingTaskOf = (overrides: object = {}): ListingTask => {
  const [task] = tasksFileOf([listingTaskJson(overrides)]).tasks;
  if (task.kind !== 'listing') throw new Error('expected a listing task');
  return task;
};

export const tasksFileOf = (tasks: object[], overrides: object = {}) =>
  parseTasksFile({ version: 1, exposureLimit: '100', tasks, ...overrides });

export const taskOf = (overrides: object = {}): BidTask => {
  const [task] = tasksFileOf([
    {
      id: 'punks',
      kind: 'collectionBid',
      collection: 'pudgypenguins',
      pricing: { mode: 'outbid' },
      minPrice: '5',
      maxPrice: '9',
      ...overrides,
    },
  ]).tasks;
  if (task.kind === 'listing') throw new Error('expected a bid task');
  return task;
};

/** What a bid on `scope` fills with, as a key: its collection, and its trait for a trait bid. */
const targetOf = (scope: BidScope) =>
  scope.kind === 'trait' ? `${scope.slug}#${scope.trait.type}#${scope.trait.value}` : scope.slug;

/**
 * An in-memory market: bids and listings placed land in the wallet's own orders and, like
 * `GondiMarket`, a cancelled bid stays among its target's own bids, inactive, only when it
 * bought something; the competing book is whatever the test sets. A snapshot only sees the own
 * bids of its target (the collection, or one of its traits), and those a test pushes to `ownBids`
 * itself count for every target.
 */
export class FakeMarket implements Market {
  readonly account = '0x0000000000000000000000000000000000000001' as const;
  market: Omit<BidSnapshot, 'ownBids'> = snapshotOf();
  ownBids: OwnBid[] = [];
  placed: { scope: BidScope; price: bigint; quantity: number; expiration: Date }[] = [];
  snapshotScopes: BidScope[] = [];
  /** The `collectionFloorPrice` of the collections named here; the others have `market`'s. */
  collectionFloors: Record<string, bigint> = {};
  cancelled: string[] = [];
  listingBook: ListingMarket = {
    lowestCompetingAsk: eth('10'),
    bestCompetingBid: null,
    approved: true,
  };
  /** How many times the collection's listing market was read. */
  listingMarketReads = 0;
  ownListings: (OwnListing & { tokenId: bigint })[] = [];
  /** The items of the collection the wallet holds; a listing's item counts as held while listed here. */
  heldTokenIds: bigint[] = [3950n];
  /** What `traitListing` reads for each trait; a trait left out has no holders and no listing. */
  traitListings: TraitListing[] = [];
  /** Items whose reads fail. */
  failingTokenIds: bigint[] = [];
  placedListings: { scope: ListingScope; price: bigint; expiration: Date }[] = [];
  /** Makes every listing placed on GONDI fail. */
  failPlaceListing = false;
  failNextSnapshot = false;
  /** The wallet's trades, as the sales history reports them. */
  tradeHistory: Fill[] = [];
  terms = new Map<string, SaleTerms>([['pudgypenguins', { floorPrice: eth('10'), feeBps: 550n }]]);
  ethUsd = 2_000;
  /** Makes every read of the wallet's trades fail, as an API outage would. */
  failFills = false;
  /** The `since` of every read of the wallet's trades, in order. */
  fillsReadSince: Date[] = [];
  /** The wallet's ETH and WETH, which `wrapEth` moves between, adding to the snapshot's balance too. */
  balances = { eth: eth('0'), weth: eth('0'), pending: false };
  /** Every amount wrapped, in order. */
  wrapped: bigint[] = [];
  /** Makes every wrap time out unmined, leaving it pending. */
  failWrap = false;
  /** The best bid of another wallet an exit would sell into. */
  exitBid: ExitOffer | null = null;
  gasPriceWei = 0n;
  /** Every sale into an offer, in order; a sold item stays in `heldTokenIds`, as a lagging index would. */
  exitSales: ExitSale[] = [];
  /** Makes every sale into an offer fail, as a reverted transaction would. */
  failExit = false;
  readonly priceStep = openSeaListingStep;
  /** The wallet's listings on the mirror venue; a cancelled one leaves. */
  mirrors: MirrorListing[] = [];
  /** What a sale on the mirror venue pays away, in basis points. */
  mirrorFee = 0n;
  /** Every listing placed on the mirror venue, in order. */
  placedMirrors: { scope: ListingScope; price: bigint; expiration: Date }[] = [];
  /** The id of every mirror listing cancelled, in order. */
  cancelledMirrors: string[] = [];
  /** Makes every read of the mirror venue's listings fail. */
  failMirrors = false;
  private nextId = 100;
  private readonly targetOfBid = new Map<string, string>();

  async fills(since: Date) {
    if (this.failFills) throw new Error('API unavailable');
    this.fillsReadSince.push(since);
    return this.tradeHistory.filter((fill) => fill.timestamp >= since);
  }

  async saleTerms(slug: string) {
    const terms = this.terms.get(slug);
    if (!terms) throw new Error(`invalid collection ${slug}`);
    return terms;
  }

  async ethUsdPrice() {
    return this.ethUsd;
  }

  /** Each collection's top of book; a collection left out fails its read. */
  topOfBooks: Record<string, TopOfBook> = {};

  async topOfBook(slug: string) {
    const book = this.topOfBooks[slug];
    if (!book) throw new Error(`no top of book for ${slug}`);
    return book;
  }

  /** The floor every timestamp of `floorHistory` had; unset makes it throw, as a price replay does. */
  historicFloor: bigint | undefined;

  async floorHistory(_slug: string, timestamps: Date[]) {
    if (this.historicFloor === undefined) throw new Error('no floor history');
    return timestamps.map(() => this.historicFloor ?? null);
  }

  async walletBalances() {
    return { ...this.balances };
  }

  async wrapEth(amount: bigint) {
    if (this.failWrap) {
      this.balances = { ...this.balances, pending: true };
      throw new Error('timed out');
    }
    this.wrapped.push(amount);
    this.balances = {
      eth: this.balances.eth - amount,
      weth: this.balances.weth + amount,
      pending: false,
    };
    this.market = { ...this.market, balance: this.market.balance + amount };
  }

  async exitOffer() {
    return this.exitBid;
  }

  async gasPrice() {
    return this.gasPriceWei;
  }

  async sellToOffer(sale: ExitSale) {
    if (this.failExit) throw new Error('reverted');
    this.exitSales.push(sale);
  }

  async mirrorListings() {
    if (this.failMirrors) throw new Error('OpenSea unavailable');
    return this.mirrors.map((mirror) => ({ ...mirror }));
  }

  async mirrorFeeBps() {
    return this.mirrorFee;
  }

  async placeMirrorListing(listing: { scope: ListingScope; price: bigint; expiration: Date }) {
    this.placedMirrors.push(listing);
    const placed = {
      id: `mirror-${this.nextId++}`,
      tokenId: listing.scope.tokenId,
      price: listing.price,
      expiration: listing.expiration,
    };
    this.mirrors.push(placed);
    return placed;
  }

  async cancelMirrorListings(listings: MirrorListing[]) {
    const ids = listings.map((listing) => listing.id);
    this.cancelledMirrors.push(...ids);
    this.mirrors = this.mirrors.filter((mirror) => !ids.includes(mirror.id));
  }

  async snapshot(scope: BidScope) {
    this.snapshotScopes.push(scope);
    if (this.failNextSnapshot) {
      this.failNextSnapshot = false;
      throw new Error('API unavailable');
    }
    const ownBids = this.ownBids.filter(
      (bid) => (this.targetOfBid.get(bid.id) ?? targetOf(scope)) === targetOf(scope),
    );
    return {
      ...this.market,
      collectionFloorPrice: this.collectionFloors[scope.slug] ?? this.market.collectionFloorPrice,
      ownBids: ownBids.map((bid) => ({ ...bid })),
    };
  }

  async placeBid(bid: { scope: BidScope; price: bigint; quantity: number; expiration: Date }) {
    this.placed.push(bid);
    const id = this.nextId++;
    const placed = bidOf({
      id: String(id),
      venue: bid.scope.venue,
      placedAt: new Date(Date.UTC(2030, 0, 1) + id),
      price: bid.price,
      expiration: bid.expiration,
      maxExecutions: bid.quantity,
    });
    this.ownBids.push(placed);
    this.targetOfBid.set(placed.id, targetOf(bid.scope));
    return placed;
  }

  async heldItems() {
    return [...this.heldTokenIds];
  }

  async listingMarket() {
    if (this.failNextSnapshot) {
      this.failNextSnapshot = false;
      throw new Error('API unavailable');
    }
    this.listingMarketReads++;
    return { ...this.listingBook };
  }

  async traitListing(_slug: string, trait: Trait): Promise<TraitListing> {
    const listing = this.traitListings.find(
      (candidate) => candidate.trait.type === trait.type && candidate.trait.value === trait.value,
    );
    return listing ?? { trait, held: [], lowestCompetingAsk: null };
  }

  async itemListing(scope: ListingScope) {
    if (this.failingTokenIds.includes(scope.tokenId)) throw new Error('API unavailable');
    return {
      owned: this.heldTokenIds.includes(scope.tokenId),
      ownListings: this.ownListings
        .filter((listing) => listing.tokenId === scope.tokenId)
        .map(({ tokenId: _tokenId, ...listing }) => listing),
    };
  }

  async placeListing(listing: { scope: ListingScope; price: bigint; expiration: Date }) {
    if (this.failPlaceListing) throw new Error('GONDI refused the listing');
    this.placedListings.push(listing);
    const placed = listingOf({
      id: this.nextId++,
      price: listing.price,
      expiration: listing.expiration,
    });
    this.ownListings.push({ ...placed, tokenId: listing.scope.tokenId });
    return placed;
  }

  async cancelBids(bids: OwnBid[]) {
    if (bids.some((bid) => !bid.cancelsOffChain)) throw new Error('on-chain cancel');
    for (const bid of bids) {
      this.cancelled.push(bid.id);
      const own = this.ownBids.find((candidate) => candidate.id === bid.id);
      if (own) own.active = false;
    }
    this.ownBids = this.ownBids.filter((bid) => bid.active || bid.executions > 0);
  }
}

export const loanOfferOf = (overrides: Partial<OwnLoanOffer> = {}): OwnLoanOffer => ({
  id: '0xloan:1',
  tokenId: 1n,
  principal: eth('7'),
  aprBps: 1_000n,
  durationSeconds: 30n * 86_400n,
  expiration: new Date('2030-01-01T00:10:00Z'),
  hidden: false,
  ...overrides,
});

/**
 * An in-memory loan venue: offers placed land among the wallet's own, hiding one marks it hidden,
 * and the WETH balance and allowance are whatever the test sets.
 */
export class FakeLoanVenue implements LoanVenue {
  balance = eth('100');
  allowance = eth('100');
  offers: OwnLoanOffer[] = [];
  placed: Parameters<LoanVenue['placeLoanOffer']>[0][] = [];
  hidden: string[] = [];
  /** Makes every read of the loan offers fail. */
  failReads = false;
  private nextId = 1;

  async loanBook() {
    if (this.failReads) throw new Error('loan offers unavailable');
    return {
      offers: this.offers.map((offer) => ({ ...offer })),
      balance: this.balance,
      allowance: this.allowance,
    };
  }

  async placeLoanOffer(offer: Parameters<LoanVenue['placeLoanOffer']>[0]) {
    this.placed.push(offer);
    const placed = loanOfferOf({
      id: `0xloan:${this.nextId++}`,
      tokenId: offer.scope.tokenId,
      principal: offer.principal,
      aprBps: offer.aprBps,
      durationSeconds: offer.durationSeconds,
      expiration: offer.expiration,
    });
    this.offers.push(placed);
    return placed;
  }

  async hideLoanOffers(offers: OwnLoanOffer[]) {
    for (const offer of offers) {
      this.hidden.push(offer.id);
      const own = this.offers.find((candidate) => candidate.id === offer.id);
      if (own) own.hidden = true;
    }
  }
}

/** A `FakeMarket` that also lends, through `lending`. */
export class FakeLendingMarket extends FakeMarket {
  readonly lending = new FakeLoanVenue();

  get loans() {
    return this.lending;
  }
}
