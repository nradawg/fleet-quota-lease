/**
 * The holder side: spend a leased share locally, and decide what to do
 * when the lease runs out.
 *
 * Two things here are easy to get wrong and expensive to get wrong.
 *
 * DEMAND IS MEASURED FROM ATTEMPTS, NOT FROM SERVICE.
 *
 * The allocator upstream divides the ceiling by reported demand, so the
 * report is a control signal, not a metric. Reporting what the node
 * served closes the loop the wrong way round: a node that is being
 * throttled serves less, so it reports less, so it is allocated less, so
 * it serves less again. The starved node converges on its floor and the
 * allocator sees a fleet where nobody wants anything. Counting every
 * attempt, including the ones that were rejected, is what makes the
 * signal say "I need more" instead of "I am fine".
 *
 * The estimator is an exponentially weighted rate rather than a counter
 * over a window. Writing S for the accumulator, adding each attempt's
 * cost to S and decaying it by exp(-lambda * dt) with lambda = ln2 over
 * the half life, S settles at r / lambda for a steady arrival rate r, so
 * the rate estimate is S * lambda. A tumbling window counter would report
 * zero for a fraction of every window and hand the node's permits away
 * during that gap.
 *
 * A LEASE THAT CANNOT BE RENEWED HAS NO CORRECT DEFAULT.
 *
 * When the coordinator is unreachable the holder must choose between
 * serving on a lease it can no longer confirm and refusing traffic it has
 * the capacity for. Keeping the lease risks the fleet exceeding the
 * ceiling, because the coordinator may have reclaimed the share and given
 * it to a node that can reach it. Shedding guarantees the ceiling holds
 * and throws away requests during exactly the incident when throwing away
 * requests hurts most. Neither answer is right for both a billing quota
 * and a safety limit, so `partition` is required, `coast` requires an
 * explicit rate and an explicit duration, and `worstCaseOvershoot`
 * reports the exact number of permits per window your choice can put the
 * fleet over by.
 */

import { FleetQuotaError, requireFinite, requireNonNegative, requirePositive } from './errors.js';
import { validateLease, type Lease } from './lease.js';

export type PartitionPolicy =
  /**
   * Stop serving the moment the lease is no longer usable. The fleet can
   * never exceed the ceiling. A node cut off from the coordinator serves
   * nothing even if the fleet is idle.
   */
  | { readonly onUnreachable: 'shed' }
  /**
   * Keep serving at `rate` times the last granted share for `forMs` after
   * the lease stops being usable, then shed. Bounds the damage in both
   * directions rather than eliminating it in one.
   */
  | {
      readonly onUnreachable: 'coast';
      /** Fraction of the last granted share, in (0, 1]. */
      readonly rate: number;
      /** Measured from `usableUntil`, not from when the outage was noticed. */
      readonly forMs: number;
    };

export interface NodeLimiterConfig {
  readonly nodeId: string;
  /** Must match the window the coordinator is configured with. */
  readonly windowMs: number;
  /** Required. See `PartitionPolicy`. */
  readonly partition: PartitionPolicy;
  /** Half life of the demand estimator. Defaults to one window. */
  readonly demandHalfLifeMs?: number;
  /** Seeds the estimator so a cold node is not allocated its floor forever. */
  readonly initialDemand?: number;
  readonly now?: () => number;
}

export type DenyReason =
  /** The share is real but currently spent. Waiting works. */
  | 'rateLimited'
  /** No usable lease. Waiting does not work, renewing does. */
  | 'noLease'
  /** The coast window configured in the partition policy has run out. */
  | 'coastExhausted'
  /** This single request costs more than the entire granted share. */
  | 'costExceedsShare';

export type Decision =
  | {
      readonly allowed: true;
      /** Permits left in the local bucket after this one. */
      readonly remaining: number;
      /** `coast` means this was served without a confirmable lease. */
      readonly source: 'lease' | 'coast';
    }
  | {
      readonly allowed: false;
      readonly reason: DenyReason;
      /** Null when waiting cannot help and something else has to change. */
      readonly retryAfterMs: number | null;
    };

