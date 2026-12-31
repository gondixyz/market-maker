import { describe, expect, test } from 'bun:test';

import { reconcile, type ReconcileInput } from '../src/engine/reconcile';
import { MIN_BID_EXPIRATION_MINUTES } from '../src/engine/task';
import { bidOf, eth, snapshotOf, taskOf } from './fakeMarket';

const NOW = new Date('2030-01-01T00:00:00Z');

const decide = (overrides: Partial<ReconcileInput> = {}) =>
  reconcile({
    task: taskOf(),
    snapshot: snapshotOf(),
    now: NOW,
    pollSeconds: 15,
    referenceFloor: eth('10'),
    exposureAvailable: eth('100'),
    lossLimitReached: false,
    resalePrice: null,
    ...overrides,
  });

describe('reconcile', () => {
  test('places the target bid when the task has none', () => {
    expect(decide()).toEqual({
      type: 'bid',
      keep: [],
      place: [{ price: eth('8.01'), quantity: 1 }],
      cancel: [],
    });
  });

  test.each([
    ['holds the bid under a recent exit sale', eth('7.555'), eth('7.55')],
    ['bids as usual under a ceiling above its target', eth('8.5'), eth('8.01')],
  ])('%s', (_name, rebuyCeiling, price) => {
    expect(decide({ rebuyCeiling })).toMatchObject({ type: 'bid', place: [{ price }] });
  });

  test('waits on rebuyCooldown when the exit ceiling is under minPrice', () => {
    const bid = bidOf();
    expect(decide({ rebuyCeiling: eth('4'), snapshot: snapshotOf({ ownBids: [bid] }) })).toEqual({
      type: 'wait',
      reason: 'rebuyCooldown',
      cancel: [bid],
    });
  });

  test.each([
    ['bids while the collection has room', 2, { type: 'bid' }],
    ['waits once the collection is full', 3, { type: 'wait', reason: 'maxItemsHeld' }],
  ])('a trait bid with maxCollectionItems %s', (_name, heldInCollection, decision) => {
    const task = taskOf({
      kind: 'traitBid',
      trait: { type: 'Eyes', value: 'Zombie' },
      maxItems: 1,
      maxCollectionItems: 3,
    });
    expect(decide({ task, snapshot: snapshotOf({ heldInCollection }) })).toMatchObject(decision);
  });

  test('keeps a bid already at the target and far from expiry', () => {
    const bid = bidOf();
    expect(decide({ snapshot: snapshotOf({ ownBids: [bid] }) })).toEqual({
      type: 'bid',
      keep: [bid],
      place: [],
      cancel: [],
    });
  });

  test('replaces a bid once a competitor outbids it', () => {
    const bid = bidOf();
    const snapshot = snapshotOf({ bestCompetingBid: eth('8.5'), ownBids: [bid] });
    expect(decide({ snapshot })).toEqual({
      type: 'bid',
      keep: [],
      place: [{ price: eth('8.51'), quantity: 1 }],
      cancel: [bid],
    });
  });

  test('refreshes a bid close to its expiry', () => {
    const bid = bidOf({ expiration: new Date(NOW.getTime() + 60_000) });
    expect(decide({ snapshot: snapshotOf({ ownBids: [bid] }) })).toEqual({
      type: 'bid',
      keep: [],
      place: [{ price: eth('8.01'), quantity: 1 }],
      cancel: [bid],
    });
  });

  test.each([
    ['keeps a bid with 10 minutes left at the default poll interval', 15, 0],
    ['refreshes a bid with 10 minutes left when the next round is 10 minutes away', 600, 1],
  ] as const)('%s', (_name, pollSeconds, placed) => {
    const bid = bidOf({ expiration: new Date(NOW.getTime() + 10 * 60_000) });
    const decision = decide({ snapshot: snapshotOf({ ownBids: [bid] }), pollSeconds });
    expect(decision.type === 'bid' && decision.place.length).toBe(placed);
  });

  test('keeps the newest bid and withdraws older duplicates', () => {
    const older = bidOf({ id: '1' });
    const newest = bidOf({ id: '2', placedAt: new Date('2029-12-31T23:59:00Z') });
    expect(decide({ snapshot: snapshotOf({ ownBids: [older, newest] }) })).toEqual({
      type: 'bid',
      keep: [newest],
      place: [],
      cancel: [older],
    });
  });

  test('tells the newest bid by when it was placed, not by its id', () => {
    const older = bidOf({ id: '0xff', placedAt: new Date('2029-12-31T23:00:00Z') });
    const newest = bidOf({ id: '0x01', placedAt: new Date('2029-12-31T23:59:00Z') });
    expect(decide({ snapshot: snapshotOf({ ownBids: [older, newest] }) })).toEqual({
      type: 'bid',
      keep: [newest],
      place: [],
      cancel: [older],
    });
  });

  test('halts and withdraws the active bids once one fills', () => {
    const filled = bidOf({ id: '1', active: false, executions: 1 });
    const active = bidOf({ id: '2' });
    expect(decide({ snapshot: snapshotOf({ ownBids: [filled, active] }) })).toEqual({
      type: 'halt',
      reason: 'filled',
      cancel: [active],
    });
  });

  test('keeps bidding for what a partly filled bid has left to buy', () => {
    const task = taskOf({ quantity: 3 });
    const bid = bidOf({ maxExecutions: 3, executions: 1 });
    expect(decide({ task, snapshot: snapshotOf({ ownBids: [bid] }) })).toEqual({
      type: 'bid',
      keep: [bid],
      place: [],
      cancel: [],
    });
  });

  test('replaces a partly filled bid at a new price for only what is left to buy', () => {
    const task = taskOf({ quantity: 3 });
    const bid = bidOf({ maxExecutions: 3, executions: 1 });
    const snapshot = snapshotOf({ bestCompetingBid: eth('8.5'), ownBids: [bid] });
    expect(decide({ task, snapshot })).toEqual({
      type: 'bid',
      keep: [],
      place: [{ price: eth('8.51'), quantity: 2 }],
      cancel: [bid],
    });
  });

  test('halts once its bids have bought the whole quantity', () => {
    const task = taskOf({ quantity: 2 });
    const ownBids = [
      bidOf({ id: '1', active: false, maxExecutions: 2, executions: 1 }),
      bidOf({ id: '2', active: false, maxExecutions: 1, executions: 1 }),
    ];
    expect(decide({ task, snapshot: snapshotOf({ ownBids }) })).toMatchObject({
      type: 'halt',
      reason: 'filled',
    });
  });

  describe('with maxItems', () => {
    const task = taskOf({ quantity: 2, maxItems: 3 });

    test('keeps bidding after a fill, for what the wallet may still hold', () => {
      const filled = bidOf({ id: '1', active: false, maxExecutions: 2, executions: 2 });
      expect(decide({ task, snapshot: snapshotOf({ ownBids: [filled], held: 2 }) })).toEqual({
        type: 'bid',
        keep: [],
        place: [{ price: eth('8.01'), quantity: 1 }],
        cancel: [],
      });
    });

    test('withdraws its bid while the wallet holds maxItems', () => {
      const bid = bidOf({ maxExecutions: 2 });
      expect(decide({ task, snapshot: snapshotOf({ ownBids: [bid], held: 3 }) })).toEqual({
        type: 'wait',
        reason: 'maxItemsHeld',
        cancel: [bid],
      });
    });

    test('bids again once an item leaves the wallet', () => {
      expect(decide({ task, snapshot: snapshotOf({ held: 2 }) })).toMatchObject({
        type: 'bid',
        place: [{ quantity: 1 }],
      });
    });

    test('commits only what it may still buy against the balance', () => {
      expect(decide({ task, snapshot: snapshotOf({ held: 2, balance: eth('8.01') }) }).type).toBe(
        'bid',
      );
    });
  });

  describe('with maxHeldValue', () => {
    test.each([
      ['bids for every item the cap leaves room for', { maxHeldValue: '20' }, 0, 2],
      ['counts held items at the floor', { maxHeldValue: '20' }, 1, 1],
      ['caps a quantity under maxItems by value', { maxHeldValue: '20', maxItems: 5 }, 0, 2],
      ['caps a quantity under value by maxItems', { maxHeldValue: '40', maxItems: 2 }, 0, 2],
      ['lets maxItems bind after fills', { maxHeldValue: '40', maxItems: 2 }, 1, 1],
    ])('%s', (_case, overrides, held, quantity) => {
      const task = taskOf({ quantity: 5, ...overrides });
      expect(decide({ task, snapshot: snapshotOf({ held }) })).toMatchObject({
        type: 'bid',
        place: [{ price: eth('8.01'), quantity }],
      });
    });

    test('keeps bidding after a fill instead of halting', () => {
      const task = taskOf({ maxHeldValue: '20' });
      const filled = bidOf({ id: '1', active: false, executions: 1 });
      expect(decide({ task, snapshot: snapshotOf({ ownBids: [filled], held: 1 }) })).toEqual({
        type: 'bid',
        keep: [],
        place: [{ price: eth('8.01'), quantity: 1 }],
        cancel: [],
      });
    });

    test('withdraws its bid once the next item would take the holding past the cap', () => {
      const task = taskOf({ maxHeldValue: '18' });
      const bid = bidOf();
      expect(decide({ task, snapshot: snapshotOf({ ownBids: [bid], held: 1 }) })).toEqual({
        type: 'wait',
        reason: 'maxHeldValue',
        cancel: [bid],
      });
    });

    test('waits for a floor to value the items it holds', () => {
      const task = taskOf({ maxHeldValue: '20' });
      expect(decide({ task, snapshot: snapshotOf({ floorPrice: null, held: 1 }) })).toMatchObject({
        type: 'wait',
        reason: 'noPrice',
      });
    });

    test('needs no floor while it holds nothing', () => {
      const task = taskOf({ maxHeldValue: '20' });
      expect(decide({ task, snapshot: snapshotOf({ floorPrice: null }) })).toMatchObject({
        type: 'bid',
        place: [{ quantity: 1 }],
      });
    });
  });

  test('halts when the floor moves past the threshold, in either direction', () => {
    const task = taskOf({ haltOnFloorMovePercent: 10 });
    expect(decide({ task, snapshot: snapshotOf({ floorPrice: eth('11') }) }).type).toBe('bid');
    expect(decide({ task, snapshot: snapshotOf({ floorPrice: eth('11.01') }) })).toMatchObject({
      type: 'halt',
      reason: 'floorMoved',
    });
    expect(decide({ task, snapshot: snapshotOf({ floorPrice: eth('8.99') }) })).toMatchObject({
      type: 'halt',
      reason: 'floorMoved',
    });
  });

  test.each([
    ['insufficientBalance', { snapshot: snapshotOf({ balance: eth('8') }) }],
    ['insufficientAllowance', { snapshot: snapshotOf({ allowance: eth('8') }) }],
    ['exposureLimit', { exposureAvailable: eth('8') }],
  ] as const)('waits on %s and withdraws what it cannot back', (reason, overrides) => {
    const bid = bidOf();
    const snapshot = {
      ...snapshotOf({ ownBids: [bid] }),
      ...('snapshot' in overrides ? { ...overrides.snapshot, ownBids: [bid] } : {}),
    };
    expect(decide({ ...overrides, snapshot })).toEqual({ type: 'wait', reason, cancel: [bid] });
  });

  test('commits price times quantity against the balance', () => {
    const task = taskOf({ quantity: 3 });
    expect(decide({ task, snapshot: snapshotOf({ balance: eth('24') }) })).toMatchObject({
      type: 'wait',
      reason: 'insufficientBalance',
    });
  });
});

