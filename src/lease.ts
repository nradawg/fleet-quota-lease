/**
 * The lease itself, and the two questions a lease has to answer that a
 * naive implementation never asks.
 *
 * A lease says "you may serve at this rate until this instant". That is
 * one timestamp, and one timestamp is not enough, because the holder and
 * the coordinator do not share a clock.
 *
 * Call the coordinator's clock C and the holder's clock N, with an
 * unknown offset d so that N = C + d and |d| is at most `maxClockSkewMs`.
 * The coordinator writes `expiresAt` in C. The holder compares it against
 * N. If the holder's clock runs slow (d is negative) the holder believes
 * the deadline is later than it is and keeps serving for |d| past the
 * point the coordinator considers the lease dead. If the coordinator
 * hands those same permits to another node at `expiresAt`, the fleet runs
 * at the ceiling plus one node's share for up to `maxClockSkewMs`.
 *
 * So a lease carries three instants rather than one:
 *
 *   expiresAt      the nominal end of the grant, in coordinator time
 *   usableUntil    the last instant the holder may serve, already
 *                  adjusted for skew, so the holder never has to reason
 *                  about skew itself
 *   reclaimableAt  the first instant the coordinator may give these
 *                  permits to someone else
 *
 * Under `safety` enforcement, `usableUntil` is `expiresAt` minus the skew
 * and `reclaimableAt` is `expiresAt` plus the skew. The fleet gives up
 * two skew widths of utilisation per lease turnover and can never exceed
 * the ceiling. The second margin looks redundant given the first, and it
 * is not: the holder shrinking its own window only helps if the holder
 * actually does it. A holder that is one deploy behind, or that checked
 * the clock and then lost 400ms to a garbage collection pause before the
 * request left the process, does not. The coordinator repeats the margin
 * on its own side because it cannot verify the holder's behaviour, only
 * bound it.
 *
 * Under `billing` enforcement both are `expiresAt`. The fleet can exceed
 * the ceiling by one share for up to one skew width, and in exchange it
 * never idles at a boundary. For a metered quota that is the right trade:
 * a customer served a few extra requests is a rounding error on an
 * invoice, while a customer throttled at 96 percent of what they paid for
 * is a support ticket. For a safety limit it is exactly the wrong trade,
 * which is why this module refuses to pick for you.
 */

import { FleetQuotaError } from './errors.js';

/** What the ceiling is protecting, which decides the direction of every rounding. */
export type Enforcement =
  /**
   * The ceiling protects something that breaks when exceeded: a database
   * connection pool, a partner API that bans you, a thermal budget.
   * Overshoot is never acceptable, undershoot always is.
   */
  | 'safety'
  /**
   * The ceiling meters something that is merely counted: a paid request
   * quota, a spend cap with a grace band. A brief overshoot is absorbed,
   * a persistent undershoot is a broken promise to the customer.
   */
  | 'billing';

/**
 * Whether the coordinator may have been running before this process
 * started. There is no safe default, because the answer changes what an
 * empty ledger means.
 */
export type StartupMode =
  /**
   * No leases from a previous incarnation can be outstanding. True for
   * the first ever boot, and true after a shutdown that waited out every
   * lease. An empty ledger means the whole ceiling is free.
   */
  | 'fresh'
  /**
   * A previous incarnation may have granted leases this process knows
   * nothing about. An empty ledger means nothing at all, so the
   * coordinator refuses to grant until the longest possible surviving
   * lease has expired and been reclaimed.
   */
  | 'recovering';

/**
 * A grant of `share` permits per `windowMs`, valid to `usableUntil`.
 *
 * Plain data with no methods, because it crosses a network boundary. Do
 * not reconstruct one by hand on the holder side: `installLease` checks
 * the fields against each other and against the previous lease, and those
 * checks are the only thing standing between a replayed message and a
 * node serving on permits that belong to somebody else.
 */
