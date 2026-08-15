import { describe, expect, it } from 'vitest';
import {
  FleetLimiter,
  FleetQuotaError,
  validateLease,
  type Lease,
  type NodeLimiterConfig,
  type PartitionPolicy,
} from '../src/index.js';

const T0 = 1_000_000;

function makeLease(overrides: Partial<Lease> = {}): Lease {
  return {
    leaseId: 'coord-a:1',
    nodeId: 'a',
    coordinatorId: 'coord-a',
    epoch: 1,
    share: 100,
    windowMs: 1000,
    issuedAt: T0,
    // Long by default so that a test which cares about expiry has to say
    // so, and a test which does not is never surprised by one.
    expiresAt: T0 + 1_000_000,
    usableUntil: T0 + 1_000_000,
    reclaimableAt: T0 + 1_000_000,
    renewAfter: T0 + 500,
    enforcement: 'billing',
    maxClockSkewMs: 0,
    ...overrides,
  };
}

function makeLimiter(
  partition: PartitionPolicy = { onUnreachable: 'shed' },
  overrides: Partial<NodeLimiterConfig> = {},
): FleetLimiter {
  return new FleetLimiter({
    nodeId: 'a',
    windowMs: 1000,
    partition,
    now: () => T0,
    ...overrides,
  });
}

function caught(fn: () => unknown): FleetQuotaError {
  try {
    fn();
  } catch (error) {
    if (error instanceof FleetQuotaError) return error;
    throw error;
  }
  throw new Error('expected a FleetQuotaError and none was thrown');
}

describe('FleetLimiter configuration', () => {
  it('refuses to pick a partition policy and names both options', () => {
    const error = caught(
      () => new FleetLimiter({ nodeId: 'a', windowMs: 1000, partition: undefined as never }),
    );
    expect(error.code).toBe('badConfig');
    expect(error.message).toContain('shed');
    expect(error.message).toContain('coast');
    expect(error.message).toContain('no answer that is right for both');
  });

  it('refuses an unknown partition policy', () => {
    const error = caught(() => makeLimiter({ onUnreachable: 'freeze' } as never));
    expect(error.code).toBe('badConfig');
  });

  it('refuses coasting without an explicit rate', () => {
    const error = caught(() => makeLimiter({ onUnreachable: 'coast', forMs: 100 } as never));
    expect(error.message).toContain('partition.rate');
  });

  it('refuses a coast rate above one', () => {
    const error = caught(() => makeLimiter({ onUnreachable: 'coast', rate: 1.5, forMs: 100 }));
    expect(error.message).toContain('faster than the node was ever allowed to run');
  });

  it('refuses a coast rate of zero and points at shed', () => {
    const error = caught(() => makeLimiter({ onUnreachable: 'coast', rate: 0, forMs: 100 }));
    expect(error.message).toContain('"shed" policy written the long way');
  });

  it('refuses unbounded coasting', () => {
    const error = caught(() => makeLimiter({ onUnreachable: 'coast', rate: 0.5, forMs: 0 }));
    expect(error.message).toContain('Unbounded coasting is not a policy');
  });

  it('refuses an empty node id', () => {
    expect(caught(() => makeLimiter({ onUnreachable: 'shed' }, { nodeId: '' })).code).toBe(
      'badConfig',
    );
  });

  it('refuses a non positive window', () => {
    expect(caught(() => makeLimiter({ onUnreachable: 'shed' }, { windowMs: 0 })).code).toBe(
      'badConfig',
    );
  });
});