describe('reconcile at a loss cap', () => {
  test('withdraws its bid and waits', () => {
    const bid = bidOf();
    expect(decide({ snapshot: snapshotOf({ ownBids: [bid] }), lossLimitReached: true })).toEqual({
      type: 'wait',
      reason: 'lossLimit',
      cancel: [bid],
    });
  });

  test('still halts a task that bought its quantity', () => {
    const bid = bidOf({ executions: 1, active: false });
    expect(decide({ snapshot: snapshotOf({ ownBids: [bid] }), lossLimitReached: true })).toEqual({
      type: 'halt',
      reason: 'filled',
      cancel: [],
    });
  });
});

describe('reconcile on a collection with actions disabled', () => {
  test.each([
    ['its bid', taskOf(), 0],
    [
      'its wall at maxItems',
      taskOf({ maxItems: 2, ladder: { offers: 2, spacing: '0.5', wallItems: 1 } }),
      2,
    ],
    ['its resale offer at maxItems', taskOf({ maxItems: 2 }), 2],
  ])('withdraws %s and places nothing', (_name, task, held) => {
    const bid = bidOf();
    const snapshot = snapshotOf({ actionsEnabled: false, held, ownBids: [bid] });
    expect(decide({ task, snapshot, resalePrice: eth('7') })).toEqual({
      type: 'wait',
      reason: 'actionsDisabled',
      cancel: [bid],
    });
  });

  test('bids as usual once they are enabled again', () => {
    expect(decide({ snapshot: snapshotOf({ actionsEnabled: true }) }).type).toBe('bid');
  });
});

