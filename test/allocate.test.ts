import { describe, expect, it } from 'vitest';
import { fairShares, totalShare, FleetQuotaError } from '../src/index.js';

const sum = (shares: ReadonlyMap<string, number>): number => totalShare(shares);
const get = (shares: ReadonlyMap<string, number>, id: string): number => shares.get(id) ?? -1;

describe('fairShares', () => {
  it('returns nothing for an empty fleet', () => {
    expect(fairShares(1000, 0, []).size).toBe(0);
  });

  it('splits evenly when every node wants the same thing', () => {
    const shares = fairShares(900, 0, [
      { nodeId: 'a', demand: 1000 },
      { nodeId: 'b', demand: 1000 },
      { nodeId: 'c', demand: 1000 },
    ]);
    expect(get(shares, 'a')).toBeCloseTo(300, 9);
    expect(get(shares, 'b')).toBeCloseTo(300, 9);
    expect(get(shares, 'c')).toBeCloseTo(300, 9);
  });

  it('never allocates more than the ceiling', () => {
    const shares = fairShares(100, 0, [
      { nodeId: 'a', demand: 1e6 },
      { nodeId: 'b', demand: 1e6 },
      { nodeId: 'c', demand: 1e6 },
    ]);
    expect(sum(shares)).toBeLessThanOrEqual(100 + 1e-9);
  });

  it('gives every node exactly what it asked for when the fleet fits', () => {
    const shares = fairShares(1000, 0, [
      { nodeId: 'a', demand: 10 },
      { nodeId: 'b', demand: 25 },
    ]);
    expect(get(shares, 'a')).toBe(10);
    expect(get(shares, 'b')).toBe(25);
    expect(sum(shares)).toBe(35);
  });

  it('redistributes the surplus of a satisfied node to a hungry one', () => {
    const shares = fairShares(100, 0, [
      { nodeId: 'small-1', demand: 10 },
      { nodeId: 'small-2', demand: 10 },
      { nodeId: 'hungry', demand: 500 },
    ]);
    expect(get(shares, 'small-1')).toBeCloseTo(10, 9);
    expect(get(shares, 'small-2')).toBeCloseTo(10, 9);
    expect(get(shares, 'hungry')).toBeCloseTo(80, 9);
  });

  it('beats the headcount split under a sticky balancer, which is the whole point', () => {
    // A thousand arrivals per second, ninety percent of them landing on two
    // of twenty nodes, against a ceiling of a thousand per second.
    const demands = Array.from({ length: 20 }, (_, index) => ({
      nodeId: `node-${index}`,
      demand: index < 2 ? 450 : 100 / 18,
    }));
    const shares = fairShares(1000, 1, demands);

    const naivePerNode = 1000 / 20;
    expect(naivePerNode).toBe(50);

    // The naive split throttles each hot node to 50 of the 450 it needs.
    expect(get(shares, 'node-0')).toBeGreaterThan(440);
    expect(get(shares, 'node-1')).toBeGreaterThan(440);
    expect(sum(shares)).toBeLessThanOrEqual(1000 + 1e-9);

    const served = demands.reduce(
      (total, entry) => total + Math.min(entry.demand, get(shares, entry.nodeId)),
      0,
    );
    const naiveServed = demands.reduce(
      (total, entry) => total + Math.min(entry.demand, naivePerNode),
      0,
    );

    // The headcount split rejects eighty percent of the traffic while
    // running the fleet at twenty percent of its own ceiling.
    expect(naiveServed).toBeCloseTo(200, 6);
    expect(served).toBeGreaterThan(990);
  });

  it('holds an idle node to its floor and no more', () => {
    const shares = fairShares(100, 5, [
      { nodeId: 'idle', demand: 0 },
      { nodeId: 'busy', demand: 1000 },
    ]);
    expect(get(shares, 'idle')).toBe(5);
    expect(get(shares, 'busy')).toBeCloseTo(95, 9);
  });

  it('gives a node its floor even when it asks for less', () => {
    const shares = fairShares(100, 20, [
      { nodeId: 'tiny', demand: 1 },
      { nodeId: 'busy', demand: 1000 },
    ]);
    expect(get(shares, 'tiny')).toBe(20);
    expect(get(shares, 'busy')).toBeCloseTo(80, 9);
  });

  it('refuses when the floors alone would exceed the ceiling', () => {
    const demands = Array.from({ length: 11 }, (_, index) => ({
      nodeId: `n${index}`,
      demand: 1,
    }));
    try {
      fairShares(100, 10, demands);
      expect.unreachable('expected fairShares to refuse');
    } catch (error) {
      expect(error).toBeInstanceOf(FleetQuotaError);
      const err = error as FleetQuotaError;
      expect(err.code).toBe('fleetTooLarge');
      expect(err.message).toContain('110');
      expect(err.message).toContain('shards');
    }
  });

  it('refuses a duplicated node id rather than paying it twice', () => {
    try {
      fairShares(100, 0, [
        { nodeId: 'a', demand: 10 },
        { nodeId: 'a', demand: 10 },
      ]);
      expect.unreachable('expected fairShares to refuse');
    } catch (error) {
      expect((error as FleetQuotaError).code).toBe('badRequest');
      expect((error as FleetQuotaError).message).toContain('twice');
    }
  });

  it('refuses a negative demand', () => {
    expect(() => fairShares(100, 0, [{ nodeId: 'a', demand: -1 }])).toThrow(FleetQuotaError);
  });

  it('refuses a NaN demand instead of reading it as zero', () => {
    try {
      fairShares(100, 0, [{ nodeId: 'a', demand: Number.NaN }]);
      expect.unreachable('expected fairShares to refuse');
    } catch (error) {
      expect((error as FleetQuotaError).code).toBe('badConfig');
      expect((error as FleetQuotaError).message).toContain('finite');
    }
  });

  it('refuses an infinite ceiling', () => {
    expect(() => fairShares(Number.POSITIVE_INFINITY, 0, [{ nodeId: 'a', demand: 1 }])).toThrow(
      FleetQuotaError,
    );
  });

  it('gives a single node everything it wants and no more', () => {
    expect(get(fairShares(100, 0, [{ nodeId: 'solo', demand: 40 }]), 'solo')).toBe(40);
    expect(get(fairShares(100, 0, [{ nodeId: 'solo', demand: 400 }]), 'solo')).toBe(100);
  });

  it('is stable under reordering of the demand list', () => {
    const forwards = fairShares(100, 2, [
      { nodeId: 'a', demand: 10 },
      { nodeId: 'b', demand: 60 },
      { nodeId: 'c', demand: 500 },
    ]);
    const backwards = fairShares(100, 2, [
      { nodeId: 'c', demand: 500 },
      { nodeId: 'b', demand: 60 },
      { nodeId: 'a', demand: 10 },
    ]);
    for (const nodeId of ['a', 'b', 'c']) {
      expect(get(forwards, nodeId)).toBeCloseTo(get(backwards, nodeId), 9);
    }
  });
});