export type LimiterState = 'unleased' | 'leased' | 'coasting' | 'shed';

export interface OvershootBound {
  /** Permits per window this node can put the fleet over the ceiling by. */
  readonly sharePerWindow: number;
  /** How long it can do so for. */
  readonly forMs: number;
}

/**
 * Exponentially weighted arrival rate. Separate from the limiter because
 * it has one job and that job is easy to test in isolation.
 */
class DemandEstimator {
  private accumulator: number;
  private lastAt: number;
  private readonly lambda: number;

  constructor(halfLifeMs: number, startedAt: number, initialRatePerMs: number) {
    this.lambda = Math.LN2 / halfLifeMs;
    this.accumulator = initialRatePerMs / this.lambda;
    this.lastAt = startedAt;
  }

  record(cost: number, now: number): void {
    this.decayTo(now);
    this.accumulator += cost;
  }

  ratePerMs(now: number): number {
    this.decayTo(now);
    return this.accumulator * this.lambda;
  }

  private decayTo(now: number): void {
    if (now <= this.lastAt) return;
    this.accumulator *= Math.exp(-this.lambda * (now - this.lastAt));
    this.lastAt = now;
  }
}

export class FleetLimiter {
  private readonly nodeId: string;
  private readonly windowMs: number;
  private readonly partition: PartitionPolicy;
  private readonly clock: () => number;
  private readonly demandEstimator: DemandEstimator;

  private lease: Lease | null = null;
  private tokens = 0;
  private lastRefillAt: number;

  constructor(config: NodeLimiterConfig) {
    if (typeof config !== 'object' || config === null) {
      throw new FleetQuotaError(
        `FleetLimiter requires a configuration object and received ${config === null ? 'null' : typeof config}. ` +
          `Its partition policy has no safe default, so there is nothing to fall back to.`,
        'badConfig',
      );
    }
    if (typeof config.nodeId !== 'string' || config.nodeId.length === 0) {
      throw new FleetQuotaError(
        `FleetLimiter requires a non empty nodeId and received ` +
          `${config.nodeId === undefined ? 'undefined' : JSON.stringify(config.nodeId)}. ` +
          `The coordinator uses it to refuse a second lease for the same process, and every unnamed node shares ` +
          `the same empty name, so an unnamed node would collide with every other one. Use the pod name, or the ` +
          `host name plus the port.`,
        'badConfig',
      );
    }
    this.nodeId = config.nodeId;
    this.windowMs = requirePositive(config.windowMs, 'windowMs', 'the FleetLimiter constructor');
    this.partition = validatePartition(config.partition);
    this.clock = config.now ?? Date.now;

    const halfLife = requirePositive(
      config.demandHalfLifeMs ?? this.windowMs,
      'demandHalfLifeMs',
      'the FleetLimiter constructor',
    );
    const initialDemand = requireNonNegative(
      config.initialDemand ?? 0,
      'initialDemand',
      'the FleetLimiter constructor',
    );
    const startedAt = this.clock();
    this.lastRefillAt = startedAt;
    this.demandEstimator = new DemandEstimator(halfLife, startedAt, initialDemand / this.windowMs);
  }

