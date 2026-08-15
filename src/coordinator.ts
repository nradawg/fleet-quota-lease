/**
 * The coordinator: the one place that knows the fleet total.
 *
 * It holds a ledger of outstanding leases and never lets their sum exceed
 * the ceiling. Two rules do all the work, and both of them are rules that
 * a first implementation gets wrong.
 *
 * RULE ONE: a target is not a grant.
 *
 * The allocator in `allocate.ts` computes what each node should hold, and
 * those targets sum to the ceiling. The leases already outstanding also
 * sum to at most the ceiling. Handing a node its target without checking
 * the outstanding leases therefore grants the ceiling twice. The failure
 * is easy to miss because each half is individually correct: node A holds
 * 800 of 1000 under a live lease, node B arrives wanting 500, the target
 * allocation says A should drop to 500 and B should get 500, and B is
 * handed 500 while A keeps spending 800 until its lease turns over. The
 * fleet runs at 1300.
 *
 * Shrinking a live holder is not something a coordinator can do. It can
 * only decline to renew at the old size, which takes effect at the
 * holder's next renewal. So a new node is granted the smaller of its
 * target and what is genuinely free, and if that is below the floor the
 * coordinator refuses with `capacityUnavailable` and a `retryAfterMs`
 * pointing at the earliest reclaim, rather than inventing capacity.
 *
 * RULE TWO: an expired lease is not a free lease.
 *
 * When a node stops renewing, the coordinator cannot tell a crash from a
 * network partition. If it crashed, its permits are idle and reclaiming
 * them early costs nothing. If it is partitioned, it may still be serving
 * traffic on a lease it believes is valid, and reclaiming them puts the
 * fleet over the ceiling by that node's share. Since the coordinator
 * cannot distinguish the two, the reclaim instant is set from the lease
 * itself: `reclaimableAt`, which already carries the clock skew margin
 * described in `lease.ts`. Under `safety` that is `expiresAt` plus the
 * skew. Under `billing` it is `expiresAt`, and the bounded overshoot is
 * accepted on purpose.
 */

import { fairShares, totalShare, type DemandEntry } from './allocate.js';
import {
  FleetQuotaError,
  requireFinite,
  requireNonNegative,
  requirePositive,
} from './errors.js';
import type { Enforcement, Lease, StartupMode } from './lease.js';

export interface CoordinatorConfig {
  /** Fleet wide ceiling, in permits per `windowMs`. */
  readonly limit: number;
  readonly windowMs: number;
  readonly leaseTtlMs: number;
  /**
   * Required. There is no default because the two modes round in
   * opposite directions and picking one silently would be picking a
   * failure mode on the caller's behalf.
   */
  readonly enforcement: Enforcement;
  /**
   * Required. Worst case offset between the coordinator's clock and any
   * holder's clock, in milliseconds. Zero is a legitimate answer only if
   * every node shares a clock with the coordinator, which is true for a
   * single process test and false for every real fleet.
   */
  readonly maxClockSkewMs: number;
  /** Required. See `StartupMode`. */
  readonly startupMode: StartupMode;
  /** Permits per window guaranteed to every participating node. Defaults to zero. */
  readonly floorShare?: number;
  /** Identifies this incarnation. Defaults to a random string. */
  readonly coordinatorId?: string;
  /** Wall clock instant this process started. Defaults to the first `now()`. */
  readonly startedAt?: number;
  readonly now?: () => number;
}

export interface LeaseRequest {
  readonly nodeId: string;
  /** Permits per window this node is asking for. Measured, not guessed. */
  readonly demand: number;
}

export interface RenewRequest {
  readonly leaseId: string;
  readonly demand: number;
}

export interface LeaseSummary {
  readonly leaseId: string;
  readonly nodeId: string;
  readonly share: number;
  readonly demand: number;
  readonly expiresAt: number;
  readonly reclaimableAt: number;
}

