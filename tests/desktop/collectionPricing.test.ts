import { describe, expect, mock, test } from 'bun:test';
import { type Address, parseEther as eth } from 'viem';

import { collectionPricing } from '../../src/desktop/main/collectionPricing';
import type { Trait } from '../../src/engine/market';
import type { ApiOrder, CollectionMarket, OrdersFilter } from '../../src/gondi/api';

const bidAt = (price: bigint) => ({ price }) as ApiOrder;

const apiWith = ({ floorPrice = 612n as bigint | null, bids = [] as ApiOrder[] } = {}) => ({
  collectionMarket: mock(async () => ({ collectionId: 7, floorPrice }) as CollectionMarket),
  orders: mock(async (_filter: OrdersFilter) => ({ orders: bids, nextCursor: null })),
  traitMarket: mock(async (_collectionId: number, _trait: Trait, _currencies: Address[]) => ({
    traitId: 41,
    floorPrice: 900n as bigint | null,
  })),
});

const TRAIT = { type: 'Background', value: 'Blue' };

describe('collectionPricing', () => {
  test("reads the floor, the bid step at it and the collection's best bid", async () => {
    const api = apiWith({ bids: [bidAt(300n)] });

    expect(await collectionPricing(api, 'decagon')).toEqual({
      priceStep: eth('0.0001'),
      floor: 612n,
      topBid: 300n,
    });
    expect(api.orders.mock.calls[0][0]).toMatchObject({
      side: 'BID',
      collections: [7],
      orderTypes: ['COLLECTION'],
      sortBy: [{ field: 'PRICE', order: 'DESC' }],
      limit: 1,
    });
  });

  test.each([
    ['0.0999', '0.0001'],
    ['0.1', '0.001'],
    ['0.999', '0.001'],
    ['1', '0.01'],
    ['30', '0.01'],
  ])('takes the step a bid at a %s floor takes: %s', async (floor, step) => {
    const api = apiWith({ floorPrice: eth(floor) });

    expect((await collectionPricing(api, 'decagon')).priceStep).toBe(eth(step));
  });

  test('has no floor or top bid for a collection nobody lists or bids on', async () => {
    const api = apiWith({ floorPrice: null });

    expect(await collectionPricing(api, 'decagon')).toMatchObject({
      floor: null,
      topBid: null,
    });
  });

  test('still reads the step and the floor when the bids cannot be read', async () => {
    const api = apiWith();
    api.orders.mockImplementationOnce(async () => {
      throw new Error('rate limited');
    });

    expect(await collectionPricing(api, 'decagon')).toEqual({
      priceStep: eth('0.0001'),
      floor: 612n,
      topBid: undefined,
    });
  });

  test.each([
    ['a collection bid above every trait bid', [bidAt(500n)], [bidAt(400n)], 500n],
    ['a trait bid above the collection bids', [bidAt(300n)], [bidAt(450n)], 450n],
    ['trait bids only', [], [bidAt(420n)], 420n],
  ])(
    "reads a trait's floor and the top bid of its bids and the collection's: %s",
    async (_case, collectionBids, traitBids, topBid) => {
      const api = apiWith();
      api.orders.mockImplementation(async (filter: OrdersFilter) => ({
        orders: filter.traits ? traitBids : collectionBids,
        nextCursor: null,
      }));

      expect(await collectionPricing(api, 'decagon', TRAIT)).toEqual({
        priceStep: eth('0.0001'),
        floor: 900n,
        topBid,
      });
      expect(api.traitMarket.mock.calls[0].slice(0, 2)).toEqual([7, TRAIT]);
      expect(api.orders.mock.calls.map(([filter]) => filter)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ collections: [7], orderTypes: ['COLLECTION'], limit: 1 }),
          expect.objectContaining({ traits: [41], orderTypes: ['TRAIT'], limit: 1 }),
        ]),
      );
    },
  );
});
