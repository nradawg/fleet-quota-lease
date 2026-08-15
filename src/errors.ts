/**
 * Errors for fleet-quota-lease.
 *
 * Every message states what went wrong, why it matters for the fleet
 * ceiling, and what the caller should do about it. A rate limiter that
 * fails vaguely is worse than one that fails loudly, because the operator
 * reading the log at 3am has to decide whether the fleet is currently
 * over the ceiling or under it, and a message like "invalid lease" does
 * not answer that question.
 */

export type FleetQuotaErrorCode =
  /** A constructor argument is missing, out of range, or self contradictory. */
  | 'badConfig'
  /** A call argument is missing, out of range, or self contradictory. */
  | 'badRequest'
  /** The per node floor cannot be honoured for this many nodes under this limit. */
  | 'fleetTooLarge'
  /** No permits are free right now, but they will be. `retryAfterMs` says when. */
  | 'capacityUnavailable'
  /** This node id already holds a live lease, so granting a second one would double count it. */
  | 'nodeAlreadyLeased'
  /** The lease was reclaimed or replaced, and its permits may already belong to another node. */
  | 'leaseSuperseded'
  /** The lease does not belong to this node, this coordinator, or this window. */
  | 'leaseMismatch'
  /** A restarted coordinator is waiting out leases issued by its previous incarnation. */
  | 'recovering';

export class FleetQuotaError extends Error {
  constructor(
    message: string,
    readonly code: FleetQuotaErrorCode,
    /** Present when waiting is the correct response, in milliseconds from now. */
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'FleetQuotaError';
  }
}

/**
 * NaN deserves its own guard rather than falling out of a comparison.
 *
 * Every budget check in this module is a comparison against a number, and
 * every comparison with NaN is false. A NaN demand reported by one node
 * would silently make that node look like it wants nothing, which hands
 * its permits to the rest of the fleet and starves it forever without a
 * single error being raised anywhere.
 */
export function requireFinite(value: unknown, label: string, where: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new FleetQuotaError(
      `${label} must be a finite number, but ${where} received ${describe(value)}. ` +
        `Every ceiling check in this module is a numeric comparison, and a comparison against NaN or Infinity is ` +
        `silently false, so the fleet would run without an enforced limit instead of reporting an error. ` +
        `Pass a real measurement, or pass zero if you genuinely mean none.`,
      'badConfig',
    );
  }
  return value;
}

export function requirePositive(value: unknown, label: string, where: string): number {
  const n = requireFinite(value, label, where);
  if (n <= 0) {
    throw new FleetQuotaError(
      `${label} must be greater than zero, but ${where} received ${n}. ` +
        `A ceiling, a window, or a lease lifetime of zero cannot be divided across nodes, and treating it as ` +
        `unlimited would be the opposite of what the name of this module promises. ` +
        `Set ${label} to the smallest value you actually want enforced.`,
      'badConfig',
    );
  }
  return n;
}

export function requireNonNegative(value: unknown, label: string, where: string): number {
  const n = requireFinite(value, label, where);
  if (n < 0) {
    throw new FleetQuotaError(
      `${label} must be zero or greater, but ${where} received ${n}. ` +
        `A negative value here would add permits to the fleet total rather than remove them, which turns the ` +
        `ceiling into a floor. Use zero to mean none.`,
      'badConfig',
    );
  }
  return n;
}

function describe(value: unknown): string {
  if (typeof value === 'number') return String(value);
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  return `a value of type ${typeof value}`;
}