export interface FleetSnapshot {
  readonly limit: number;
  readonly windowMs: number;
  /** Sum of every outstanding lease. Never above `limit`. */
  readonly committed: number;
  /** What could be granted to a new node right now. */
  readonly grantable: number;
  /** Sum of reported demand across live leases, which may exceed `limit`. */
  readonly demand: number;
  readonly leases: readonly LeaseSummary[];
  /** Null once the coordinator is past any recovery window. */
  readonly grantingBlockedUntil: number | null;
}

interface LeaseRecord {
  leaseId: string;
  nodeId: string;
  epoch: number;
  share: number;
  demand: number;
  issuedAt: number;
  expiresAt: number;
  usableUntil: number;
  reclaimableAt: number;
}

export class QuotaCoordinator {
  private readonly limit: number;
  private readonly windowMs: number;
  private readonly leaseTtlMs: number;
  private readonly enforcement: Enforcement;
  private readonly maxClockSkewMs: number;
  private readonly floorShare: number;
  private readonly coordinatorId: string;
  private readonly clock: () => number;
  private readonly grantingBlockedUntil: number;

  private readonly byLeaseId = new Map<string, LeaseRecord>();
  private readonly byNodeId = new Map<string, LeaseRecord>();
  private epoch = 0;

  constructor(config: CoordinatorConfig) {
    if (typeof config !== 'object' || config === null) {
      throw new FleetQuotaError(
        `QuotaCoordinator requires a configuration object and received ${config === null ? 'null' : typeof config}. ` +
          `Three of its fields have no safe default, so there is nothing to fall back to. ` +
          `Pass at least limit, windowMs, leaseTtlMs, enforcement, maxClockSkewMs, and startupMode.`,
        'badConfig',
      );
    }

    this.limit = requirePositive(config.limit, 'limit', 'the QuotaCoordinator constructor');
    this.windowMs = requirePositive(config.windowMs, 'windowMs', 'the QuotaCoordinator constructor');
    this.leaseTtlMs = requirePositive(config.leaseTtlMs, 'leaseTtlMs', 'the QuotaCoordinator constructor');

    if (config.enforcement !== 'safety' && config.enforcement !== 'billing') {
      throw new FleetQuotaError(
        `enforcement must be "safety" or "billing", and the QuotaCoordinator constructor received ` +
          `${JSON.stringify(config.enforcement)}. There is deliberately no default. Under "safety" the ` +
          `coordinator waits out the clock skew before reusing an expired lease, so the fleet total is never ` +
          `above the ceiling and utilisation dips at every turnover. Under "billing" it reuses the permits ` +
          `immediately, so utilisation stays high and the fleet can sit one share above the ceiling for as long ` +
          `as the skew. Choosing wrongly either trips the thing the ceiling protects or under serves a customer ` +
          `who paid for the full rate, and this module cannot tell which one you have.`,
        'badConfig',
      );
    }
    this.enforcement = config.enforcement;

    if (config.maxClockSkewMs === undefined) {
      throw new FleetQuotaError(
        `maxClockSkewMs is required and the QuotaCoordinator constructor received undefined. ` +
          `A lease deadline is written on the coordinator's clock and read on the holder's, so without a bound ` +
          `on the offset between them there is no instant at which the coordinator can safely reuse an expired ` +
          `lease. Defaulting it to zero would assume perfectly synchronised clocks, which is the single most ` +
          `common way a lease based limiter quietly exceeds its own ceiling. Measure it (NTP offset plus your ` +
          `renewal round trip is a reasonable starting point) and pass it, or pass 0 if every node shares this ` +
          `process's clock.`,
        'badConfig',
      );
    }
    this.maxClockSkewMs = requireNonNegative(
      config.maxClockSkewMs,
      'maxClockSkewMs',
      'the QuotaCoordinator constructor',
    );

    if (config.startupMode !== 'fresh' && config.startupMode !== 'recovering') {
      throw new FleetQuotaError(
        `startupMode must be "fresh" or "recovering", and the QuotaCoordinator constructor received ` +
          `${JSON.stringify(config.startupMode)}. An empty ledger is ambiguous on its own: it means the whole ` +
          `ceiling is free if this is a first boot, and it means nothing at all if a previous instance of this ` +
          `coordinator granted leases that are still being spent. Pass "recovering" whenever the process may ` +
          `have been restarted with leases outstanding, and the coordinator will decline to grant until the ` +
          `longest possible surviving lease has been reclaimed.`,
        'badConfig',
      );
    }

    this.floorShare = requireNonNegative(
      config.floorShare ?? 0,
      'floorShare',
      'the QuotaCoordinator constructor',
    );
    if (this.floorShare > this.limit) {
      throw new FleetQuotaError(
        `floorShare is ${this.floorShare} permits per window but the fleet ceiling is ${this.limit}, so even a ` +
          `single node cannot be given its floor without exceeding the limit. Lower floorShare or raise limit.`,
        'badConfig',
      );
    }

    // Under safety the usable window is the lease shortened by the skew on
    // the holder's side, so a ttl that is not comfortably longer than the
    // skew produces a lease that is dead on arrival. Reporting that here is
    // far better than shipping it and watching every node shed.
    if (this.enforcement === 'safety' && this.leaseTtlMs <= 2 * this.maxClockSkewMs) {
      throw new FleetQuotaError(
        `Under safety enforcement a lease of ${this.leaseTtlMs}ms carries a clock skew margin of ` +
          `${this.maxClockSkewMs}ms on the holder's side and the same again before the coordinator reclaims, so ` +
          `the holder would be able to serve for ${this.leaseTtlMs - this.maxClockSkewMs}ms out of a turnover ` +
          `period of ${this.leaseTtlMs + this.maxClockSkewMs}ms, or none at all. Set leaseTtlMs to several times ` +
          `maxClockSkewMs (ten times is a comfortable starting point) so the margin costs a small fraction of ` +
          `utilisation rather than most of it.`,
        'badConfig',
      );
    }

    this.coordinatorId = config.coordinatorId ?? randomId();
    this.clock = config.now ?? Date.now;
    const startedAt = config.startedAt ?? this.clock();
    requireFinite(startedAt, 'startedAt', 'the QuotaCoordinator constructor');

    // A restarted coordinator has no ledger, and an empty ledger looks
    // exactly like an idle fleet. Granting from it would hand out permits
    // that the previous incarnation already gave to nodes which are still
    // spending them. There is nothing to reconcile against, so the only
    // correct move is to wait out the longest lease the dead incarnation
    // could have issued.
    this.grantingBlockedUntil =
      config.startupMode === 'recovering'
        ? startedAt + this.leaseTtlMs + this.maxClockSkewMs
        : Number.NEGATIVE_INFINITY;
  }

