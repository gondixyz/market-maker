import { describe, expect, test } from 'bun:test';

import { flatPriceStep, wethBidStep } from '../src/engine/priceStep';
import { ladderPrices, targetBidPrice } from '../src/engine/pricing';
import { eth, snapshotOf, taskOf } from './fakeMarket';

describe('targetBidPrice', () => {
  test('outbids the best competing bid by the configured steps', () => {
    const task = taskOf({ pricing: { mode: 'outbid', steps: 2 } });
    expect(targetBidPrice(task, snapshotOf({ bestCompetingBid: eth('8') }))).toBe(eth('8.02'));
  });

  test('bids the minimum when nobody else bids', () => {
    expect(targetBidPrice(taskOf(), snapshotOf({ bestCompetingBid: null }))).toBe(eth('5'));
  });

  test('stops at the maximum instead of following the competition up', () => {
    expect(targetBidPrice(taskOf(), snapshotOf({ bestCompetingBid: eth('12') }))).toBe(eth('9'));
  });

  test('bids a share of the floor, rounded down onto the step', () => {
    const task = taskOf({ pricing: { mode: 'floor', percent: 77.77 } });
    expect(targetBidPrice(task, snapshotOf({ floorPrice: eth('10') }))).toBe(eth('7.77'));
    expect(targetBidPrice(task, snapshotOf({ floorPrice: eth('10.009') }))).toBe(eth('7.78'));
  });

  test('bids the price steps under the floor, never the floor itself', () => {
    const oneStep = taskOf({ pricing: { mode: 'floor', steps: 1 }, maxPrice: '20' });
    const threeSteps = taskOf({ pricing: { mode: 'floor', steps: 3 }, maxPrice: '20' });
    expect(targetBidPrice(oneStep, snapshotOf({ floorPrice: eth('10') }))).toBe(eth('9.99'));
    expect(targetBidPrice(oneStep, snapshotOf({ floorPrice: eth('10.009') }))).toBe(eth('10'));
    expect(targetBidPrice(threeSteps, snapshotOf({ floorPrice: eth('10') }))).toBe(eth('9.97'));
  });

  test('holds a bid under the floor within the price limits', () => {
    const task = taskOf({ pricing: { mode: 'floor', steps: 1 } });
    expect(targetBidPrice(task, snapshotOf({ floorPrice: eth('10') }))).toBe(eth('9'));
    expect(targetBidPrice(task, snapshotOf({ floorPrice: null }))).toBeNull();
  });

  test('has no price for a floor rule without a floor', () => {
    const task = taskOf({ pricing: { mode: 'floor', percent: 90 } });
    expect(targetBidPrice(task, snapshotOf({ floorPrice: null }))).toBeNull();
  });

  test('raises a fixed price below the minimum to the first step at or above it', () => {
    const task = taskOf({ pricing: { mode: 'fixed', price: '1' }, minPrice: '5.005' });
    expect(targetBidPrice(task, snapshotOf())).toBe(eth('5.01'));
  });

  test('has no price when no step lies within the limits', () => {
    const task = taskOf({
      pricing: { mode: 'fixed', price: '5' },
      minPrice: '5.001',
      maxPrice: '5.009',
    });
    expect(targetBidPrice(task, snapshotOf())).toBeNull();
  });

  test("outbids by GONDI's step at the bid's price, not a collection-wide step", () => {
    const task = taskOf({ minPrice: '0.2', maxPrice: '0.5' });
    const snapshot = snapshotOf({
      priceStep: wethBidStep,
      floorPrice: eth('0.3'),
      bestCompetingBid: eth('0.285'),
    });
    expect(targetBidPrice(task, snapshot)).toBe(eth('0.286'));
  });

  test('outbids a bid just under 1 ETH onto the coarser step above it', () => {
    const task = taskOf({ minPrice: '0.5', maxPrice: '2' });
    const snapshot = snapshotOf({ priceStep: wethBidStep, bestCompetingBid: eth('0.999') });
    expect(targetBidPrice(task, snapshot)).toBe(eth('1'));
  });

  test("sits one step behind a GONDI bid at that bid's step", () => {
    const task = taskOf({ minPrice: '0.2', maxPrice: '0.5', behindGondi: { percent: 0.1 } });
    const snapshot = snapshotOf({
      priceStep: wethBidStep,
      floorPrice: eth('0.3'),
      bestCompetingBid: eth('0.285'),
      bestCompetingBidOnGondi: true,
    });
    expect(targetBidPrice(task, snapshot)).toBe(eth('0.284'));
  });

  test('leaves prices unrounded when the marketplace has no step', () => {
    const task = taskOf({ pricing: { mode: 'fixed', price: '6.123' } });
    expect(targetBidPrice(task, snapshotOf({ priceStep: flatPriceStep(0n) }))).toBe(eth('6.123'));
  });

  test('outbids by steps on OpenSea instead of tying the best offer', () => {
    const task = taskOf({
      venue: 'opensea',
      pricing: { mode: 'outbid', steps: 1 },
      maxItems: 1,
    });
    const snapshot = snapshotOf({ priceStep: wethBidStep, bestCompetingBid: eth('5.5') });
    expect(targetBidPrice(task, snapshot)).toBe(eth('5.51'));
  });

  test('rounds an OpenSea bid down onto its 0.01 WETH grid', () => {
    const task = taskOf({
      venue: 'opensea',
      pricing: { mode: 'floor', steps: 1 },
      maxFloorPercent: 99,
      maxItems: 1,
      minPrice: '1.5',
      maxPrice: '2.8',
    });
    const snapshot = snapshotOf({ priceStep: wethBidStep, floorPrice: eth('2.35') });
    expect(targetBidPrice(task, snapshot)).toBe(eth('2.32'));
  });

  describe('joining a competing level', () => {
    const task = taskOf({
      venue: 'opensea',
      pricing: { mode: 'level', level: 3 },
      maxItems: 1,
      minPrice: '1',
    });
    const levels = [eth('8.5'), eth('8.2'), eth('7.9'), eth('7')];

    test('bids the price of that level', () => {
      const snapshot = snapshotOf({ priceStep: wethBidStep, competingBidLevels: levels });
      expect(targetBidPrice(task, snapshot)).toBe(eth('7.9'));
    });

    test('has no price with fewer levels than it names', () => {
      const snapshot = snapshotOf({
        priceStep: wethBidStep,
        competingBidLevels: levels.slice(0, 2),
      });
      expect(targetBidPrice(task, snapshot)).toBeNull();
    });

    test('has no price from a market that does not read the levels', () => {
      expect(targetBidPrice(task, snapshotOf({ priceStep: wethBidStep }))).toBeNull();
    });

    test('stays at the minimum when the level sits under it', () => {
      const snapshot = snapshotOf({
        priceStep: wethBidStep,
        competingBidLevels: [eth('2'), eth('1'), eth('0.5')],
      });
      expect(targetBidPrice(task, snapshot)).toBe(eth('1'));
    });
  });

  describe('outbidding by a percentage', () => {
    const task = taskOf({ pricing: { mode: 'outbid', percent: 0.5 }, maxPrice: '20' });

    test.each([
      ['lands on a step', '8', '8.04'],
      ['rounds up onto the step', '8.1', '8.15'],
    ])('%s', (_case, bestCompetingBid, expected) => {
      const snapshot = snapshotOf({ bestCompetingBid: eth(bestCompetingBid) });
      expect(targetBidPrice({ ...task, minPrice: 0n }, snapshot)).toBe(eth(expected));
    });

    test('stays a step above the best bid when the share rounds to nothing', () => {
      const tiny = taskOf({ pricing: { mode: 'outbid', percent: 0.001 } });
      expect(targetBidPrice(tiny, snapshotOf())).toBe(eth('8.01'));
    });

    test('bids the minimum when nobody else bids', () => {
      expect(targetBidPrice(task, snapshotOf({ bestCompetingBid: null }))).toBe(eth('5'));
    });
  });

  describe("with a trait bid's maxCollectionFloorPercent", () => {
    const task = taskOf({
      kind: 'traitBid',
      trait: { type: 'Background', value: 'Blue' },
      maxPrice: '20',
      maxFloorPercent: 98,
      maxCollectionFloorPercent: 98,
    });

    test("stops at the collection's share when the trait's only listing is overpriced", () => {
      const snapshot = snapshotOf({
        floorPrice: eth('15'),
        collectionFloorPrice: eth('10'),
        bestCompetingBid: eth('12'),
      });
      expect(targetBidPrice(task, snapshot)).toBe(eth('9.8'));
    });

    test('does not bid without a collection floor', () => {
      expect(targetBidPrice(task, snapshotOf({ collectionFloorPrice: null }))).toBeNull();
    });
  });

  describe('with maxFloorPercent', () => {
    const task = taskOf({ pricing: { mode: 'outbid', percent: 0.5 }, maxFloorPercent: 80 });

    test.each([
      ['the floor share when it is under maxPrice', { floorPrice: eth('10') }, '8'],
      [
        'maxPrice when it is under the floor share',
        { floorPrice: eth('20'), bestCompetingBid: eth('12') },
        '9',
      ],
      ['the rule price when both caps are above it', { bestCompetingBid: eth('7') }, '7.04'],
      ['the floor share rounded down onto the step', { floorPrice: eth('10.005') }, '8'],
    ])('bids %s', (_case, overrides, expected) => {
      expect(targetBidPrice(task, snapshotOf(overrides))).toBe(eth(expected));
    });

    test('does not bid without a floor', () => {
      expect(targetBidPrice(task, snapshotOf({ floorPrice: null }))).toBeNull();
    });

    test('does not bid when the floor share is under minPrice', () => {
      expect(targetBidPrice(task, snapshotOf({ floorPrice: eth('6') }))).toBeNull();
    });
  });
});