  /**
   * Adopt a lease returned by the coordinator.
   *
   * The tokens already spent are carried across, clamped to the new
   * capacity. Resetting the bucket here instead would be the single
   * cheapest way to break the ceiling: a node that renews four times per
   * window and refills on every renewal spends four windows worth of
   * permits per window, and the coordinator's ledger reports the fleet
   * comfortably inside the limit the whole time.
   */
  installLease(value: unknown, now: number = this.clock()): void {
    requireFinite(now, 'now', 'FleetLimiter.installLease');
    const lease = validateLease(value, 'FleetLimiter.installLease');

    if (lease.nodeId !== this.nodeId) {
      throw new FleetQuotaError(
        `This limiter is node ${JSON.stringify(this.nodeId)} but the lease was issued to ` +
          `${JSON.stringify(lease.nodeId)}. Spending another node's lease means both nodes spend it and the ` +
          `fleet runs at the ceiling plus that share. Check that the acquire response was routed back to the ` +
          `node that asked for it.`,
        'leaseMismatch',
      );
    }

    if (lease.windowMs !== this.windowMs) {
      throw new FleetQuotaError(
        `This limiter measures rates per ${this.windowMs}ms but the lease grants ${lease.share} permits per ` +
          `${lease.windowMs}ms. Spending the share against the wrong window would scale this node's real rate by ` +
          `${(lease.windowMs / this.windowMs).toFixed(3)}, silently, with both sides reporting success. ` +
          `Configure the limiter with the same windowMs as the coordinator.`,
        'leaseMismatch',
      );
    }

    // Epoch ordering is only meaningful within one coordinator incarnation.
    // A coordinator that restarted mints a new id and starts counting from
    // one again, and rejecting that as stale would leave the node shed
    // until it was restarted too.
    const current = this.lease;
    if (
      current !== null &&
      current.coordinatorId === lease.coordinatorId &&
      lease.epoch <= current.epoch
    ) {
      throw new FleetQuotaError(
        `Refusing to install lease ${lease.leaseId} at epoch ${lease.epoch} because this node already holds ` +
          `${current.leaseId} at epoch ${current.epoch} from the same coordinator. Renewal responses can arrive ` +
          `out of order, and installing the older one would restore a share the coordinator has already ` +
          `reallocated, so the fleet would be over its ceiling by the difference. Discard this response and keep ` +
          `the lease you have.`,
        'leaseSuperseded',
      );
    }

    this.refillTo(now);
    this.lease = lease;
    this.tokens = Math.min(this.tokens, lease.share);
    this.lastRefillAt = now;
  }

  /**
   * Spend `cost` permits if the lease allows it.
   *
   * The attempt is recorded whether or not it is allowed, because the
   * report the coordinator allocates from has to describe arrivals rather
   * than service. See the note at the top of this file.
   */
  tryAcquire(cost = 1, now: number = this.clock()): Decision {
    requirePositive(cost, 'cost', 'FleetLimiter.tryAcquire');
    requireFinite(now, 'now', 'FleetLimiter.tryAcquire');

    this.demandEstimator.record(cost, now);
    this.refillTo(now);

    const lease = this.lease;
    if (lease === null) {
      return { allowed: false, reason: 'noLease', retryAfterMs: null };
    }

    const state = this.stateFor(lease, now);
    if (state === 'shed') {
      const exhausted = this.partition.onUnreachable === 'coast' && now >= this.coastEndsAt(lease);
      return {
        allowed: false,
        reason: exhausted ? 'coastExhausted' : 'noLease',
        retryAfterMs: null,
      };
    }

    const share = this.shareAt(now, lease);
    if (cost > share) {
      // Returning a retry delay here would be a lie: the bucket can never
      // hold this many permits, so the caller would spin forever on a
      // number that never comes true.
      return { allowed: false, reason: 'costExceedsShare', retryAfterMs: null };
    }

    if (this.tokens >= cost) {
      this.tokens -= cost;
      return {
        allowed: true,
        remaining: this.tokens,
        source: state === 'coasting' ? 'coast' : 'lease',
      };
    }

    const perMs = share / lease.windowMs;
    return {
      allowed: false,
      reason: 'rateLimited',
      retryAfterMs: (cost - this.tokens) / perMs,
    };
  }

  /** Permits per window this node has been asking for, from attempts. */
  demand(now: number = this.clock()): number {
    requireFinite(now, 'now', 'FleetLimiter.demand');
    return this.demandEstimator.ratePerMs(now) * this.windowMs;
  }

  shouldRenew(now: number = this.clock()): boolean {
    requireFinite(now, 'now', 'FleetLimiter.shouldRenew');
    const lease = this.lease;
    if (lease === null) return false;
    return now >= lease.renewAfter;
  }