  /** Grant a lease to a node that does not currently hold one. */
  acquire(request: LeaseRequest, now: number = this.clock()): Lease {
    requireFinite(now, 'now', 'QuotaCoordinator.acquire');
    const nodeId = requireNodeId(request?.nodeId, 'QuotaCoordinator.acquire');
    const demand = requireNonNegative(request?.demand, 'demand', 'QuotaCoordinator.acquire');

    this.reap(now);
    this.assertGranting(now);

    const existing = this.byNodeId.get(nodeId);
    if (existing !== undefined) {
      // Two processes sharing a node id, or one process that restarted
      // without releasing, look identical from here. Replacing the lease
      // would be right for the restart and catastrophic for the clone,
      // because the clone would keep spending the old lease while the new
      // one is spent alongside it. Refusing is right for both: the restart
      // waits out its own lease, the clone gets a loud error naming the
      // problem instead of silently doubling the node's rate.
      throw new FleetQuotaError(
        `Node ${JSON.stringify(nodeId)} already holds lease ${existing.leaseId} for ${existing.share} permits ` +
          `per window, which is reclaimable at ${existing.reclaimableAt}. Granting a second lease under the same ` +
          `node id would let the fleet spend both at once, and from here a restarted process and a duplicate ` +
          `process are indistinguishable. If this is the same process, call renew with the existing lease id. ` +
          `If it is a restart, wait ${Math.max(0, existing.reclaimableAt - now)}ms and acquire again, or have ` +
          `shutdown call release. If it is a second process, give it a distinct node id.`,
        'nodeAlreadyLeased',
        Math.max(0, existing.reclaimableAt - now),
      );
    }

    const targets = this.targets(now, { nodeId, demand });
    const target = targets.get(nodeId) ?? 0;
    const grantable = this.limit - this.committedShare(now);
    const share = Math.min(target, grantable);

    if (share <= 0 || share < this.floorShare) {
      const earliest = this.earliestReclaim(now);
      const retryAfterMs = earliest === null ? this.leaseTtlMs : Math.max(0, earliest - now);
      throw new FleetQuotaError(
        `Node ${JSON.stringify(nodeId)} asked for ${demand} permits per window and its fair target is ${target}, ` +
          `but only ${grantable} of the ${this.limit} permit ceiling is free right now because live leases hold ` +
          `the rest. Those leases cannot be shrunk from here: a holder only learns of a smaller share when it ` +
          `renews, so cutting one on paper and granting the difference now would put the fleet over the ceiling ` +
          `until the holder turned over. Retry in ${retryAfterMs}ms, when the earliest outstanding lease becomes ` +
          `reclaimable.`,
        'capacityUnavailable',
        retryAfterMs,
      );
    }

    return this.mint(nodeId, share, demand, now);
  }