describe('targetBidPrice safeguards', () => {
  const floorTask = (overrides: object = {}) =>
    taskOf({ pricing: { mode: 'floor', steps: 1 }, maxPrice: '20', ...overrides });

  test('never bids above belowPercent under the reference price', () => {
    const task = floorTask({ reference: { belowPercent: 2 } });
    expect(targetBidPrice(task, snapshotOf(), eth('9.5'))).toBe(eth('9.31'));
    expect(targetBidPrice(task, snapshotOf(), eth('11'))).toBe(eth('9.99'));
    expect(targetBidPrice(task, snapshotOf(), null)).toBe(eth('9.99'));
  });

  test.each([
    ['percent under a GONDI best bid', true, '9.95', { percent: 1 }, '9.85'],
    ['at least one step under a GONDI best bid', true, '9.95', { percent: 0.01 }, '9.94'],
    ['at the rule price when the best bid is not on GONDI', false, '9.95', { percent: 1 }, '9.99'],
  ])('sits %s', (_case, onGondi, bestBid, behindGondi, price) => {
    const snapshot = snapshotOf({
      bestCompetingBid: eth(bestBid),
      bestCompetingBidOnGondi: onGondi,
    });
    expect(targetBidPrice(floorTask({ behindGondi }), snapshot)).toBe(eth(price));
  });
});