  /** The payload for `coordinator.renew`. Throws if there is nothing to renew. */
  renewalRequest(now: number = this.clock()): { leaseId: string; demand: number } {
    requireFinite(now, 'now', 'FleetLimiter.renewalRequest');
    const lease = this.lease;
    if (lease === null) {
      throw new FleetQuotaError(
        `Node ${JSON.stringify(this.nodeId)} has no lease to renew. A renewal extends a grant that already ` +
          `exists, and there is no lease id to send. Call the coordinator's acquire instead, then install what ` +
          `it returns.`,
        'badRequest',
      );
    }
    return { leaseId: lease.leaseId, demand: this.demand(now) };
  }

  /**
   * Give up the lease locally and return its id so the caller can tell
   * the coordinator.
   *
   * The order matters and this method enforces it: the node stops serving
   * first, then the coordinator is told. Telling the coordinator first
   * lets it reallocate the share while this node is still draining
   * in flight work, which is the same overshoot as an early reclaim, just
   * self inflicted.
   */
  surrender(now: number = this.clock()): string | null {
    requireFinite(now, 'now', 'FleetLimiter.surrender');
    const lease = this.lease;
    this.lease = null;
    this.tokens = 0;
    this.lastRefillAt = now;
    return lease === null ? null : lease.leaseId;
  }

  state(now: number = this.clock()): LimiterState {
    requireFinite(now, 'now', 'FleetLimiter.state');
    const lease = this.lease;
    if (lease === null) return 'unleased';
    return this.stateFor(lease, now);
  }

  /** Permits per window this node may currently spend at. */
  currentShare(now: number = this.clock()): number {
    requireFinite(now, 'now', 'FleetLimiter.currentShare');
    const lease = this.lease;
    return lease === null ? 0 : this.shareAt(now, lease);
  }

  /** Permits currently in the local bucket. */
  available(now: number = this.clock()): number {
    requireFinite(now, 'now', 'FleetLimiter.available');
    this.refillTo(now);
    return this.tokens;
  }

  /**
   * How far past the fleet ceiling this node's partition policy can push
   * the fleet, and for how long.
   *
   * Only the part of the coast window that runs past `reclaimableAt`
   * counts. Before that instant the coordinator has not handed these
   * permits to anyone else, so spending them is not overshoot, it is just
   * using the grant. Under `safety` the coast window has to be longer
   * than two clock skew widths before any of it is overshoot at all.
   */
  worstCaseOvershoot(): OvershootBound {
    const lease = this.lease;
    if (lease === null || this.partition.onUnreachable === 'shed') {
      return { sharePerWindow: 0, forMs: 0 };
    }
    const overshootFrom = Math.max(lease.reclaimableAt, lease.usableUntil);
    const forMs = Math.max(0, this.coastEndsAt(lease) - overshootFrom);
    return {
      sharePerWindow: forMs > 0 ? lease.share * this.partition.rate : 0,
      forMs,
    };
  }

  private stateFor(lease: Lease, now: number): LimiterState {
    if (now < lease.usableUntil) return 'leased';
    if (this.partition.onUnreachable === 'coast' && now < this.coastEndsAt(lease)) return 'coasting';
    return 'shed';
  }

  private shareAt(now: number, lease: Lease): number {
    const state = this.stateFor(lease, now);
    if (state === 'leased') return lease.share;
    if (state === 'coasting' && this.partition.onUnreachable === 'coast') {
      return lease.share * this.partition.rate;
    }
    return 0;
  }

  /**
   * Measured from `usableUntil` rather than from the moment the outage was
   * noticed. A node whose renewals fail silently might not find out for a
   * full lease period, and starting the clock at the discovery would let
   * it coast well past the point the coordinator reissued its permits.
   */
  private coastEndsAt(lease: Lease): number {
    if (this.partition.onUnreachable !== 'coast') return lease.usableUntil;
    return lease.usableUntil + this.partition.forMs;
  }