export interface Lease {
  readonly leaseId: string;
  readonly nodeId: string;
  /** Identifies the coordinator incarnation that minted this lease. */
  readonly coordinatorId: string;
  /** Strictly increasing per coordinator. The holder rejects any decrease. */
  readonly epoch: number;
  /** Permits per `windowMs` granted to this node. */
  readonly share: number;
  readonly windowMs: number;
  readonly issuedAt: number;
  readonly expiresAt: number;
  /** Last instant the holder may serve on this lease, skew already applied. */
  readonly usableUntil: number;
  /** First instant the coordinator may grant these permits to another node. */
  readonly reclaimableAt: number;
  /** Renew at or after this instant, well before `usableUntil`. */
  readonly renewAfter: number;
  readonly enforcement: Enforcement;
  readonly maxClockSkewMs: number;
}

const TIMESTAMP_FIELDS = [
  'issuedAt',
  'expiresAt',
  'usableUntil',
  'reclaimableAt',
  'renewAfter',
] as const;

/**
 * Structural validation for a lease that arrived from outside this
 * process. Parsed JSON is not a typed object, and a lease is a permission
 * slip, so it gets checked like one.
 */
export function validateLease(value: unknown, where: string): Lease {
  if (typeof value !== 'object' || value === null) {
    throw new FleetQuotaError(
      `${where} expected a lease object but received ${value === null ? 'null' : typeof value}. ` +
        `A lease is the only record of how many permits this node is allowed to spend, so there is no sensible ` +
        `way to continue without one. Pass the object returned by the coordinator, parsed but otherwise unmodified.`,
      'badRequest',
    );
  }
  const lease = value as Record<string, unknown>;

  for (const field of ['leaseId', 'nodeId', 'coordinatorId'] as const) {
    if (typeof lease[field] !== 'string' || (lease[field] as string).length === 0) {
      throw new FleetQuotaError(
        `${where} received a lease whose ${field} is not a non empty string. ` +
          `That field is how this lease is told apart from every other lease in the fleet, and an empty one ` +
          `matches any other empty one, so fencing against a superseded lease would stop working. ` +
          `Check that the lease survived serialisation intact.`,
        'badRequest',
      );
    }
  }

  for (const field of ['epoch', 'share', 'windowMs', 'maxClockSkewMs', ...TIMESTAMP_FIELDS] as const) {
    const raw = lease[field];
    if (typeof raw !== 'number' || !Number.isFinite(raw)) {
      throw new FleetQuotaError(
        `${where} received a lease whose ${field} is not a finite number. ` +
          `Every rate and deadline check on the holder side is a comparison against that field, and comparisons ` +
          `against NaN are false, so the node would either serve without a deadline or refuse every request with ` +
          `no explanation. Reject the lease and re acquire.`,
        'badRequest',
      );
    }
  }

  if (lease['enforcement'] !== 'safety' && lease['enforcement'] !== 'billing') {
    throw new FleetQuotaError(
      `${where} received a lease whose enforcement is ${JSON.stringify(lease['enforcement'])}, which is neither ` +
        `"safety" nor "billing". Those two modes round in opposite directions at every deadline, so a lease that ` +
        `does not say which one it was minted under cannot be enforced correctly in either. Re acquire from a ` +
        `coordinator running a supported version.`,
      'badRequest',
    );
  }

  if ((lease['share'] as number) < 0) {
    throw new FleetQuotaError(
      `${where} received a lease with a share of ${lease['share']} permits per window. ` +
        `A negative share has no meaning: it cannot be spent and it cannot be returned. Treat this lease as ` +
        `invalid and re acquire.`,
      'badRequest',
    );
  }

  if ((lease['windowMs'] as number) <= 0) {
    throw new FleetQuotaError(
      `${where} received a lease with a window of ${lease['windowMs']}ms. ` +
        `The share is a rate expressed per window, so a window of zero makes the rate undefined rather than ` +
        `unlimited. Re acquire from a correctly configured coordinator.`,
      'badRequest',
    );
  }

  if ((lease['usableUntil'] as number) > (lease['reclaimableAt'] as number)) {
    throw new FleetQuotaError(
      `${where} received a lease that is usable until ${lease['usableUntil']} but reclaimable from ` +
        `${lease['reclaimableAt']}, which is earlier. That ordering means the coordinator may hand these permits ` +
        `to another node while this node is still entitled to spend them, so the fleet would be over its ceiling ` +
        `by this node's share for the overlap. Reject the lease and report the coordinator configuration.`,
      'leaseMismatch',
    );
  }

  return lease as unknown as Lease;
}