describe('reconcile on a crossed book', () => {
  test('withdraws its bid while the floor is under the best competing bid', () => {
    const bid = bidOf();
    const snapshot = snapshotOf({
      floorPrice: eth('7'),
      bestCompetingBid: eth('8'),
      ownBids: [bid],
    });
    expect(decide({ snapshot })).toEqual({ type: 'wait', reason: 'crossedBook', cancel: [bid] });
  });

  test('waits rather than halting on a floor move when the floor is under the best bid', () => {
    const task = taskOf({ haltOnFloorMovePercent: 20 });
    const snapshot = snapshotOf({ floorPrice: 6n, bestCompetingBid: eth('8') });
    expect(decide({ task, snapshot })).toEqual({
      type: 'wait',
      reason: 'crossedBook',
      cancel: [],
    });
  });

  test.each([
    [
      'a floor equal to the best bid',
      snapshotOf({ floorPrice: eth('8'), bestCompetingBid: eth('8') }),
    ],
    ['no best bid', snapshotOf({ floorPrice: eth('7'), bestCompetingBid: null })],
    ['no floor', snapshotOf({ floorPrice: null, bestCompetingBid: eth('8') })],
  ])('bids as usual with %s', (_case, snapshot) => {
    expect(decide({ snapshot }).type).toBe('bid');
  });
});

