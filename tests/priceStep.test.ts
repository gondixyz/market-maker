import { describe, expect, test } from 'bun:test';

import {
  ceilToStep,
  flatPriceStep,
  floorToStep,
  openSeaListingStep,
  stepAbove,
  stepBelow,
  stepsBelow,
  wethBidStep,
} from '../src/engine/priceStep';
import { eth } from './fakeMarket';

describe('wethBidStep', () => {
  test.each([
    ['0', '0.0001'],
    ['0.0999', '0.0001'],
    ['0.1', '0.001'],
    ['0.999', '0.001'],
    ['1', '0.01'],
    ['5.899', '0.01'],
  ])('a bid at %s steps by %s', (price, step) => {
    expect(wethBidStep(eth(price))).toBe(eth(step));
  });
});

describe('openSeaListingStep', () => {
  test.each([
    ['0.05, under the four-decimal cap', '0.05', '0.0001'],
    ['0.5, at the fourth decimal', '0.5', '0.0001'],
    ['2.5, at the fourth significant digit', '2.5', '0.001'],
    ['25, at the fourth significant digit', '25', '0.01'],
  ])('%s', (_name, price, step) => {
    expect(openSeaListingStep(eth(price))).toBe(eth(step));
  });
});

describe('grid moves', () => {
  test.each([
    ['0.28567', '0.285', '0.286'],
    ['0.09995', '0.0999', '0.1'],
    ['1.0049', '1', '1.01'],
    ['0.285', '0.285', '0.285'],
  ])('%s floors to %s and ceils to %s', (price, floored, ceiled) => {
    expect(floorToStep(eth(price), wethBidStep)).toBe(eth(floored));
    expect(ceilToStep(eth(price), wethBidStep)).toBe(eth(ceiled));
  });

  test.each([
    ['0.285', '0.286', '0.284'],
    ['0.1', '0.101', '0.0999'],
    ['1', '1.01', '0.999'],
    ['0.0999', '0.1', '0.0998'],
  ])('the grid prices next to %s are %s above and %s below', (price, above, below) => {
    expect(stepAbove(eth(price), wethBidStep)).toBe(eth(above));
    expect(stepBelow(eth(price), wethBidStep)).toBe(eth(below));
  });

  test('a price off the grid moves to the grid prices around it', () => {
    expect(stepAbove(eth('0.2855'), wethBidStep)).toBe(eth('0.286'));
    expect(stepBelow(eth('0.2855'), wethBidStep)).toBe(eth('0.285'));
  });

  test('steps down across a tier boundary and never below zero', () => {
    expect(stepsBelow(eth('1.01'), 3, wethBidStep)).toBe(eth('0.998'));
    expect(stepsBelow(eth('0.0002'), 5, wethBidStep)).toBe(0n);
  });

  test('a venue with no grid leaves prices where they are', () => {
    const noGrid = flatPriceStep(0n);
    expect(floorToStep(123n, noGrid)).toBe(123n);
    expect(stepAbove(123n, noGrid)).toBe(123n);
    expect(stepBelow(123n, noGrid)).toBe(123n);
  });
});
