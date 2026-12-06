import { describe, expect, it } from '@effect/vitest';
import { compareVersions, heldVersions, isCancellable } from './publish.ts';
import type { ItemState } from './store.ts';

describe('compareVersions', () => {
  it.each([
    { left: '1.10.0', right: '1.2.0', expectedSign: 1 },
    { left: '1.9.0', right: '1.10.0', expectedSign: -1 },
    { left: '1.3', right: '1.3.0', expectedSign: 0 },
    { left: '1.3', right: '1.3.0.0', expectedSign: 0 },
    { left: '1.3', right: '1.3.0.1', expectedSign: -1 },
    { left: '1.2.3.10', right: '1.2.3.2', expectedSign: 1 },
    { left: '01.2', right: '1.2', expectedSign: 0 },
  ])(
    'orders $left against $right numerically as sign $expectedSign',
    ({ left, right, expectedSign }) => {
      expect(Math.sign(compareVersions(left, right))).toBe(expectedSign);
    },
  );
});

describe('heldVersions', () => {
  it('collects versions across holding states and multiple channels, skipping missing crxVersion', () => {
    expect(
      heldVersions({
        publishedItemRevisionStatus: {
          state: 'PUBLISHED_TO_TESTERS',
          distributionChannels: [
            { deployPercentage: 50, crxVersion: '1.1.0' },
            { deployPercentage: 50 },
            { deployPercentage: 100, crxVersion: '1.2.0' },
          ],
        },
        submittedItemRevisionStatus: {
          state: 'PENDING_REVIEW',
          distributionChannels: [{ deployPercentage: 100, crxVersion: '1.3.0' }],
        },
      }),
    ).toEqual([
      { version: '1.1.0', revision: 'published', state: 'PUBLISHED_TO_TESTERS' },
      { version: '1.2.0', revision: 'published', state: 'PUBLISHED_TO_TESTERS' },
      { version: '1.3.0', revision: 'submitted', state: 'PENDING_REVIEW' },
    ]);
  });

  it.each<ItemState>(['REJECTED', 'CANCELLED', 'ITEM_STATE_UNSPECIFIED'])(
    'excludes non-holding state %s',
    state => {
      expect(
        heldVersions({
          publishedItemRevisionStatus: {
            state,
            distributionChannels: [{ crxVersion: '1.0.0' }],
          },
          submittedItemRevisionStatus: {
            state,
            distributionChannels: [{ crxVersion: '1.1.0' }],
          },
        }),
      ).toEqual([]);
    },
  );
});

describe('isCancellable', () => {
  it.each<{ state: ItemState | undefined; expected: boolean }>([
    { state: 'PENDING_REVIEW', expected: true },
    { state: 'STAGED', expected: true },
    { state: 'PUBLISHED', expected: false },
    { state: 'PUBLISHED_TO_TESTERS', expected: false },
    { state: 'REJECTED', expected: false },
    { state: 'CANCELLED', expected: false },
    { state: 'ITEM_STATE_UNSPECIFIED', expected: false },
    { state: undefined, expected: false },
  ])('returns $expected for submitted state $state', ({ state, expected }) => {
    expect(
      isCancellable(state === undefined ? {} : { submittedItemRevisionStatus: { state } }),
    ).toBe(expected);
  });
});