describe('reconcile with a bid the marketplace will not cancel yet', () => {
  const recent = bidOf({ id: 'recent', cancellableFrom: new Date(NOW.getTime() + 60_000) });

  test('keeps the bid rather than placing a second one beside it at the new price', () => {
    const snapshot = snapshotOf({ bestCompetingBid: eth('8.5'), ownBids: [recent] });
    expect(decide({ snapshot })).toEqual({ type: 'bid', keep: [recent], place: [], cancel: [] });
  });

  test('withdraws the older duplicates it can and leaves the rest to a later round', () => {
    const cancellable = bidOf({ id: 'old', placedAt: new Date('2029-12-31T23:00:00Z') });
    const locked = bidOf({
      id: 'locked',
      placedAt: new Date('2029-12-31T23:58:00Z'),
      cancellableFrom: new Date(NOW.getTime() + 30_000),
    });
    const newest = { ...recent, placedAt: new Date('2029-12-31T23:59:00Z') };
    expect(decide({ snapshot: snapshotOf({ ownBids: [cancellable, locked, newest] }) })).toEqual({
      type: 'bid',
      keep: [newest, locked],
      place: [],
      cancel: [cancellable],
    });
  });

  test('refreshes an OpenSea offer of the shortest bid lifetime before it expires', () => {
    const placedAt = new Date(NOW.getTime() - (MIN_BID_EXPIRATION_MINUTES - 2) * 60_000);
    const offer = bidOf({
      venue: 'opensea',
      placedAt,
      cancellableFrom: new Date(placedAt.getTime() + 330_000),
      expiration: new Date(placedAt.getTime() + MIN_BID_EXPIRATION_MINUTES * 60_000),
    });
    const task = taskOf({ expirationMinutes: MIN_BID_EXPIRATION_MINUTES });
    expect(decide({ task, snapshot: snapshotOf({ ownBids: [offer] }) })).toEqual({
      type: 'bid',
      keep: [],
      place: [{ price: eth('8.01'), quantity: 1 }],
      cancel: [offer],
    });
  });

  test('waits without cancelling it, and cancels it once the marketplace allows', () => {
    const snapshot = snapshotOf({ ownBids: [recent] });
    expect(decide({ snapshot, lossLimitReached: true })).toEqual({
      type: 'wait',
      reason: 'lossLimit',
      cancel: [],
    });
    expect(
      decide({ snapshot, lossLimitReached: true, now: new Date(NOW.getTime() + 60_000) }),
    ).toEqual({ type: 'wait', reason: 'lossLimit', cancel: [recent] });
  });

  test.each([
    [
      'filled',
      {
        snapshot: snapshotOf({
          ownBids: [bidOf({ id: 'filled', active: false, executions: 1 }), recent],
        }),
      },
    ],
    [
      'floorMoved',
      {
        task: taskOf({ haltOnFloorMovePercent: 10 }),
        snapshot: snapshotOf({ floorPrice: eth('12'), ownBids: [recent] }),
      },
    ],
  ] as const)('halts on %s without cancelling it', (reason, overrides) => {
    const old = bidOf({ id: 'old', placedAt: new Date('2029-12-31T22:00:00Z') });
    const snapshot = { ...overrides.snapshot, ownBids: [...overrides.snapshot.ownBids, old] };
    expect(decide({ ...overrides, snapshot })).toEqual({ type: 'halt', reason, cancel: [old] });
  });

  test('replaces it as usual once it can be cancelled', () => {
    const snapshot = snapshotOf({ bestCompetingBid: eth('8.5'), ownBids: [recent] });
    expect(decide({ snapshot, now: new Date(NOW.getTime() + 60_000) })).toEqual({
      type: 'bid',
      keep: [],
      place: [{ price: eth('8.51'), quantity: 1 }],
      cancel: [recent],
    });
  });
});