  /**
   * Extend a lease and resize it toward the current fair target.
   *
   * Renewal is the only moment a holder's share can shrink, which makes
   * it the whole rebalancing mechanism rather than a keepalive.
   */
  renew(request: RenewRequest, now: number = this.clock()): Lease {
    requireFinite(now, 'now', 'QuotaCoordinator.renew');
    const leaseId = requireLeaseId(request?.leaseId, 'QuotaCoordinator.renew');
    const demand = requireNonNegative(request?.demand, 'demand', 'QuotaCoordinator.renew');

    this.reap(now);

    const record = this.byLeaseId.get(leaseId);
    if (record === undefined) {
      // Reaching here means the lease was reclaimed, released, or minted
      // by a previous incarnation of this coordinator. In every one of
      // those cases the permits may already be committed to another node,
      // so the holder must stop spending before it does anything else.
      const mine = leaseId.startsWith(`${this.coordinatorId}:`);
      throw new FleetQuotaError(
        `Lease ${JSON.stringify(leaseId)} is not outstanding at coordinator ${this.coordinatorId}` +
          (mine
            ? `, which means it was reclaimed after its deadline passed or released explicitly.`
            : `, which means it was minted by a different coordinator incarnation and this one has no record of it.`) +
          ` Its permits may already have been granted to another node, so continuing to spend it would put the ` +
          `fleet over the ceiling. Stop serving on this lease now, then call acquire to get a new one. If your ` +
          `renewals are arriving late, renew at the lease renewAfter instant rather than near usableUntil.`,
        'leaseSuperseded',
      );
    }

    const target = this.targets(now, { nodeId: record.nodeId, demand }).get(record.nodeId) ?? 0;
    // The holder's own commitment is released before measuring free space,
    // because a renewal replaces the old lease rather than adding to it.
    // Measuring against the ledger with the old lease still in it would cap
    // every renewal at its current size and the fleet would never rebalance.
    const grantableIncludingOwn = this.limit - (this.committedShare(now) - record.share);
    const share = Math.min(target, grantableIncludingOwn);

    if (share <= 0) {
      throw new FleetQuotaError(
        `Renewing lease ${leaseId} for node ${JSON.stringify(record.nodeId)} computed a share of zero from a ` +
          `reported demand of ${demand} permits per window and a floor of ${this.floorShare}. A zero share is not ` +
          `a lease, it is a denial with extra steps. Report a demand above zero if this node is serving traffic, ` +
          `or call release and stop asking if it is not.`,
        'capacityUnavailable',
        this.leaseTtlMs,
      );
    }

    this.drop(record);
    return this.mint(record.nodeId, share, demand, now);
  }

