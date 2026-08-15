import { describe, expect, it } from 'vitest';
import {
  FleetLimiter,
  FleetQuotaError,
  QuotaCoordinator,
  type Lease,
} from '../src/index.js';

const LIMIT = 1000;
const WINDOW = 1000;
const TTL = 1000;
const SKEW = 20;
const NODES = 20;
const RUN_MS = 20_000;

/** Routes ninety percent of a steady one per millisecond stream to two nodes. */
function arrivalTarget(ms: number): number {
  if (ms % 10 < 9) return ms % 2;
  return 2 + (Math.floor(ms / 10) % (NODES - 2));
}

function buildCoordinator(): QuotaCoordinator {
  return new QuotaCoordinator({
    limit: LIMIT,
    windowMs: WINDOW,
    leaseTtlMs: TTL,
    enforcement: 'safety',
    maxClockSkewMs: SKEW,
    startupMode: 'fresh',
    floorShare: 1,
    coordinatorId: 'coord',
    startedAt: 0,
    now: () => 0,
  });
}

function buildLimiters(): FleetLimiter[] {
  return Array.from(
    { length: NODES },
    (_, index) =>
      new FleetLimiter({
        nodeId: `node-${index}`,
        windowMs: WINDOW,
        partition: { onUnreachable: 'shed' },
        now: () => 0,
      }),
  );
}

interface RunResult {
  readonly served: number[];
  readonly servedLate: number;
  readonly total: number;
}

function runLeasedFleet(crashAt: number | null = null): RunResult {
  const coordinator = buildCoordinator();
  const limiters = buildLimiters();
  const served = new Array<number>(NODES).fill(0);
  const dead = new Set<number>();
  let servedLate = 0;
  let total = 0;

  for (let t = 0; t < RUN_MS; t++) {
    if (crashAt !== null && t === crashAt) dead.add(3);

    if (t % 10 === 0) {
      for (let index = 0; index < NODES; index++) {
        if (dead.has(index)) continue;
        const limiter = limiters[index];
        if (limiter === undefined) continue;
        try {
          if (limiter.state(t) === 'unleased') {
            limiter.installLease(
              coordinator.acquire({ nodeId: `node-${index}`, demand: limiter.demand(t) }, t),
              t,
            );
          } else if (limiter.shouldRenew(t)) {
            limiter.installLease(coordinator.renew(limiter.renewalRequest(t), t), t);
          }
        } catch (error) {
          // A node that cannot get capacity keeps whatever it has and
          // tries again. That is the real behaviour of a client loop.
          expect(error).toBeInstanceOf(FleetQuotaError);
        }
      }
      expect(coordinator.committedShare(t)).toBeLessThanOrEqual(LIMIT + 1e-9);
    }

    const index = arrivalTarget(t);
    if (dead.has(index)) continue;
    const limiter = limiters[index];
    if (limiter === undefined) continue;
    if (limiter.tryAcquire(1, t).allowed) {
      served[index] = (served[index] ?? 0) + 1;
      total += 1;
      if (t >= RUN_MS - 5000) servedLate += 1;
    }
  }

  return { served, servedLate, total };
}

/** The same arrival stream against a fixed `limit / nodeCount` share. */
function runHeadcountFleet(): RunResult {
  const served = new Array<number>(NODES).fill(0);
  let servedLate = 0;
  let total = 0;

  const limiters = buildLimiters();
  for (let index = 0; index < NODES; index++) {
    const limiter = limiters[index];
    if (limiter === undefined) continue;
    const lease: Lease = {
      leaseId: `fixed:${index}`,
      nodeId: `node-${index}`,
      coordinatorId: 'fixed',
      epoch: 1,
      share: LIMIT / NODES,
      windowMs: WINDOW,
      issuedAt: 0,
      expiresAt: RUN_MS * 2,
      usableUntil: RUN_MS * 2,
      reclaimableAt: RUN_MS * 2,
      renewAfter: RUN_MS * 2,
      enforcement: 'safety',
      maxClockSkewMs: 0,
    };
    limiter.installLease(lease, 0);
  }

  for (let t = 0; t < RUN_MS; t++) {
    const index = arrivalTarget(t);
    const limiter = limiters[index];
    if (limiter === undefined) continue;
    if (limiter.tryAcquire(1, t).allowed) {
      served[index] = (served[index] ?? 0) + 1;
      total += 1;
      if (t >= RUN_MS - 5000) servedLate += 1;
    }
  }

  return { served, servedLate, total };
}