describe('reconcile a ladder of offers', () => {
  const task = taskOf({ ladder: { offers: 3, spacing: '0.5' } });
  const top = bidOf({ id: 'top', price: eth('8.01') });
  const middle = bidOf({ id: 'middle', price: eth('7.5') });
  const bottom = bidOf({ id: 'bottom', price: eth('7') });

  test('places every offer of the ladder', () => {
    expect(decide({ task })).toEqual({
      type: 'bid',
      keep: [],
      place: [
        { price: eth('8.01'), quantity: 1 },
        { price: eth('7.5'), quantity: 1 },
        { price: eth('7'), quantity: 1 },
      ],
      cancel: [],
    });
  });

  test('keeps every offer already on the ladder', () => {
    const snapshot = snapshotOf({ ownBids: [bottom, top, middle] });
    expect(decide({ task, snapshot })).toEqual({
      type: 'bid',
      keep: [top, middle, bottom],
      place: [],
      cancel: [],
    });
  });

  test('replaces only the top offer when the top price moves within one spacing', () => {
    const snapshot = snapshotOf({ bestCompetingBid: eth('8.2'), ownBids: [top, middle, bottom] });
    expect(decide({ task, snapshot })).toEqual({
      type: 'bid',
      keep: [middle, bottom],
      place: [{ price: eth('8.21'), quantity: 1 }],
      cancel: [top],
    });
  });

  test('refreshes only the offer close to its expiry', () => {
    const expiring = { ...bottom, expiration: new Date(NOW.getTime() + 60_000) };
    const snapshot = snapshotOf({ ownBids: [top, middle, expiring] });
    expect(decide({ task, snapshot })).toEqual({
      type: 'bid',
      keep: [top, middle],
      place: [{ price: eth('7'), quantity: 1 }],
      cancel: [expiring],
    });
  });

  test('replaces every offer when the quantity changes', () => {
    const ladder = taskOf({ quantity: 2, ladder: { offers: 3, spacing: '0.5' } });
    const snapshot = snapshotOf({ ownBids: [top, middle, bottom] });
    expect(decide({ task: ladder, snapshot })).toMatchObject({ type: 'bid', keep: [] });
    const fresh = [top, middle, bottom].map((bid) => ({ ...bid, maxExecutions: 2 }));
    expect(decide({ task: ladder, snapshot: snapshotOf({ ownBids: fresh }) })).toMatchObject({
      type: 'bid',
      keep: fresh,
      place: [],
    });
  });

  test('checks the balance against the top offer alone', () => {
    expect(decide({ task, snapshot: snapshotOf({ balance: eth('8.01') }) }).type).toBe('bid');
    expect(decide({ task, exposureAvailable: eth('8.01') }).type).toBe('bid');
  });

  test('withdraws every offer on a wait', () => {
    const snapshot = snapshotOf({ ownBids: [top, middle, bottom] });
    expect(decide({ task, snapshot, lossLimitReached: true })).toEqual({
      type: 'wait',
      reason: 'lossLimit',
      cancel: [top, middle, bottom],
    });
  });

  test('places nothing while an offer off the ladder cannot be cancelled yet', () => {
    const locked = bidOf({
      id: 'locked',
      price: eth('8.01'),
      cancellableFrom: new Date(NOW.getTime() + 60_000),
    });
    const snapshot = snapshotOf({ bestCompetingBid: eth('8.2'), ownBids: [locked, middle] });
    expect(decide({ task, snapshot })).toEqual({
      type: 'bid',
      keep: [middle, locked],
      place: [],
      cancel: [],
    });
  });

  test('places the rest beside an offer on the ladder that cannot be cancelled yet', () => {
    const locked = { ...top, cancellableFrom: new Date(NOW.getTime() + 60_000) };
    expect(decide({ task, snapshot: snapshotOf({ ownBids: [locked] }) })).toEqual({
      type: 'bid',
      keep: [locked],
      place: [
        { price: eth('7.5'), quantity: 1 },
        { price: eth('7'), quantity: 1 },
      ],
      cancel: [],
    });
  });
});