describe('FleetLimiter lease installation', () => {
  it('refuses another node lease', () => {
    const limiter = makeLimiter();
    const error = caught(() => limiter.installLease(makeLease({ nodeId: 'b' }), T0));
    expect(error.code).toBe('leaseMismatch');
    expect(error.message).toContain('both nodes spend it');
  });

  it('refuses a lease measured against a different window', () => {
    const limiter = makeLimiter();
    const error = caught(() => limiter.installLease(makeLease({ windowMs: 60_000 }), T0));
    expect(error.code).toBe('leaseMismatch');
    expect(error.message).toContain('silently');
  });

  it('refuses a renewal response that arrived out of order', () => {
    const limiter = makeLimiter();
    limiter.installLease(makeLease({ epoch: 5, share: 100 }), T0);
    const error = caught(() =>
      limiter.installLease(makeLease({ epoch: 4, share: 900, leaseId: 'coord-a:4' }), T0 + 1),
    );
    expect(error.code).toBe('leaseSuperseded');
    expect(error.message).toContain('out of order');
    expect(limiter.currentShare(T0 + 1)).toBe(100);
  });

  it('accepts a low epoch from a coordinator that restarted under a new id', () => {
    const limiter = makeLimiter();
    limiter.installLease(makeLease({ epoch: 5 }), T0);
    expect(() =>
      limiter.installLease(
        makeLease({ epoch: 1, coordinatorId: 'coord-b', leaseId: 'coord-b:1' }),
        T0 + 1,
      ),
    ).not.toThrow();
  });

  it('carries spent tokens across a renewal instead of minting a fresh bucket', () => {
    // Refilling on every renewal is the cheapest way to break the ceiling:
    // renew four times per window and the node spends four windows worth.
    const limiter = makeLimiter();
    limiter.installLease(makeLease({ share: 100 }), T0);
    expect(limiter.available(T0 + 1000)).toBe(100);

    for (let index = 0; index < 100; index++) {
      expect(limiter.tryAcquire(1, T0 + 1000).allowed).toBe(true);
    }
    expect(limiter.available(T0 + 1000)).toBe(0);

    limiter.installLease(
      makeLease({ epoch: 2, leaseId: 'coord-a:2', usableUntil: T0 + 3000, expiresAt: T0 + 3000, reclaimableAt: T0 + 3000 }),
      T0 + 1000,
    );
    expect(limiter.available(T0 + 1000)).toBe(0);
    expect(limiter.tryAcquire(1, T0 + 1000).allowed).toBe(false);
  });

  it('clamps a carried bucket down when the share shrinks', () => {
    const limiter = makeLimiter();
    limiter.installLease(makeLease({ share: 100 }), T0);
    expect(limiter.available(T0 + 1000)).toBe(100);
    limiter.installLease(
      makeLease({
        epoch: 2,
        leaseId: 'coord-a:2',
        share: 20,
        usableUntil: T0 + 3000,
        expiresAt: T0 + 3000,
        reclaimableAt: T0 + 3000,
      }),
      T0 + 1000,
    );
    expect(limiter.available(T0 + 1000)).toBe(20);
  });
});

describe('validateLease', () => {
  it('rejects a non object', () => {
    expect(caught(() => validateLease(null, 'test')).code).toBe('badRequest');
    expect(caught(() => validateLease('coord-a:1', 'test')).code).toBe('badRequest');
  });

  it('rejects an empty lease id', () => {
    const error = caught(() => validateLease({ ...makeLease(), leaseId: '' }, 'test'));
    expect(error.message).toContain('fencing');
  });

  it('rejects a NaN deadline', () => {
    const error = caught(() => validateLease({ ...makeLease(), usableUntil: Number.NaN }, 'test'));
    expect(error.message).toContain('usableUntil');
  });

  it('rejects an unknown enforcement mode', () => {
    const error = caught(() => validateLease({ ...makeLease(), enforcement: 'strict' }, 'test'));
    expect(error.message).toContain('opposite directions');
  });

  it('rejects a negative share', () => {
    expect(caught(() => validateLease({ ...makeLease(), share: -1 }, 'test')).code).toBe(
      'badRequest',
    );
  });

  it('rejects a zero window', () => {
    expect(caught(() => validateLease({ ...makeLease(), windowMs: 0 }, 'test')).code).toBe(
      'badRequest',
    );
  });

  it('rejects a lease reclaimable before it stops being usable', () => {
    const error = caught(() =>
      validateLease({ ...makeLease(), usableUntil: T0 + 2000, reclaimableAt: T0 + 1000 }, 'test'),
    );
    expect(error.code).toBe('leaseMismatch');
    expect(error.message).toContain('over its ceiling');
  });

  it('accepts a well formed lease', () => {
    expect(validateLease(makeLease(), 'test').share).toBe(100);
  });
});