  /**
   * Return a lease. The holder must stop serving before calling this, not
   * after: the coordinator may hand these permits to another node on the
   * next request it receives.
   *
   * Returns false if the lease was already gone, which is not an error. A
   * shutdown path racing its own reclaim deadline is the normal case, and
   * throwing there would turn a clean exit into a logged failure.
   */
  release(leaseId: string, now: number = this.clock()): boolean {
    requireFinite(now, 'now', 'QuotaCoordinator.release');
    const id = requireLeaseId(leaseId, 'QuotaCoordinator.release');
    this.reap(now);
    const record = this.byLeaseId.get(id);
    if (record === undefined) return false;
    this.drop(record);
    return true;
  }

  /** Sum of every outstanding lease, in permits per window. */
  committedShare(now: number = this.clock()): number {
    this.reap(now);
    let total = 0;
    for (const record of this.byLeaseId.values()) total += record.share;
    return total;
  }

  /** What the allocator says each live node should hold, ignoring outstanding leases. */
  targetShares(now: number = this.clock()): Map<string, number> {
    this.reap(now);
    return this.targets(now, null);
  }

  snapshot(now: number = this.clock()): FleetSnapshot {
    this.reap(now);
    const leases: LeaseSummary[] = [];
    let committed = 0;
    let demand = 0;
    for (const record of this.byLeaseId.values()) {
      committed += record.share;
      demand += record.demand;
      leases.push({
        leaseId: record.leaseId,
        nodeId: record.nodeId,
        share: record.share,
        demand: record.demand,
        expiresAt: record.expiresAt,
        reclaimableAt: record.reclaimableAt,
      });
    }
    return {
      limit: this.limit,
      windowMs: this.windowMs,
      committed,
      grantable: Math.max(0, this.limit - committed),
      demand,
      leases,
      grantingBlockedUntil:
        now < this.grantingBlockedUntil && Number.isFinite(this.grantingBlockedUntil)
          ? this.grantingBlockedUntil
          : null,
    };
  }

  private targets(now: number, extra: DemandEntry | null): Map<string, number> {
    const demands: DemandEntry[] = [];
    for (const record of this.byLeaseId.values()) {
      if (extra !== null && record.nodeId === extra.nodeId) {
        // A renewal supersedes the stored demand for that node rather than
        // adding to it, otherwise a node would compete with its own history.
        demands.push(extra);
      } else {
        demands.push({ nodeId: record.nodeId, demand: record.demand });
      }
    }
    if (extra !== null && !demands.some((entry) => entry.nodeId === extra.nodeId)) {
      demands.push(extra);
    }

    const shares = fairShares(this.limit, this.floorShare, demands);
    const total = totalShare(shares);
    if (total > this.limit + 1e-9) {
      // Unreachable unless fairShares is broken. It is checked anyway
      // because the whole point of this module is that this sum holds, and
      // an assertion failure in a test is cheaper than an outage.
      throw new FleetQuotaError(
        `Internal invariant violated: the target allocation sums to ${total} permits per window against a ` +
          `ceiling of ${this.limit}. This is a bug in fleet-quota-lease rather than in your configuration. ` +
          `Please report it with the demands that produced it.`,
        'badConfig',
      );
    }
    return shares;
  }