describe('reconcile a ladder wall at maxItems', () => {
  const task = taskOf({ maxItems: 2, ladder: { offers: 3, spacing: '0.5', wallItems: 1 } });
  const top = bidOf({ id: 'top', price: eth('8.01') });
  const middle = bidOf({ id: 'middle', price: eth('7.5') });
  const bottom = bidOf({ id: 'bottom', price: eth('7') });

  test('keeps the lower offers up and withdraws the top one', () => {
    const snapshot = snapshotOf({ held: 2, ownBids: [top, middle, bottom] });
    expect(decide({ task, snapshot })).toEqual({
      type: 'bid',
      keep: [middle, bottom],
      place: [],
      cancel: [top],
    });
  });

  test('withdraws every offer once the wallet holds wallItems past maxItems', () => {
    const snapshot = snapshotOf({ held: 3, ownBids: [middle, bottom] });
    expect(decide({ task, snapshot })).toEqual({
      type: 'wait',
      reason: 'maxItemsHeld',
      cancel: [middle, bottom],
    });
  });

  test('buys only what is left of wallItems', () => {
    const wide = taskOf({
      quantity: 3,
      maxItems: 2,
      ladder: { offers: 3, spacing: '0.5', wallItems: 2 },
    });
    expect(decide({ task: wide, snapshot: snapshotOf({ held: 3 }) })).toMatchObject({
      type: 'bid',
      place: [
        { price: eth('7.5'), quantity: 1 },
        { price: eth('7'), quantity: 1 },
      ],
    });
  });

  test('waits on maxItems when the balance cannot pay its highest offer', () => {
    const snapshot = snapshotOf({ held: 2, balance: eth('7') });
    expect(decide({ task, snapshot })).toMatchObject({
      type: 'wait',
      reason: 'maxItemsHeld',
    });
    expect(decide({ task, snapshot: snapshotOf({ held: 2, balance: eth('7.5') }) }).type).toBe(
      'bid',
    );
  });

  test('falls back to the resale offer when the wall cannot be paid for', () => {
    const snapshot = snapshotOf({ held: 2, balance: eth('7.2') });
    expect(decide({ task, snapshot, resalePrice: eth('7.1') })).toMatchObject({
      type: 'resale',
      reason: 'maxItemsHeld',
      place: [{ price: eth('7.1'), quantity: 1 }],
    });
  });

  test('still stops at a loss cap', () => {
    const snapshot = snapshotOf({ held: 2 });
    expect(decide({ task, snapshot, lossLimitReached: true })).toMatchObject({
      type: 'wait',
      reason: 'lossLimit',
    });
  });

  test('waits on maxItems as before without a wall', () => {
    const plain = taskOf({ maxItems: 2, ladder: { offers: 3, spacing: '0.5' } });
    expect(decide({ task: plain, snapshot: snapshotOf({ held: 2 }) })).toMatchObject({
      type: 'wait',
      reason: 'maxItemsHeld',
    });
  });
});