describe('FleetLimiter spending', () => {
  it('denies everything before a lease is installed', () => {
    const decision = makeLimiter().tryAcquire(1, T0);
    expect(decision).toEqual({ allowed: false, reason: 'noLease', retryAfterMs: null });
  });

  it('starts the bucket empty rather than handing the fleet a free window', () => {
    // Every node starting full would let the fleet emit one extra window
    // worth of permits at the same instant, which is exactly the overshoot
    // this module exists to prevent.
    const limiter = makeLimiter();
    limiter.installLease(makeLease({ share: 100 }), T0);
    const denied = limiter.tryAcquire(1, T0);
    expect(denied.allowed).toBe(false);
    if (!denied.allowed) expect(denied.retryAfterMs).toBeCloseTo(10, 9);
    expect(limiter.tryAcquire(1, T0 + 10).allowed).toBe(true);
  });

  it('refills at the granted rate and caps at one window of burst', () => {
    const limiter = makeLimiter();
    limiter.installLease(makeLease({ share: 100 }), T0);
    expect(limiter.available(T0 + 500)).toBeCloseTo(50, 9);
    expect(limiter.available(T0 + 1000)).toBeCloseTo(100, 9);
    expect(limiter.available(T0 + 900_000)).toBeCloseTo(100, 9);
  });

  it('does not let a node exceed its share over a long run', () => {
    const limiter = makeLimiter();
    limiter.installLease(
      makeLease({ share: 100, usableUntil: T0 + 100_000, expiresAt: T0 + 100_000, reclaimableAt: T0 + 100_000 }),
      T0,
    );
    let served = 0;
    for (let t = T0; t < T0 + 10_000; t += 1) {
      if (limiter.tryAcquire(1, t).allowed) served += 1;
    }
    // Ten windows at 100 per window, with a bucket that started empty.
    expect(served).toBeLessThanOrEqual(1000);
    expect(served).toBeGreaterThan(950);
  });

  it('reports a usable retry delay when rate limited', () => {
    const limiter = makeLimiter();
    limiter.installLease(makeLease({ share: 100 }), T0);
    const denied = limiter.tryAcquire(5, T0);
    expect(denied.allowed).toBe(false);
    if (!denied.allowed) {
      expect(denied.reason).toBe('rateLimited');
      expect(denied.retryAfterMs).toBeCloseTo(50, 9);
      expect(limiter.tryAcquire(5, T0 + 50).allowed).toBe(true);
    }
  });

  it('refuses to promise a retry for a cost the share can never cover', () => {
    const limiter = makeLimiter();
    limiter.installLease(makeLease({ share: 10 }), T0);
    const denied = limiter.tryAcquire(50, T0 + 5000);
    expect(denied).toEqual({ allowed: false, reason: 'costExceedsShare', retryAfterMs: null });
  });

  it('refuses a cost of zero', () => {
    const limiter = makeLimiter();
    limiter.installLease(makeLease(), T0);
    expect(caught(() => limiter.tryAcquire(0, T0)).message).toContain('cost');
  });

  it('reports the remaining bucket on success', () => {
    const limiter = makeLimiter();
    limiter.installLease(makeLease({ share: 100 }), T0);
    const decision = limiter.tryAcquire(30, T0 + 1000);
    expect(decision).toEqual({ allowed: true, remaining: 70, source: 'lease' });
  });
});