  /**
   * Refill the bucket, splitting the elapsed interval at the instants
   * where the effective share changes.
   *
   * Refilling at one rate across a boundary is wrong in both directions:
   * refill at the leased rate through a coast window and the node coasts
   * at full speed, refill at the coast rate through a leased window and
   * the node throttles itself for no reason. Both boundaries are known
   * exactly, so the interval is just cut at them.
   */
  private refillTo(now: number): void {
    const lease = this.lease;
    if (now <= this.lastRefillAt) return;
    if (lease === null) {
      this.lastRefillAt = now;
      return;
    }

    const edges = [lease.usableUntil, this.coastEndsAt(lease), now]
      .filter((edge) => edge > this.lastRefillAt)
      .sort((a, b) => a - b);

    let cursor = this.lastRefillAt;
    for (const edge of edges) {
      const end = Math.min(edge, now);
      if (end <= cursor) continue;
      const share = this.shareAt(cursor, lease);
      if (share > 0) {
        this.tokens = Math.min(share, this.tokens + (share / lease.windowMs) * (end - cursor));
      } else {
        // Capacity is zero while shed, so nothing carries across the gap.
        // Carrying tokens through would let a node that shed for a minute
        // dump a full bucket the instant it got a lease back.
        this.tokens = 0;
      }
      cursor = end;
      if (cursor >= now) break;
    }

    // Crossing into the coast window shrinks the capacity, and a bucket
    // filled at the leased rate would otherwise be spent at the leased
    // rate for one burst before the reduced rate took hold. The whole
    // point of coasting at a fraction is that the first request after the
    // lease lapses is already throttled.
    this.tokens = Math.min(this.tokens, this.shareAt(now, lease));
    this.lastRefillAt = now;
  }
}

function validatePartition(policy: unknown): PartitionPolicy {
  if (typeof policy !== 'object' || policy === null) {
    throw new FleetQuotaError(
      `partition is required and the FleetLimiter constructor received ` +
        `${policy === undefined ? 'undefined' : typeof policy}. When the coordinator cannot be reached the node ` +
        `must either keep serving on a lease it can no longer confirm or stop serving traffic it has capacity ` +
        `for, and there is no answer that is right for both a billing quota and a safety limit. Pass ` +
        `{ onUnreachable: "shed" } to guarantee the fleet never exceeds the ceiling, or ` +
        `{ onUnreachable: "coast", rate, forMs } to keep serving at a reduced rate for a bounded time.`,
      'badConfig',
    );
  }

  const candidate = policy as { onUnreachable?: unknown; rate?: unknown; forMs?: unknown };
  if (candidate.onUnreachable === 'shed') return { onUnreachable: 'shed' };

  if (candidate.onUnreachable !== 'coast') {
    throw new FleetQuotaError(
      `partition.onUnreachable must be "shed" or "coast", and the FleetLimiter constructor received ` +
        `${JSON.stringify(candidate.onUnreachable)}. "shed" stops serving when the lease stops being usable and ` +
        `keeps the fleet under the ceiling at the cost of rejecting traffic during an outage. "coast" keeps ` +
        `serving at a fraction of the last share for a bounded time and accepts a bounded overshoot instead.`,
      'badConfig',
    );
  }

  const rate = requireFinite(candidate.rate, 'partition.rate', 'the FleetLimiter constructor');
  if (rate <= 0 || rate > 1) {
    throw new FleetQuotaError(
      `partition.rate must be greater than zero and at most one, and the FleetLimiter constructor received ` +
        `${rate}. It is the fraction of the last granted share the node keeps serving at while it cannot reach ` +
        `the coordinator, so a value above one would coast faster than the node was ever allowed to run, and a ` +
        `value of zero is the "shed" policy written the long way. Pick the fraction of overshoot you are willing ` +
        `to accept, for example 0.5.`,
      'badConfig',
    );
  }

  const forMs = requireFinite(candidate.forMs, 'partition.forMs', 'the FleetLimiter constructor');
  if (forMs <= 0) {
    throw new FleetQuotaError(
      `partition.forMs must be greater than zero, and the FleetLimiter constructor received ${forMs}. It bounds ` +
        `how long the node keeps serving without a confirmable lease, measured from the lease usableUntil. ` +
        `Unbounded coasting is not a policy, it is a node that ignores the coordinator, and the fleet total ` +
        `would then have no upper bound at all. If you meant zero, use { onUnreachable: "shed" }.`,
      'badConfig',
    );
  }

  return { onUnreachable: 'coast', rate, forMs };
}