  private mint(nodeId: string, share: number, demand: number, now: number): Lease {
    this.epoch += 1;
    const leaseId = `${this.coordinatorId}:${this.epoch}`;
    const expiresAt = now + this.leaseTtlMs;
    const skew = this.enforcement === 'safety' ? this.maxClockSkewMs : 0;
    const usableUntil = expiresAt - skew;
    const reclaimableAt = expiresAt + skew;

    const record: LeaseRecord = {
      leaseId,
      nodeId,
      epoch: this.epoch,
      share,
      demand,
      issuedAt: now,
      expiresAt,
      usableUntil,
      reclaimableAt,
    };
    this.byLeaseId.set(leaseId, record);
    this.byNodeId.set(nodeId, record);

    return {
      leaseId,
      nodeId,
      coordinatorId: this.coordinatorId,
      epoch: this.epoch,
      share,
      windowMs: this.windowMs,
      issuedAt: now,
      expiresAt,
      usableUntil,
      reclaimableAt,
      // Renew at the midpoint of the usable window. Renewing later leaves
      // no room for a retry, and a missed renewal is not a delay, it is a
      // node dropping to its partition policy.
      renewAfter: now + (usableUntil - now) / 2,
      enforcement: this.enforcement,
      maxClockSkewMs: this.maxClockSkewMs,
    };
  }

  private drop(record: LeaseRecord): void {
    this.byLeaseId.delete(record.leaseId);
    const current = this.byNodeId.get(record.nodeId);
    if (current !== undefined && current.leaseId === record.leaseId) {
      this.byNodeId.delete(record.nodeId);
    }
  }

  /**
   * Remove leases whose permits are safe to reuse.
   *
   * The threshold is `reclaimableAt`, not `expiresAt`. Using `expiresAt`
   * is the mistake that inverts the error of the even split: instead of
   * throttling a busy fleet, it lets a partitioned node and its
   * replacement spend the same permits at the same time.
   */
  private reap(now: number): void {
    for (const record of [...this.byLeaseId.values()]) {
      if (record.reclaimableAt <= now) this.drop(record);
    }
  }

  private earliestReclaim(now: number): number | null {
    let earliest: number | null = null;
    for (const record of this.byLeaseId.values()) {
      if (record.reclaimableAt <= now) continue;
      if (earliest === null || record.reclaimableAt < earliest) earliest = record.reclaimableAt;
    }
    return earliest;
  }

  private assertGranting(now: number): void {
    if (now >= this.grantingBlockedUntil) return;
    const retryAfterMs = this.grantingBlockedUntil - now;
    throw new FleetQuotaError(
      `This coordinator was started in "recovering" mode and will not grant leases until ` +
        `${this.grantingBlockedUntil}, which is ${retryAfterMs}ms from now. A previous incarnation may have ` +
        `granted leases that are still being spent, and this process has no record of them, so an empty ledger ` +
        `here means nothing rather than meaning the ceiling is free. Granting now would hand out permits that ` +
        `are already in use. Wait ${retryAfterMs}ms and try again, or start with startupMode "fresh" if you know ` +
        `no leases were outstanding.`,
      'recovering',
      retryAfterMs,
    );
  }
}

function requireNodeId(value: unknown, where: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new FleetQuotaError(
      `${where} requires a non empty nodeId and received ${value === undefined ? 'undefined' : JSON.stringify(value)}. ` +
        `The node id is what stops one process from holding two leases at once, and every empty string is the ` +
        `same node id, so an unnamed node would collide with every other unnamed node. Use a value that is ` +
        `stable for the process lifetime and unique across the fleet, such as the pod name or the host name ` +
        `plus the port.`,
      'badRequest',
    );
  }
  return value;
}

function requireLeaseId(value: unknown, where: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new FleetQuotaError(
      `${where} requires a non empty leaseId and received ${value === undefined ? 'undefined' : JSON.stringify(value)}. ` +
        `Without it there is no way to tell which grant is being renewed or returned, and guessing from the node ` +
        `id would defeat the fencing that stops a superseded lease from being extended. Pass lease.leaseId from ` +
        `the lease you are holding.`,
      'badRequest',
    );
  }
  return value;
}

/**
 * An identifier, not a secret. It exists so that leases minted by one
 * incarnation of the coordinator are recognisably not from another, which
 * turns a confusing "unknown lease" into a specific diagnosis.
 */
function randomId(): string {
  return Math.random().toString(36).slice(2, 10) + Math.random().toString(36).slice(2, 10);
}