describe('FleetLimiter partition behaviour', () => {
  it('sheds the moment the lease stops being usable', () => {
    const limiter = makeLimiter({ onUnreachable: 'shed' });
    limiter.installLease(makeLease({ share: 100, usableUntil: T0 + 1000 }), T0);
    expect(limiter.tryAcquire(1, T0 + 999).allowed).toBe(true);
    expect(limiter.state(T0 + 1000)).toBe('shed');
    expect(limiter.tryAcquire(1, T0 + 1000)).toEqual({
      allowed: false,
      reason: 'noLease',
      retryAfterMs: null,
    });
  });

  it('coasts at the configured fraction of the last share', () => {
    const limiter = makeLimiter({ onUnreachable: 'coast', rate: 0.5, forMs: 500 });
    limiter.installLease(makeLease({ share: 100, usableUntil: T0 + 1000 }), T0);
    expect(limiter.state(T0 + 1200)).toBe('coasting');
    expect(limiter.currentShare(T0 + 1200)).toBe(50);
    // The bucket is clamped to the coast capacity on the way in, so the
    // first coasting request is already throttled.
    expect(limiter.available(T0 + 1000)).toBe(50);
  });

  it('serves at the coast rate rather than the leased rate', () => {
    const limiter = makeLimiter({ onUnreachable: 'coast', rate: 0.25, forMs: 4000 });
    limiter.installLease(makeLease({ share: 100, usableUntil: T0 + 1000 }), T0);
    // Drain the leased bucket so only coast refill is measured.
    for (let index = 0; index < 100; index++) limiter.tryAcquire(1, T0 + 1000);
    expect(limiter.available(T0 + 2000)).toBeCloseTo(25, 9);
  });

  it('stops coasting when the configured window runs out', () => {
    const limiter = makeLimiter({ onUnreachable: 'coast', rate: 0.5, forMs: 500 });
    limiter.installLease(makeLease({ share: 100, usableUntil: T0 + 1000 }), T0);
    expect(limiter.tryAcquire(1, T0 + 1499).allowed).toBe(true);
    expect(limiter.state(T0 + 1500)).toBe('shed');
    expect(limiter.tryAcquire(1, T0 + 1500)).toEqual({
      allowed: false,
      reason: 'coastExhausted',
      retryAfterMs: null,
    });
  });

  it('measures the coast window from the lease, not from when the outage was noticed', () => {
    const limiter = makeLimiter({ onUnreachable: 'coast', rate: 0.5, forMs: 500 });
    limiter.installLease(makeLease({ share: 100, usableUntil: T0 + 1000 }), T0);
    // A node whose renewals fail silently only finds out an hour later.
    expect(limiter.state(T0 + 3_600_000)).toBe('shed');
  });

  it('labels a coasted permit so the caller can tell it apart', () => {
    const limiter = makeLimiter({ onUnreachable: 'coast', rate: 0.5, forMs: 5000 });
    limiter.installLease(makeLease({ share: 100, usableUntil: T0 + 1000 }), T0);
    const decision = limiter.tryAcquire(1, T0 + 2000);
    expect(decision.allowed && decision.source).toBe('coast');
  });

  it('reports zero overshoot for a shedding node', () => {
    const limiter = makeLimiter({ onUnreachable: 'shed' });
    limiter.installLease(makeLease({ share: 100 }), T0);
    expect(limiter.worstCaseOvershoot()).toEqual({ sharePerWindow: 0, forMs: 0 });
  });

  it('reports zero overshoot when the coast window fits inside the skew margin', () => {
    const limiter = makeLimiter({ onUnreachable: 'coast', rate: 0.5, forMs: 80 });
    limiter.installLease(
      makeLease({
        share: 100,
        enforcement: 'safety',
        maxClockSkewMs: 50,
        usableUntil: T0 + 950,
        reclaimableAt: T0 + 1050,
      }),
      T0,
    );
    expect(limiter.worstCaseOvershoot()).toEqual({ sharePerWindow: 0, forMs: 0 });
  });

  it('reports the exact overshoot a long coast window buys', () => {
    const limiter = makeLimiter({ onUnreachable: 'coast', rate: 0.5, forMs: 1000 });
    limiter.installLease(
      makeLease({
        share: 200,
        enforcement: 'safety',
        maxClockSkewMs: 50,
        usableUntil: T0 + 950,
        reclaimableAt: T0 + 1050,
      }),
      T0,
    );
    expect(limiter.worstCaseOvershoot()).toEqual({ sharePerWindow: 100, forMs: 900 });
  });
});