describe('a fleet behind a sticky balancer', () => {
  it('serves what the headcount split throws away', () => {
    const leased = runLeasedFleet();
    const headcount = runHeadcountFleet();

    // Five windows of steady state, against a ceiling of 1000 per window.
    // The headcount split runs the fleet at about a fifth of its own
    // ceiling; the leased fleet runs at essentially all of it.
    expect(headcount.servedLate).toBeLessThan(1100);
    expect(leased.servedLate).toBeGreaterThan(4900);
    expect(leased.servedLate / headcount.servedLate).toBeGreaterThan(4);
  });

  it('never lets the fleet spend more than the ceiling allows', () => {
    // The bucket on every node starts empty and is only ever filled by
    // refill at its granted rate, and the sum of granted rates is capped
    // by the coordinator, so the total spent over any interval is bounded
    // by the ceiling times that interval. No burst allowance hides here.
    const leased = runLeasedFleet();
    expect(leased.total).toBeLessThanOrEqual((LIMIT * RUN_MS) / WINDOW + 1e-6);
  });

  it('hands the hot nodes most of the ceiling and the cold nodes what they need', () => {
    const leased = runLeasedFleet();
    const hot = (leased.served[0] ?? 0) + (leased.served[1] ?? 0);
    const cold = leased.served.slice(2).reduce((sum, count) => sum + count, 0);
    expect(hot).toBeGreaterThan(cold * 5);
    // Cold nodes see about 5.6 arrivals per window and should lose almost
    // none of them, which the headcount split also manages. The point is
    // that giving the hot nodes their share did not cost the cold ones.
    expect(cold).toBeGreaterThan(1750);
  });

  it('keeps the invariant when a node disappears mid run', () => {
    const leased = runLeasedFleet(9_000);
    expect(leased.total).toBeLessThanOrEqual((LIMIT * RUN_MS) / WINDOW + 1e-6);
    expect(leased.served[3] ?? 0).toBeGreaterThan(0);
  });
});

describe('a partitioned node with a lagging clock', () => {
  const CEILING = 100;
  const LAG = 100;

  function measure(enforcement: 'safety' | 'billing'): number {
    const coordinator = new QuotaCoordinator({
      limit: CEILING,
      windowMs: 1000,
      leaseTtlMs: 1000,
      enforcement,
      maxClockSkewMs: LAG,
      startupMode: 'fresh',
      coordinatorId: 'coord',
      startedAt: 0,
      now: () => 0,
    });

    // The partitioned node's clock runs `LAG` milliseconds behind the
    // coordinator's, which is exactly the bound that was declared.
    const stale = new FleetLimiter({
      nodeId: 'stale',
      windowMs: 1000,
      partition: { onUnreachable: 'shed' },
      now: () => -LAG,
    });
    const replacement = new FleetLimiter({
      nodeId: 'replacement',
      windowMs: 1000,
      partition: { onUnreachable: 'shed' },
      now: () => 0,
    });

    stale.installLease(coordinator.acquire({ nodeId: 'stale', demand: 1000 }, 0), -LAG);

    let worst = 0;
    for (let t = 0; t <= 2000; t += 5) {
      if (replacement.state(t) === 'unleased') {
        try {
          replacement.installLease(
            coordinator.acquire({ nodeId: 'replacement', demand: 1000 }, t),
            t,
          );
        } catch (error) {
          expect(error).toBeInstanceOf(FleetQuotaError);
        }
      }
      // The stale node never renews, and it reads every deadline against
      // its own slow clock.
      const combined = stale.currentShare(t - LAG) + replacement.currentShare(t);
      worst = Math.max(worst, combined);
    }
    return worst;
  }

  it('cannot push a safety fleet over its ceiling', () => {
    expect(measure('safety')).toBe(CEILING);
  });

  it('does push a billing fleet over its ceiling, which is the accepted trade', () => {
    // Reclaiming at the nominal deadline is what the naive implementation
    // does in every mode. Here it is a declared choice with a bounded
    // cost, and the bound is one share for one skew width.
    expect(measure('billing')).toBe(CEILING * 2);
  });
});

