import { describe, expect, it } from 'vitest';
import {
  FleetQuotaError,
  QuotaCoordinator,
  type CoordinatorConfig,
} from '../src/index.js';

const T0 = 1_000_000;

function safetyConfig(overrides: Partial<CoordinatorConfig> = {}): CoordinatorConfig {
  return {
    limit: 1000,
    windowMs: 1000,
    leaseTtlMs: 1000,
    enforcement: 'safety',
    maxClockSkewMs: 50,
    startupMode: 'fresh',
    coordinatorId: 'coord-a',
    startedAt: T0,
    now: () => T0,
    ...overrides,
  };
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

describe('QuotaCoordinator configuration', () => {
  it('refuses to guess an enforcement mode and explains both', () => {
    const error = caught(
      () => new QuotaCoordinator({ ...safetyConfig(), enforcement: undefined as never }),
    );
    expect(error.code).toBe('badConfig');
    expect(error.message).toContain('safety');
    expect(error.message).toContain('billing');
    expect(error.message).toContain('no default');
  });

  it('refuses to guess a clock skew bound', () => {
    const error = caught(
      () => new QuotaCoordinator({ ...safetyConfig(), maxClockSkewMs: undefined as never }),
    );
    expect(error.code).toBe('badConfig');
    expect(error.message).toContain('maxClockSkewMs is required');
    expect(error.message).toContain('exceeds its own ceiling');
  });

  it('refuses to guess whether a previous incarnation left leases outstanding', () => {
    const error = caught(
      () => new QuotaCoordinator({ ...safetyConfig(), startupMode: undefined as never }),
    );
    expect(error.code).toBe('badConfig');
    expect(error.message).toContain('recovering');
  });

  it('refuses a lease lifetime that the skew margin would consume', () => {
    const error = caught(
      () => new QuotaCoordinator(safetyConfig({ leaseTtlMs: 80, maxClockSkewMs: 50 })),
    );
    expect(error.code).toBe('badConfig');
    expect(error.message).toContain('leaseTtlMs');
  });

  it('accepts a short lease under billing, where there is no margin to spend', () => {
    expect(
      () => new QuotaCoordinator(safetyConfig({ enforcement: 'billing', leaseTtlMs: 80 })),
    ).not.toThrow();
  });

  it('refuses a non positive ceiling', () => {
    expect(caught(() => new QuotaCoordinator(safetyConfig({ limit: 0 }))).code).toBe('badConfig');
  });

  it('refuses a NaN ceiling rather than comparing against it', () => {
    const error = caught(() => new QuotaCoordinator(safetyConfig({ limit: Number.NaN })));
    expect(error.message).toContain('finite');
  });

  it('refuses a floor no single node could be given', () => {
    const error = caught(() => new QuotaCoordinator(safetyConfig({ limit: 10, floorShare: 20 })));
    expect(error.code).toBe('badConfig');
    expect(error.message).toContain('floorShare');
  });

  it('refuses a missing configuration object outright', () => {
    expect(caught(() => new QuotaCoordinator(undefined as never)).code).toBe('badConfig');
  });
});

describe('QuotaCoordinator granting', () => {
  it('grants a lease shaped by demand rather than by headcount', () => {
    const coordinator = new QuotaCoordinator(safetyConfig());
    const lease = coordinator.acquire({ nodeId: 'a', demand: 300 }, T0);
    expect(lease.share).toBe(300);
    expect(lease.nodeId).toBe('a');
    expect(lease.windowMs).toBe(1000);
  });

  it('caps a single greedy node at the ceiling', () => {
    const coordinator = new QuotaCoordinator(safetyConfig());
    expect(coordinator.acquire({ nodeId: 'a', demand: 1e9 }, T0).share).toBe(1000);
  });

  it('puts the skew margin on both sides of the deadline under safety', () => {
    const coordinator = new QuotaCoordinator(safetyConfig());
    const lease = coordinator.acquire({ nodeId: 'a', demand: 100 }, T0);
    expect(lease.expiresAt).toBe(T0 + 1000);
    expect(lease.usableUntil).toBe(T0 + 950);
    expect(lease.reclaimableAt).toBe(T0 + 1050);
    expect(lease.renewAfter).toBeLessThan(lease.usableUntil);
  });

  it('collapses the margin to a single instant under billing', () => {
    const coordinator = new QuotaCoordinator(safetyConfig({ enforcement: 'billing' }));
    const lease = coordinator.acquire({ nodeId: 'a', demand: 100 }, T0);
    expect(lease.usableUntil).toBe(lease.expiresAt);
    expect(lease.reclaimableAt).toBe(lease.expiresAt);
  });

  it('refuses a second lease for a node id that already holds one', () => {
    const coordinator = new QuotaCoordinator(safetyConfig());
    coordinator.acquire({ nodeId: 'a', demand: 100 }, T0);
    const error = caught(() => coordinator.acquire({ nodeId: 'a', demand: 100 }, T0 + 1));
    expect(error.code).toBe('nodeAlreadyLeased');
    expect(error.retryAfterMs).toBe(1049);
    expect(error.message).toContain('duplicate process');
  });

  it('lets a released node id acquire again immediately', () => {
    const coordinator = new QuotaCoordinator(safetyConfig());
    const first = coordinator.acquire({ nodeId: 'a', demand: 100 }, T0);
    expect(coordinator.release(first.leaseId, T0 + 5)).toBe(true);
    expect(coordinator.release(first.leaseId, T0 + 6)).toBe(false);
    expect(() => coordinator.acquire({ nodeId: 'a', demand: 100 }, T0 + 7)).not.toThrow();
  });

  it('keeps the committed total under the ceiling as nodes arrive', () => {
    const coordinator = new QuotaCoordinator(safetyConfig());
    for (let index = 0; index < 8; index++) {
      try {
        coordinator.acquire({ nodeId: `n${index}`, demand: 400 }, T0 + index);
      } catch (error) {
        expect((error as FleetQuotaError).code).toBe('capacityUnavailable');
      }
      expect(coordinator.committedShare(T0 + index)).toBeLessThanOrEqual(1000 + 1e-9);
    }
  });

  it('refuses to grant a new node capacity that a live holder is still spending', () => {
    // This is the failure a naive implementation ships: the fair target for
    // the newcomer is 500, but the incumbent is still spending 1000 and
    // cannot be shrunk until it renews.
    const coordinator = new QuotaCoordinator(safetyConfig());
    coordinator.acquire({ nodeId: 'incumbent', demand: 5000 }, T0);
    expect(coordinator.committedShare(T0)).toBe(1000);

    const target = coordinator.targetShares(T0).get('incumbent') ?? 0;
    expect(target).toBe(1000);

    const error = caught(() => coordinator.acquire({ nodeId: 'newcomer', demand: 500 }, T0 + 10));
    expect(error.code).toBe('capacityUnavailable');
    expect(error.retryAfterMs).toBe(1040);
    expect(error.message).toContain('over the ceiling');
    expect(coordinator.committedShare(T0 + 10)).toBe(1000);
  });

  it('frees the capacity once the incumbent renews at a smaller share', () => {
    const coordinator = new QuotaCoordinator(safetyConfig());
    const first = coordinator.acquire({ nodeId: 'incumbent', demand: 5000 }, T0);
    expect(coordinator.committedShare(T0 + 1)).toBe(1000);

    // Renewal is the only moment a live holder can be shrunk, so it is the
    // only moment capacity comes back without waiting out a reclaim.
    const renewed = coordinator.renew({ leaseId: first.leaseId, demand: 400 }, T0 + 400);
    expect(renewed.share).toBe(400);
    expect(coordinator.committedShare(T0 + 400)).toBe(400);

    const hungry = coordinator.acquire({ nodeId: 'hungry', demand: 5000 }, T0 + 401);
    expect(hungry.share).toBe(600);
    expect(coordinator.committedShare(T0 + 401)).toBe(1000);
  });

  it('honours the floor for a node that has not seen traffic yet', () => {
    const coordinator = new QuotaCoordinator(safetyConfig({ floorShare: 10 }));
    coordinator.acquire({ nodeId: 'busy', demand: 5000 }, T0);
    coordinator.renew(
      { leaseId: coordinator.snapshot(T0).leases[0]?.leaseId ?? '', demand: 5000 },
      T0 + 10,
    );
    // The busy node was resized to leave room for nobody yet, so the cold
    // node has to wait for the turnover. After it, the floor is real.
    const cold = caught(() => coordinator.acquire({ nodeId: 'cold', demand: 0 }, T0 + 11));
    expect(cold.code).toBe('capacityUnavailable');

    const later = T0 + 11 + (cold.retryAfterMs ?? 0);
    const lease = coordinator.acquire({ nodeId: 'cold', demand: 0 }, later);
    expect(lease.share).toBe(10);
  });

  it('refuses a fleet too large for its own floors', () => {
    const coordinator = new QuotaCoordinator(safetyConfig({ limit: 30, floorShare: 10 }));
    coordinator.acquire({ nodeId: 'a', demand: 1 }, T0);
    coordinator.acquire({ nodeId: 'b', demand: 1 }, T0);
    coordinator.acquire({ nodeId: 'c', demand: 1 }, T0);
    const error = caught(() => coordinator.acquire({ nodeId: 'd', demand: 1 }, T0));
    expect(error.code).toBe('fleetTooLarge');
    expect(error.message).toContain('shards');
  });

  it('refuses an empty node id', () => {
    const coordinator = new QuotaCoordinator(safetyConfig());
    const error = caught(() => coordinator.acquire({ nodeId: '', demand: 1 }, T0));
    expect(error.code).toBe('badRequest');
    expect(error.message).toContain('unique across the fleet');
  });

  it('refuses a NaN demand', () => {
    const coordinator = new QuotaCoordinator(safetyConfig());
    expect(caught(() => coordinator.acquire({ nodeId: 'a', demand: Number.NaN }, T0)).code).toBe(
      'badConfig',
    );
  });
});

describe('QuotaCoordinator reclaim', () => {
  it('does not reuse an expired lease until the skew margin has passed', () => {
    const coordinator = new QuotaCoordinator(safetyConfig());
    coordinator.acquire({ nodeId: 'crashed', demand: 1000 }, T0);

    // Nominally dead, but a partitioned holder with a slow clock could
    // still be spending it.
    expect(coordinator.committedShare(T0 + 1000)).toBe(1000);
    expect(coordinator.committedShare(T0 + 1049)).toBe(1000);
    expect(coordinator.committedShare(T0 + 1050)).toBe(0);
  });

  it('reuses an expired lease at the deadline under billing', () => {
    const coordinator = new QuotaCoordinator(safetyConfig({ enforcement: 'billing' }));
    coordinator.acquire({ nodeId: 'crashed', demand: 1000 }, T0);
    expect(coordinator.committedShare(T0 + 999)).toBe(1000);
    expect(coordinator.committedShare(T0 + 1000)).toBe(0);
  });

  it('hands a crashed node share to the survivor only after reclaim', () => {
    const coordinator = new QuotaCoordinator(safetyConfig());
    coordinator.acquire({ nodeId: 'crashed', demand: 500 }, T0);
    const survivor = coordinator.acquire({ nodeId: 'survivor', demand: 500 }, T0);
    expect(survivor.share).toBe(500);

    const beforeReclaim = coordinator.renew({ leaseId: survivor.leaseId, demand: 5000 }, T0 + 400);
    expect(beforeReclaim.share).toBe(500);

    const afterReclaim = coordinator.renew(
      { leaseId: beforeReclaim.leaseId, demand: 5000 },
      T0 + 1050,
    );
    expect(afterReclaim.share).toBe(1000);
  });

  it('reports the earliest reclaim as the retry hint', () => {
    const coordinator = new QuotaCoordinator(safetyConfig());
    coordinator.acquire({ nodeId: 'early', demand: 500 }, T0);
    coordinator.acquire({ nodeId: 'late', demand: 500 }, T0 + 200);
    const error = caught(() => coordinator.acquire({ nodeId: 'new', demand: 500 }, T0 + 300));
    expect(error.retryAfterMs).toBe(750);
  });
});

describe('QuotaCoordinator fencing', () => {
  it('mints a new lease id on every renewal and rejects the old one', () => {
    const coordinator = new QuotaCoordinator(safetyConfig());
    const first = coordinator.acquire({ nodeId: 'a', demand: 100 }, T0);
    const second = coordinator.renew({ leaseId: first.leaseId, demand: 100 }, T0 + 100);
    expect(second.leaseId).not.toBe(first.leaseId);
    expect(second.epoch).toBeGreaterThan(first.epoch);

    const error = caught(() => coordinator.renew({ leaseId: first.leaseId, demand: 100 }, T0 + 110));
    expect(error.code).toBe('leaseSuperseded');
    expect(error.message).toContain('Stop serving on this lease now');
  });

  it('rejects a lease minted by a different coordinator incarnation by name', () => {
    const coordinator = new QuotaCoordinator(safetyConfig({ coordinatorId: 'coord-b' }));
    const error = caught(() => coordinator.renew({ leaseId: 'coord-a:7', demand: 1 }, T0));
    expect(error.code).toBe('leaseSuperseded');
    expect(error.message).toContain('different coordinator incarnation');
  });

  it('rejects a reclaimed lease that its holder tries to renew late', () => {
    const coordinator = new QuotaCoordinator(safetyConfig());
    const lease = coordinator.acquire({ nodeId: 'a', demand: 100 }, T0);
    const error = caught(() => coordinator.renew({ leaseId: lease.leaseId, demand: 100 }, T0 + 2000));
    expect(error.code).toBe('leaseSuperseded');
    expect(error.message).toContain('reclaimed');
  });

  it('still accepts a renewal between the deadline and the reclaim instant', () => {
    // Those permits were never handed to anyone else, so churning the node
    // through a re acquire would cost utilisation for no safety gain.
    const coordinator = new QuotaCoordinator(safetyConfig());
    const lease = coordinator.acquire({ nodeId: 'a', demand: 100 }, T0);
    expect(() => coordinator.renew({ leaseId: lease.leaseId, demand: 100 }, T0 + 1020)).not.toThrow();
  });

  it('refuses a renewal with no lease id', () => {
    const coordinator = new QuotaCoordinator(safetyConfig());
    expect(caught(() => coordinator.renew({ leaseId: '', demand: 1 }, T0)).code).toBe('badRequest');
  });
});

describe('QuotaCoordinator restart', () => {
  it('declines to grant while a recovering incarnation waits out old leases', () => {
    const coordinator = new QuotaCoordinator(
      safetyConfig({ startupMode: 'recovering', coordinatorId: 'coord-b' }),
    );
    const error = caught(() => coordinator.acquire({ nodeId: 'a', demand: 100 }, T0 + 10));
    expect(error.code).toBe('recovering');
    expect(error.retryAfterMs).toBe(1040);
    expect(error.message).toContain('empty ledger');
    expect(coordinator.snapshot(T0 + 10).grantingBlockedUntil).toBe(T0 + 1050);
  });

  it('grants once the recovery window has passed', () => {
    const coordinator = new QuotaCoordinator(
      safetyConfig({ startupMode: 'recovering', coordinatorId: 'coord-b' }),
    );
    const lease = coordinator.acquire({ nodeId: 'a', demand: 100 }, T0 + 1050);
    expect(lease.share).toBe(100);
    expect(coordinator.snapshot(T0 + 1050).grantingBlockedUntil).toBeNull();
  });

  it('grants immediately when started fresh', () => {
    const coordinator = new QuotaCoordinator(safetyConfig());
    expect(coordinator.acquire({ nodeId: 'a', demand: 100 }, T0).share).toBe(100);
    expect(coordinator.snapshot(T0).grantingBlockedUntil).toBeNull();
  });
});

describe('QuotaCoordinator snapshot', () => {
  it('reports committed, grantable, and demand separately', () => {
    const coordinator = new QuotaCoordinator(safetyConfig());
    coordinator.acquire({ nodeId: 'a', demand: 300 }, T0);
    coordinator.acquire({ nodeId: 'b', demand: 5000 }, T0);
    const snapshot = coordinator.snapshot(T0);
    expect(snapshot.limit).toBe(1000);
    expect(snapshot.committed).toBe(1000);
    expect(snapshot.grantable).toBe(0);
    expect(snapshot.demand).toBe(5300);
    expect(snapshot.leases).toHaveLength(2);
  });

  it('drops reclaimed leases from the snapshot', () => {
    const coordinator = new QuotaCoordinator(safetyConfig());
    coordinator.acquire({ nodeId: 'a', demand: 300 }, T0);
    expect(coordinator.snapshot(T0 + 2000).leases).toHaveLength(0);
    expect(coordinator.snapshot(T0 + 2000).grantable).toBe(1000);
  });
});