describe('FleetLimiter demand reporting', () => {
  it('counts rejected attempts, which is what stops the starvation latch', () => {
    // A node throttled to a tenth of its arrivals must keep reporting the
    // arrivals. Reporting what it served would make the allocator read a
    // starved node as a satisfied one and starve it further.
    const limiter = makeLimiter();
    limiter.installLease(
      makeLease({ share: 10, usableUntil: T0 + 100_000, expiresAt: T0 + 100_000, reclaimableAt: T0 + 100_000 }),
      T0,
    );
    let served = 0;
    let attempted = 0;
    for (let t = T0; t < T0 + 5000; t += 10) {
      attempted += 1;
      if (limiter.tryAcquire(1, t).allowed) served += 1;
    }
    const servedPerWindow = served / 5;
    const attemptedPerWindow = attempted / 5;

    expect(servedPerWindow).toBeLessThan(12);
    expect(attemptedPerWindow).toBe(100);
    expect(limiter.demand(T0 + 5000)).toBeGreaterThan(80);
    expect(limiter.demand(T0 + 5000)).toBeGreaterThan(servedPerWindow * 5);
  });

  it('decays back toward zero once the traffic stops', () => {
    const limiter = makeLimiter();
    limiter.installLease(makeLease({ share: 10 }), T0);
    for (let t = T0; t < T0 + 5000; t += 10) limiter.tryAcquire(1, t);
    const peak = limiter.demand(T0 + 5000);
    expect(limiter.demand(T0 + 15_000)).toBeLessThan(peak * 0.01);
  });

  it('can be seeded so a cold node is not held at its floor forever', () => {
    const limiter = makeLimiter({ onUnreachable: 'shed' }, { initialDemand: 200 });
    expect(limiter.demand(T0)).toBeCloseTo(200, 6);
  });

  it('reports zero for a node that has never been asked for anything', () => {
    expect(makeLimiter().demand(T0)).toBe(0);
  });

  it('refuses a negative seed', () => {
    expect(
      caught(() => makeLimiter({ onUnreachable: 'shed' }, { initialDemand: -1 })).code,
    ).toBe('badConfig');
  });
});

describe('FleetLimiter lifecycle', () => {
  it('renews at the midpoint rather than at the deadline', () => {
    const limiter = makeLimiter();
    limiter.installLease(makeLease({ renewAfter: T0 + 500 }), T0);
    expect(limiter.shouldRenew(T0 + 499)).toBe(false);
    expect(limiter.shouldRenew(T0 + 500)).toBe(true);
  });

  it('never asks to renew when it holds nothing', () => {
    expect(makeLimiter().shouldRenew(T0)).toBe(false);
  });

  it('refuses to build a renewal request with no lease', () => {
    const error = caught(() => makeLimiter().renewalRequest(T0));
    expect(error.code).toBe('badRequest');
    expect(error.message).toContain('acquire');
  });

  it('builds a renewal request carrying the measured demand', () => {
    const limiter = makeLimiter({ onUnreachable: 'shed' }, { initialDemand: 42 });
    limiter.installLease(makeLease(), T0);
    const request = limiter.renewalRequest(T0);
    expect(request.leaseId).toBe('coord-a:1');
    expect(request.demand).toBeCloseTo(42, 6);
  });

  it('stops serving before it hands the lease back', () => {
    const limiter = makeLimiter();
    limiter.installLease(makeLease({ share: 100 }), T0);
    expect(limiter.available(T0 + 1000)).toBe(100);
    expect(limiter.surrender(T0 + 1000)).toBe('coord-a:1');
    expect(limiter.state(T0 + 1000)).toBe('unleased');
    expect(limiter.tryAcquire(1, T0 + 1000).allowed).toBe(false);
    expect(limiter.surrender(T0 + 1000)).toBeNull();
  });

  it('does not carry a full bucket across a shed period', () => {
    const limiter = makeLimiter({ onUnreachable: 'shed' });
    limiter.installLease(makeLease({ share: 100, usableUntil: T0 + 1000 }), T0);
    expect(limiter.available(T0 + 1000)).toBe(0);
    limiter.installLease(
      makeLease({
        epoch: 2,
        leaseId: 'coord-a:2',
        share: 100,
        issuedAt: T0 + 5000,
        expiresAt: T0 + 6000,
        usableUntil: T0 + 6000,
        reclaimableAt: T0 + 6000,
        renewAfter: T0 + 5500,
      }),
      T0 + 5000,
    );
    expect(limiter.available(T0 + 5000)).toBe(0);
  });

  it('walks through leased, coasting, and shed', () => {
    const limiter = makeLimiter({ onUnreachable: 'coast', rate: 0.5, forMs: 500 });
    expect(limiter.state(T0)).toBe('unleased');
    limiter.installLease(makeLease({ usableUntil: T0 + 1000 }), T0);
    expect(limiter.state(T0 + 999)).toBe('leased');
    expect(limiter.state(T0 + 1000)).toBe('coasting');
    expect(limiter.state(T0 + 1499)).toBe('coasting');
    expect(limiter.state(T0 + 1500)).toBe('shed');
  });
});
