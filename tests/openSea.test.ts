import { describe, expect, test } from 'bun:test';
import type { Gondi } from 'gondi';
import {
  type Address,
  createWalletClient,
  type Hash,
  hashStruct,
  http,
  recoverTypedDataAddress,
  zeroAddress,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { mainnet } from 'viem/chains';

import type { GondiApi } from '../src/gondi/api';
import { WETH } from '../src/gondi/market';
import { OpenSeaApi, SEAPORT_PROTOCOL } from '../src/opensea/api';
import { competingBidLevels, OpenSeaMarket, requiredFees } from '../src/opensea/market';
import { eth } from './fakeMarket';

const account = privateKeyToAccount(
  '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d',
);
const OTHER: Address = '0x2400c5227e81603f4166c30b10b7779f6054a2aa';
const BAYC: Address = '0xbc4ca0eda7647a8ab7c2061c2e118a18a936f13d';
const OPENSEA_FEE: Address = '0x0000a26b00c1f0df003000390027140000faa719';
const SIGNED_ZONE: Address = '0x000056f7000000ece9003ca63978907a00ffd100';
const ORDER_HASH: Hash = '0xfb869d57bdf949b1725754b74449c75ece02e7e6b8f367e7d82efaaeec554623';

/** An offer as `offers/collection/{slug}` lists it (trimmed from a production BAYC offer). */
const offerJson = ({
  offerer = OTHER,
  total = '16680000000000000000',
  quantity = '3',
  slug = 'boredapeyachtclub',
  traits = null as unknown[] | null,
  startTime = '1794349132',
} = {}) => ({
  order_hash: ORDER_HASH,
  chain: 'ethereum',
  protocol_data: {
    parameters: {
      offerer,
      offer: [
        {
          itemType: 1,
          token: WETH,
          identifierOrCriteria: '0',
          startAmount: total,
          endAmount: total,
        },
      ],
      consideration: [
        {
          itemType: 4,
          token: BAYC,
          identifierOrCriteria: '0',
          startAmount: quantity,
          endAmount: quantity,
          recipient: offerer,
        },
      ],
      startTime,
      endTime: '1794350932',
      orderType: 3,
      zone: SIGNED_ZONE,
      zoneHash: '0x0000000000000000000000000000000000000000000000000000000000000000',
      salt: '0x0',
      conduitKey: '0x0000007b02230091a7ed01230072f7006a004d60a8d4e71d599b8104250f0000',
      totalOriginalConsiderationItems: 1,
      counter: '0',
    },
    signature: null,
  },
  remaining_quantity: Number(quantity),
  criteria: { collection: { slug }, traits, numeric_traits: null },
  status: 'ACTIVE',
});

const COLLECTION = {
  fees: [
    { fee: 1, recipient: OPENSEA_FEE, required: true },
    { fee: 5, recipient: OTHER, required: false },
  ],
  collection_offers_enabled: true,
};

type Request = { url: string; method: string; headers: Record<string, string>; body: unknown };

/**
 * An OpenSea API answering each path from `routes` (matched by prefix, a `null` route answering
 * 404), recording every request.
 */
const fakeOpenSea = (routes: Record<string, unknown>) => {
  const requests: Request[] = [];
  const send = (async (url: string, init: RequestInit) => {
    const path = url.replace('https://api.opensea.io/api/v2/', '');
    requests.push({
      url: path,
      method: init.method ?? 'GET',
      headers: init.headers as Record<string, string>,
      body: init.body ? JSON.parse(init.body as string) : undefined,
    });
    const route = Object.keys(routes)
      .sort((first, second) => second.length - first.length)
      .find((prefix) => path.startsWith(prefix));
    return route && routes[route] !== null
      ? Response.json(routes[route])
      : Response.json({ errors: ['not found'] }, { status: 404 });
  }) as unknown as typeof fetch;
  return { api: new OpenSeaApi('test-key', send), requests };
};

describe('competingBidLevels', () => {
  test('lists each other price per item once, best first, the wallet’s own left out', async () => {
    const { api } = fakeOpenSea({
      'offers/collection/boredapeyachtclub': {
        offers: [
          offerJson({ total: '5000000000000000000', quantity: '1' }),
          offerJson({ total: '16680000000000000000', quantity: '3' }),
          offerJson({ total: '5560000000000000000', quantity: '1' }),
          offerJson({ offerer: account.address, total: '9000000000000000000', quantity: '1' }),
        ],
      },
    });

    const offers = await api.collectionOffers('boredapeyachtclub');

    expect(competingBidLevels(offers, account.address)).toEqual([eth('5.56'), eth('5')]);
  });
});

describe('requiredFees', () => {
  test('pays each required fee in WETH, floored per item, for every item', () => {
    expect(requiredFees(COLLECTION, 1_000_000_001n, 3)).toEqual([
      {
        itemType: 1,
        token: WETH,
        identifierOrCriteria: '0',
        startAmount: 30_000_000n,
        endAmount: 30_000_000n,
        recipient: OPENSEA_FEE,
      },
    ]);
  });
});

describe('OpenSeaApi', () => {
  test('reads the wallet’s collection offers only, leaving out its trait offers', async () => {
    const { api } = fakeOpenSea({
      'offers/collection/boredapeyachtclub/all': {
        offers: [
          offerJson({ offerer: account.address, startTime: '1' }),
          offerJson({ offerer: account.address, startTime: '2', traits: [{ type: 'Fur' }] }),
        ],
      },
    });

    const offers = await api.ownOffers('boredapeyachtclub', account.address);

    expect(offers.map((offer) => offer.protocol_data.parameters.startTime)).toEqual([1]);
  });

  test('sends the key and surfaces OpenSea’s reason for a refusal', async () => {
    const { api, requests } = fakeOpenSea({});

    await expect(api.collection('nothing')).rejects.toThrow('OpenSea answered 404: not found');
    expect(requests[0].headers['x-api-key']).toBe('test-key');
  });
});

const BUILT = {
  partialParameters: {
    consideration: [
      {
        itemType: 4,
        token: BAYC,
        identifierOrCriteria: '0',
        startAmount: '2',
        endAmount: '2',
        recipient: account.address,
      },
    ],
    zone: SIGNED_ZONE,
    zoneHash: '0x0000000000000000000000000000000000000000000000000000000000000000',
  },
  criteria: { collection: { slug: 'boredapeyachtclub' } },
};

/**
 * An `OpenSeaMarket` on a real local key, with the chain and GONDI reads stubbed; `clock.now` is
 * the moment it reads as now.
 */
const marketWith = (
  routes: Record<string, unknown>,
  clock = { now: new Date() },
  approved = true,
) => {
  const opensea = fakeOpenSea({
    [`chain/ethereum/contract/${BAYC}`]: { collection: 'boredapeyachtclub' },
    'collections/boredapeyachtclub': COLLECTION,
    'offers/build': BUILT,
    offers: { order_hash: ORDER_HASH },
    'offers/collection/boredapeyachtclub': { offers: [] },
    ...routes,
  });
  const gondi = {
    account,
    wallet: createWalletClient({ account, chain: mainnet, transport: http('http://localhost:1') }),
    bcClient: { readContract: async () => 7n },
    currencyBalance: async () => eth('10'),
    currencyAllowance: async () => eth('10'),
    isApprovedNFTForAll: async () => approved,
  } as unknown as Gondi;
  const gondiApi = {
    collectionMarket: async () => ({
      contractAddress: BAYC,
      floorPrice: eth('6'),
      actionsEnabled: false,
    }),
  } as unknown as GondiApi;
  return {
    market: new OpenSeaMarket(gondi, opensea.api, gondiApi, () => clock.now),
    requests: opensea.requests,
  };
};

const SCOPE = { kind: 'collection', slug: 'boredapeyachtclub', venue: 'opensea' } as const;

const ORDER_TYPES = {
  OrderComponents: [
    { name: 'offerer', type: 'address' },
    { name: 'zone', type: 'address' },
    { name: 'offer', type: 'OfferItem[]' },
    { name: 'consideration', type: 'ConsiderationItem[]' },
    { name: 'orderType', type: 'uint8' },
    { name: 'startTime', type: 'uint256' },
    { name: 'endTime', type: 'uint256' },
    { name: 'zoneHash', type: 'bytes32' },
    { name: 'salt', type: 'uint256' },
    { name: 'conduitKey', type: 'bytes32' },
    { name: 'counter', type: 'uint256' },
  ],
  OfferItem: [
    { name: 'itemType', type: 'uint8' },
    { name: 'token', type: 'address' },
    { name: 'identifierOrCriteria', type: 'uint256' },
    { name: 'startAmount', type: 'uint256' },
    { name: 'endAmount', type: 'uint256' },
  ],
  ConsiderationItem: [
    { name: 'itemType', type: 'uint8' },
    { name: 'token', type: 'address' },
    { name: 'identifierOrCriteria', type: 'uint256' },
    { name: 'startAmount', type: 'uint256' },
    { name: 'endAmount', type: 'uint256' },
    { name: 'recipient', type: 'address' },
  ],
} as const;

/** A listing as `listings/collection/{slug}/all` lists it: one BAYC for ETH, 1% to OpenSea. */
const listingJson = ({
  tokenId = '42',
  token = BAYC,
  zone = SIGNED_ZONE,
  status = 'ACTIVE',
  offerer = account.address as Address,
  startTime = '1794349132',
} = {}) => ({
  order_hash: ORDER_HASH,
  protocol_data: {
    parameters: {
      offerer,
      offer: [
        {
          itemType: 2,
          token,
          identifierOrCriteria: tokenId,
          startAmount: '1',
          endAmount: '1',
        },
      ],
      consideration: [
        {
          itemType: 0,
          token: zeroAddress,
          identifierOrCriteria: '0',
          startAmount: '9900000000000000000',
          endAmount: '9900000000000000000',
          recipient: account.address,
        },
        {
          itemType: 0,
          token: zeroAddress,
          identifierOrCriteria: '0',
          startAmount: '100000000000000000',
          endAmount: '100000000000000000',
          recipient: OPENSEA_FEE,
        },
      ],
      startTime,
      endTime: '1794350932',
      zone,
    },
  },
  status,
});

describe('OpenSeaMarket listings', () => {
  const ITEM = { slug: 'boredapeyachtclub', tokenId: 42n };

  test('posts a listing of the item for ETH, the required fee paid out of it, on the SignedZone', async () => {
    const { market, requests } = marketWith({
      'orders/ethereum/seaport/listings': {},
      'listings/collection/boredapeyachtclub/all': { listings: [] },
    });

    const placed = await market.placeMirrorListing({
      scope: ITEM,
      price: eth('10'),
      expiration: new Date('2030-01-01T00:00:00Z'),
    });

    const posted = requests.find(
      (request) => request.method === 'POST' && request.url === 'orders/ethereum/seaport/listings',
    )?.body as { parameters: Record<string, unknown>; signature: Hash };
    const { parameters, signature } = posted;
    const signer = await recoverTypedDataAddress({
      domain: { name: 'Seaport', version: '1.6', chainId: 1, verifyingContract: SEAPORT_PROTOCOL },
      types: ORDER_TYPES,
      primaryType: 'OrderComponents',
      message: parameters as never,
      signature,
    });
    expect({
      signer,
      id: placed.id,
      zone: parameters.zone,
      offer: parameters.offer,
      paid: (parameters.consideration as { recipient: string; startAmount: string }[]).map(
        ({ recipient, startAmount }) => [recipient, startAmount],
      ),
    }).toEqual({
      signer: account.address,
      id: hashStruct({
        data: parameters as never,
        primaryType: 'OrderComponents',
        types: ORDER_TYPES,
      }),
      zone: SIGNED_ZONE,
      offer: [
        { itemType: 2, token: BAYC, identifierOrCriteria: '42', startAmount: '1', endAmount: '1' },
      ],
      paid: [
        [account.address, eth('9.9').toString()],
        [OPENSEA_FEE, eth('0.1').toString()],
      ],
    });
  });

  test('lists nothing while OpenSea’s conduit may not move the items', async () => {
    const { market, requests } = marketWith({}, { now: new Date() }, false);

    const placing = market.placeMirrorListing({
      scope: ITEM,
      price: eth('10'),
      expiration: new Date('2030-01-01T00:00:00Z'),
    });

    await expect(placing).rejects.toThrow('approve-nft boredapeyachtclub opensea');
    expect(requests.some((request) => request.method === 'POST')).toBe(false);
  });

  test('reads the wallet’s SignedZone listings of the collection, at what a buyer pays', async () => {
    const { market, requests } = marketWith({
      'listings/collection/boredapeyachtclub/all': {
        listings: [
          listingJson(),
          listingJson({ tokenId: '7', zone: zeroAddress }),
          listingJson({ tokenId: '8', status: 'CANCELLED' }),
          listingJson({ tokenId: '9', token: OTHER }),
          listingJson({ tokenId: '10', offerer: OTHER }),
        ],
      },
    });

    const mirrors = await market.mirrorListings('boredapeyachtclub');

    expect(requests.at(-1)?.url).toBe(
      `listings/collection/boredapeyachtclub/all?limit=100&maker=${account.address}`,
    );
    expect(mirrors).toEqual([
      {
        id: ORDER_HASH,
        tokenId: 42n,
        price: eth('10'),
        expiration: new Date(1794350932 * 1_000),
        cancellableFrom: new Date((1794349132 + 330) * 1_000),
      },
    ]);
  });

  test('follows every page of the wallet’s listings, and refuses a partial view', async () => {
    const pages: Request[] = [];
    const send = (async (url: string) => {
      pages.push({ url, method: 'GET', headers: {}, body: undefined });
      const cursor = new URL(url).searchParams.get('next');
      const page = Number(cursor ?? 0);
      return Response.json({
        listings: [listingJson({ tokenId: String(page) })],
        next: page < limit ? String(page + 1) : null,
      });
    }) as unknown as typeof fetch;
    let limit = 2;
    const api = new OpenSeaApi('test-key', send);

    const listings = await api.ownListings('boredapeyachtclub', account.address);
    limit = 20;

    expect(
      listings.map((listing) => listing.protocol_data.parameters.offer[0].identifierOrCriteria),
    ).toEqual(['0', '1', '2']);
    await expect(api.ownListings('boredapeyachtclub', account.address)).rejects.toThrow(
      'over 10 pages',
    );
  });

  test('counts only the required fees of a listing', async () => {
    const { market } = marketWith({
      'collections/boredapeyachtclub': {
        ...COLLECTION,
        fees: [...COLLECTION.fees, { fee: 7.5, recipient: OTHER, required: true }],
      },
    });

    expect(await market.mirrorFeeBps('boredapeyachtclub')).toBe(850n);
  });

  test('counts a listing it posted until OpenSea shows it, and cancels it with a signature', async () => {
    const { market, requests } = marketWith({
      'orders/ethereum/seaport/listings': {},
      'listings/collection/boredapeyachtclub/all': { listings: [] },
      [`orders/chain/ethereum/protocol/${SEAPORT_PROTOCOL}`]: {},
    });
    const placed = await market.placeMirrorListing({
      scope: ITEM,
      price: eth('10'),
      expiration: new Date('2030-01-01T00:00:00Z'),
    });

    const beforeCancel = await market.mirrorListings('boredapeyachtclub');
    await market.cancelMirrorListings(beforeCancel);
    const afterCancel = await market.mirrorListings('boredapeyachtclub');

    const cancel = requests.find((request) => request.url.endsWith('/cancel'));
    expect([beforeCancel.map((mirror) => mirror.id), afterCancel, cancel?.url]).toEqual([
      [placed.id],
      [],
      `orders/chain/ethereum/protocol/${SEAPORT_PROTOCOL}/${placed.id}/cancel`,
    ]);
  });
});

describe('OpenSeaMarket', () => {
  test('posts an offer the wallet signed, paying the required fee out of its WETH', async () => {
    const { market, requests } = marketWith({});

    await market.placeBid({
      scope: { kind: 'collection', slug: 'boredapeyachtclub', venue: 'opensea' },
      price: eth('5'),
      quantity: 2,
      expiration: new Date('2030-01-01T00:00:00Z'),
    });

    const posted = requests.find((request) => request.url === 'offers')?.body as {
      protocol_data: { parameters: Record<string, unknown>; signature: Hash };
    };
    const { parameters, signature } = posted.protocol_data;
    const signer = await recoverTypedDataAddress({
      domain: { name: 'Seaport', version: '1.6', chainId: 1, verifyingContract: SEAPORT_PROTOCOL },
      types: {
        OrderComponents: [
          { name: 'offerer', type: 'address' },
          { name: 'zone', type: 'address' },
          { name: 'offer', type: 'OfferItem[]' },
          { name: 'consideration', type: 'ConsiderationItem[]' },
          { name: 'orderType', type: 'uint8' },
          { name: 'startTime', type: 'uint256' },
          { name: 'endTime', type: 'uint256' },
          { name: 'zoneHash', type: 'bytes32' },
          { name: 'salt', type: 'uint256' },
          { name: 'conduitKey', type: 'bytes32' },
          { name: 'counter', type: 'uint256' },
        ],
        OfferItem: [
          { name: 'itemType', type: 'uint8' },
          { name: 'token', type: 'address' },
          { name: 'identifierOrCriteria', type: 'uint256' },
          { name: 'startAmount', type: 'uint256' },
          { name: 'endAmount', type: 'uint256' },
        ],
        ConsiderationItem: [
          { name: 'itemType', type: 'uint8' },
          { name: 'token', type: 'address' },
          { name: 'identifierOrCriteria', type: 'uint256' },
          { name: 'startAmount', type: 'uint256' },
          { name: 'endAmount', type: 'uint256' },
          { name: 'recipient', type: 'address' },
        ],
      },
      primaryType: 'OrderComponents',
      message: parameters as never,
      signature,
    });

    expect({
      signer,
      offered: (parameters.offer as { startAmount: string }[])[0].startAmount,
      fees: (parameters.consideration as { recipient: string; startAmount: string }[])
        .slice(1)
        .map(({ recipient, startAmount }) => [recipient, startAmount]),
      counter: parameters.counter,
    }).toEqual({
      signer: account.address,
      offered: eth('10').toString(),
      fees: [[OPENSEA_FEE, eth('0.1').toString()]],
      counter: '7',
    });
  });

  test('reads the wallet’s offers and cancels one with a signature over its order hash', async () => {
    const { market, requests } = marketWith({
      'offers/collection/boredapeyachtclub/all': {
        offers: [
          offerJson({ offerer: account.address, quantity: '1', total: '5000000000000000000' }),
        ],
      },
      [`orders/chain/ethereum/protocol/${SEAPORT_PROTOCOL}/${ORDER_HASH}/cancel`]: {
        last_signature_issued_valid_until: '0',
      },
    });

    const { ownBids, actionsEnabled } = await market.snapshot({
      kind: 'collection',
      slug: 'boredapeyachtclub',
      venue: 'opensea',
    });
    expect(actionsEnabled).toBe(false);
    await market.cancelBids(ownBids);

    const cancel = requests.find((request) => request.url.endsWith('/cancel'));
    const signer = await recoverTypedDataAddress({
      domain: { name: 'Seaport', version: '1.6', chainId: 1, verifyingContract: SEAPORT_PROTOCOL },
      types: { OrderHash: [{ name: 'orderHash', type: 'bytes32' }] },
      primaryType: 'OrderHash',
      message: { orderHash: ORDER_HASH },
      signature: (cancel?.body as { offererSignature: Hash }).offererSignature,
    });
    expect([ownBids.map((bid) => bid.price), signer]).toEqual([[eth('5')], account.address]);
  });

  test('takes a cancel of an offer only five and a half minutes after it starts', async () => {
    const { market } = marketWith({
      'offers/collection/boredapeyachtclub/all': {
        offers: [offerJson({ offerer: account.address, quantity: '1', startTime: '1794349132' })],
      },
    });
    const placed = await market.placeBid({
      scope: SCOPE,
      price: eth('5'),
      quantity: 1,
      expiration: new Date('2030-01-01T01:00:00Z'),
    });
    const [listed] = (await market.snapshot(SCOPE)).ownBids;

    expect([listed.cancellableFrom, placed.cancellableFrom]).toEqual([
      new Date((1794349132 + 330) * 1_000),
      new Date(placed.placedAt.getTime() + 330_000),
    ]);
  });

  describe('an offer OpenSea has not listed yet', () => {
    const placeAndRead = async (listed: unknown[], secondsLater: number) => {
      const clock = { now: new Date('2030-01-01T00:00:00Z') };
      const routes: Record<string, unknown> = {
        'offers/collection/boredapeyachtclub/all': { offers: [] },
        [`orders/chain/ethereum/protocol/${SEAPORT_PROTOCOL}/${ORDER_HASH}/cancel`]: {},
      };
      const { market } = marketWith(routes, clock);
      const placed = await market.placeBid({
        scope: SCOPE,
        price: eth('5'),
        quantity: 1,
        expiration: new Date('2030-01-01T01:00:00Z'),
      });
      routes['offers/collection/boredapeyachtclub/all'] = { offers: listed };
      clock.now = new Date(clock.now.getTime() + secondsLater * 1_000);
      return { market, placed, ownBids: (await market.snapshot(SCOPE)).ownBids };
    };

    test('counts as the wallet’s own until OpenSea lists it, so no round posts it twice', async () => {
      const { placed, ownBids } = await placeAndRead([], 30);

      expect(ownBids).toEqual([placed]);
    });

    test('counts once when OpenSea lists it', async () => {
      const listed = offerJson({
        offerer: account.address,
        quantity: '1',
        total: '5000000000000000000',
      });

      const { ownBids } = await placeAndRead([listed], 30);

      expect(ownBids.map((bid) => bid.id)).toEqual([ORDER_HASH]);
    });

    test('is forgotten once OpenSea had long enough to list it', async () => {
      const { ownBids } = await placeAndRead([], 180);

      expect(ownBids).toEqual([]);
    });

    test('is forgotten once cancelled', async () => {
      const { market, placed } = await placeAndRead([], 30);

      await market.cancelBids([placed]);

      expect((await market.snapshot(SCOPE)).ownBids).toEqual([]);
    });
  });

  test('reads and posts under the slug OpenSea gives the contract when it no longer knows GONDI’s', async () => {
    const { market, requests } = marketWith({
      'collections/boredapeyachtclub': null,
      [`chain/ethereum/contract/${BAYC}`]: { collection: 'renamed-apes' },
      'collections/renamed-apes': COLLECTION,
      'offers/collection/renamed-apes': { offers: [] },
    });

    await market.snapshot(SCOPE);
    await market.placeBid({
      scope: SCOPE,
      price: eth('5'),
      quantity: 1,
      expiration: new Date(Date.now() + 600_000),
    });

    const paths = requests.map((request) => request.url.split('?')[0]);
    expect(paths.filter((path) => path.startsWith('chain/'))).toHaveLength(1);
    expect(paths).toContain('offers/collection/renamed-apes');
    expect(paths).toContain('offers/collection/renamed-apes/all');
    expect(paths.filter((path) => path.includes('boredapeyachtclub'))).toEqual([
      'collections/boredapeyachtclub',
    ]);
    const posted = requests.find((request) => request.url === 'offers');
    expect(posted?.body).toMatchObject({ criteria: { collection: { slug: 'renamed-apes' } } });
  });

  test('keeps GONDI’s slug while OpenSea knows it, whatever collection the contract names', async () => {
    const { market, requests } = marketWith({
      [`chain/ethereum/contract/${BAYC}`]: { collection: 'another-project-on-the-core' },
    });

    await market.snapshot(SCOPE);
    await market.snapshot(SCOPE);

    const paths = requests.map((request) => request.url.split('?')[0]);
    expect(paths.some((path) => path.startsWith('chain/'))).toBe(false);
    expect(paths.filter((path) => path === 'collections/boredapeyachtclub')).toHaveLength(1);
    expect(paths).toContain('offers/collection/boredapeyachtclub');
  });

  test('refuses to run off mainnet', () => {
    const gondi = {
      account,
      wallet: createWalletClient({ account, chain: { ...mainnet, id: 31337 }, transport: http() }),
    } as unknown as Gondi;

    expect(
      () => new OpenSeaMarket(gondi, new OpenSeaApi('key'), {} as unknown as GondiApi),
    ).toThrow('OpenSea bids run on mainnet only');
  });
});
