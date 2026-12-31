import { describe, expect, test } from 'bun:test';

import { aboveBy, belowBy } from '../src/engine/basisPoints';
import { eth } from './fakeMarket';

describe('belowBy and aboveBy', () => {
  test('take a percent off or add one, rounding the addition up', () => {
    expect(belowBy(eth('10'), 2)).toBe(eth('9.8'));
    expect(aboveBy(eth('10'), 1)).toBe(eth('10.1'));
    expect(aboveBy(3n, 1)).toBe(4n);
  });
});