describe('reconcile with a resale price', () => {
  const task = taskOf({ maxItems: 2 });
  const full = snapshotOf({ held: 2 });

  test('keeps one offer for one item at the resale price instead of waiting on maxItems', () => {
    expect(decide({ task, snapshot: full, resalePrice: eth('7') })).toEqual({
      type: 'resale',
      reason: 'maxItemsHeld',
      price: eth('7'),
      keep: [],
      place: [{ price: eth('7'), quantity: 1 }],
      cancel: [],
    });
  });

  test('keeps a resale offer already at the price', () => {
    const bid = bidOf({ price: eth('7') });
    const snapshot = snapshotOf({ held: 2, ownBids: [bid] });
    expect(decide({ task, snapshot, resalePrice: eth('7') })).toMatchObject({
      type: 'resale',
      keep: [bid],
      place: [],
      cancel: [],
    });
  });

  test.each([
    ['maxHeldValue', { task: taskOf({ maxHeldValue: '10' }), snapshot: snapshotOf({ held: 1 }) }],
    ['exposureLimit', { exposureAvailable: eth('1') }],
    ['lossLimit', { lossLimitReached: true }],
  ] as const)('stands in for a wait on %s', (reason, overrides) => {
    expect(decide({ ...overrides, resalePrice: eth('7') })).toMatchObject({
      type: 'resale',
      reason,
    });
  });

  test('ignores the resale price while the task can bid as usual', () => {
    expect(decide({ task, resalePrice: eth('7') }).type).toBe('bid');
  });

  test.each([
    [
      'on a crossed book',
      { snapshot: snapshotOf({ held: 2, floorPrice: eth('7') }) },
      'crossedBook',
    ],
    [
      'when the WETH does not cover it',
      { snapshot: snapshotOf({ held: 2, balance: eth('6') }) },
      'maxItemsHeld',
    ],
  ] as const)('still waits %s', (_name, overrides, reason) => {
    expect(decide({ task, resalePrice: eth('7'), ...overrides })).toMatchObject({
      type: 'wait',
      reason,
    });
  });

  test('withdraws the ladder before placing the resale offer', () => {
    const bid = bidOf();
    const snapshot = snapshotOf({ held: 2, ownBids: [bid] });
    expect(decide({ task, snapshot, resalePrice: eth('7') })).toMatchObject({
      type: 'resale',
      place: [{ price: eth('7'), quantity: 1 }],
      cancel: [bid],
    });
  });
});

describe('reconcile a wallOnly ladder', () => {
  const task = taskOf({
    maxItems: 2,
    ladder: { offers: 3, spacing: '0.5', wallItems: 1, wallOnly: true },
  });

  test('places only the lower offers below maxItems', () => {
    expect(decide({ task })).toEqual({
      type: 'bid',
      keep: [],
      place: [
        { price: eth('7.5'), quantity: 1 },
        { price: eth('7'), quantity: 1 },
      ],
      cancel: [],
    });
  });

  test('withdraws an offer left at the top price', () => {
    const top = bidOf({ id: 'top', price: eth('8.01') });
    expect(decide({ task, snapshot: snapshotOf({ ownBids: [top] }) })).toMatchObject({
      type: 'bid',
      cancel: [top],
    });
  });

  test('checks the balance against its highest offer', () => {
    expect(decide({ task, snapshot: snapshotOf({ balance: eth('7.5') }) }).type).toBe('bid');
    expect(decide({ task, snapshot: snapshotOf({ balance: eth('7.4') }) })).toMatchObject({
      type: 'wait',
      reason: 'insufficientBalance',
    });
  });

  test('keeps the same offers up as a wall at maxItems', () => {
    expect(decide({ task, snapshot: snapshotOf({ held: 2 }) })).toMatchObject({
      type: 'bid',
      place: [
        { price: eth('7.5'), quantity: 1 },
        { price: eth('7'), quantity: 1 },
      ],
    });
  });

  test('waits on a price when the ladder has no lower offer', () => {
    const single = taskOf({ ladder: { offers: 1, spacing: '0.5', wallOnly: true } });
    expect(decide({ task: single })).toMatchObject({ type: 'wait', reason: 'noPrice' });
  });
});