describe('ladderPrices', () => {
  const ladder = (offers: number, spacing: string, overrides: object = {}) =>
    taskOf({ ladder: { offers, spacing }, ...overrides });

  test('is the target price alone without a ladder', () => {
    expect(ladderPrices(taskOf(), snapshotOf())).toEqual([eth('8.01')]);
  });

  test('is empty without a target price', () => {
    const task = ladder(3, '0.5', { pricing: { mode: 'floor', percent: 90 } });
    expect(ladderPrices(task, snapshotOf({ floorPrice: null }))).toEqual([]);
  });

  test('puts the lower offers on the multiples of the spacing below the top', () => {
    const task = ladder(4, '0.02', { minPrice: '1', maxPrice: '3' });
    expect(ladderPrices(task, snapshotOf({ bestCompetingBid: eth('2.012') }))).toEqual([
      eth('2.02'),
      eth('2'),
      eth('1.98'),
      eth('1.96'),
    ]);
  });

  test('keeps the lower offers where they are while the top moves within one spacing', () => {
    const task = ladder(3, '0.5');
    expect(ladderPrices(task, snapshotOf({ bestCompetingBid: eth('8.05') })).slice(1)).toEqual(
      ladderPrices(task, snapshotOf({ bestCompetingBid: eth('8.4') })).slice(1),
    );
  });

  test('starts the lower offers strictly below a top on the grid', () => {
    const task = ladder(3, '0.5', { pricing: { mode: 'fixed', price: '8' } });
    expect(ladderPrices(task, snapshotOf())).toEqual([eth('8'), eth('7.5'), eth('7')]);
  });

  test('keeps the second offer at least one spacing below the top', () => {
    const argonauts = ladder(5, '0.03', {
      pricing: { mode: 'fixed', price: '0.41' },
      minPrice: '0.3',
      maxPrice: '0.6',
    });
    expect(ladderPrices(argonauts, snapshotOf())).toEqual([
      eth('0.41'),
      eth('0.36'),
      eth('0.33'),
      eth('0.3'),
    ]);
  });

  test('drops the offers under minPrice', () => {
    const task = ladder(10, '1', { minPrice: '6' });
    expect(ladderPrices(task, snapshotOf())).toEqual([eth('8.01'), eth('7'), eth('6')]);
  });

  test('rounds the offers onto the price step without repeats', () => {
    const task = ladder(4, '0.004');
    expect(ladderPrices(task, snapshotOf())).toEqual([eth('8.01'), eth('8'), eth('7.99')]);
  });
});

describe('ladderPrices on grid levels', () => {
  const argonauts = (price: string, overrides: object = {}) =>
    taskOf({
      ladder: { offers: 6, gapLevels: 5 },
      pricing: { mode: 'fixed', price },
      minPrice: '0.2',
      maxPrice: '1.5',
      ...overrides,
    });
  const grid = snapshotOf({ priceStep: wethBidStep });

  test('puts the lower offers on consecutive levels from the gap below the top', () => {
    expect(ladderPrices(argonauts('0.41'), grid)).toEqual(
      ['0.41', '0.405', '0.404', '0.403', '0.402', '0.401'].map(eth),
    );
  });

  test('keeps the lower offers where they are while the top moves within the gap', () => {
    const lower = (price: string) => ladderPrices(argonauts(price), grid).slice(1);
    expect(lower('0.414')).toEqual(lower('0.41'));
    expect(lower('0.415')).not.toEqual(lower('0.41'));
  });

  test('steps across a tier of the grid', () => {
    expect(ladderPrices(argonauts('1.02'), grid)).toEqual(
      ['1.02', '0.995', '0.994', '0.993', '0.992', '0.991'].map(eth),
    );
  });

  test('drops the offers under minPrice', () => {
    expect(ladderPrices(argonauts('0.41', { minPrice: '0.403' }), grid)).toEqual(
      ['0.41', '0.405', '0.404', '0.403'].map(eth),
    );
  });
});