describe('a coordinator that restarted', () => {
  function grantAt(startupMode: 'fresh' | 'recovering'): number {
    const first = new QuotaCoordinator({
      limit: 100,
      windowMs: 1000,
      leaseTtlMs: 1000,
      enforcement: 'safety',
      maxClockSkewMs: 100,
      startupMode: 'fresh',
      coordinatorId: 'coord-1',
      startedAt: 0,
      now: () => 0,
    });
    const survivorLease = first.acquire({ nodeId: 'survivor', demand: 1000 }, 0);
    expect(survivorLease.share).toBe(100);
    expect(survivorLease.usableUntil).toBe(900);

    // The process dies at t=50 and comes back with an empty ledger.
    const second = new QuotaCoordinator({
      limit: 100,
      windowMs: 1000,
      leaseTtlMs: 1000,
      enforcement: 'safety',
      maxClockSkewMs: 100,
      startupMode,
      coordinatorId: 'coord-2',
      startedAt: 50,
      now: () => 50,
    });

    for (let t = 60; t <= 3000; t += 10) {
      try {
        second.acquire({ nodeId: 'newcomer', demand: 1000 }, t);
        return t;
      } catch (error) {
        expect(error).toBeInstanceOf(FleetQuotaError);
      }
    }
    throw new Error('the newcomer was never granted a lease');
  }

  it('double grants the ceiling when it assumes it started fresh', () => {
    // The survivor is usable until 900 and a fresh ledger hands the whole
    // ceiling away at 60, so both spend 100 permits per window at once.
    expect(grantAt('fresh')).toBe(60);
  });

  it('waits out the longest surviving lease when told it is recovering', () => {
    const grantedAt = grantAt('recovering');
    expect(grantedAt).toBe(1150);
    expect(grantedAt).toBeGreaterThan(900);
  });
});

describe('renewal accounting', () => {
  it('does not mint a bucket on every renewal, which a reset would', () => {
    const coordinator = new QuotaCoordinator({
      limit: 100,
      windowMs: 1000,
      leaseTtlMs: 400,
      enforcement: 'billing',
      maxClockSkewMs: 0,
      startupMode: 'fresh',
      coordinatorId: 'coord',
      startedAt: 0,
      now: () => 0,
    });
    const limiter = new FleetLimiter({
      nodeId: 'a',
      windowMs: 1000,
      partition: { onUnreachable: 'shed' },
      now: () => 0,
    });
    limiter.installLease(coordinator.acquire({ nodeId: 'a', demand: 1000 }, 0), 0);

    let served = 0;
    let naiveServed = 0;
    let naiveTokens = 100;

    for (let t = 0; t < 5000; t++) {
      if (limiter.shouldRenew(t)) {
        limiter.installLease(coordinator.renew(limiter.renewalRequest(t), t), t);
        // What a reset on renewal would do to the same bucket.
        naiveTokens = 100;
      }
      naiveTokens = Math.min(100, naiveTokens + 0.1);
      if (limiter.tryAcquire(1, t).allowed) served += 1;
      if (naiveTokens >= 1) {
        naiveTokens -= 1;
        naiveServed += 1;
      }
    }

    // Five windows at a hundred per window.
    expect(served).toBeLessThanOrEqual(500);
    expect(naiveServed).toBeGreaterThan(1500);
  });
});
