/**
 * fleet-quota-lease: split a global rate ceiling across nodes by lease so
 * the fleet total stays under the limit.
 *
 * The four line version divides the limit by the node count and runs a
 * local token bucket on each node. It is correct for exactly one traffic
 * pattern, and it fails in a way that no metric reports as a failure.
 *
 *   Twenty nodes, a ceiling of 1000 per second, a thousand arrivals per
 *   second, and a sticky balancer sending 90 percent of them to two nodes.
 *   Each node is assigned 50 per second. The two hot nodes see 450
 *   arrivals each, serve 50, and reject 400. The eighteen cold nodes use
 *   about 11 percent of what they hold. The fleet serves 200 per second
 *   against a ceiling of 1000: it rejects 80 percent of its traffic while
 *   running at 20 percent of the limit. Every node's local metric
 *   truthfully reports that it enforced exactly its assigned rate. Nothing
 *   is lying and nothing is right.
 *
 * Leases fix the imbalance by allocating on measured demand rather than on
 * headcount, and in doing so they invert the error. A node that crashes
 * holds its slice until the lease expires, and the coordinator cannot tell
 * a crash from a network partition. Reclaim early and a partitioned node
 * that is still serving plus the replacement that inherited its permits
 * put the fleet over the ceiling. Reclaim late and the fleet idles.
 *
 * This module takes three positions on that, and refuses to guess at any
 * of them:
 *
 *   1. A target is not a grant. The allocator computes what each node
 *      should hold and those targets sum to the ceiling, but so do the
 *      leases already outstanding, so a new node is granted the smaller of
 *      its target and what is genuinely free. A live holder can only be
 *      shrunk at its own next renewal.
 *
 *   2. Reclaim is bounded by clock skew, not by the nominal deadline. A
 *      lease carries three instants: `expiresAt`, the `usableUntil` the
 *      holder actually stops at, and the `reclaimableAt` the coordinator
 *      waits for. Under `safety` those are pushed apart by the declared
 *      skew in both directions and overshoot is impossible. Under
 *      `billing` they collapse to one instant and a bounded overshoot is
 *      accepted so that a paying customer is never throttled at 96
 *      percent of what they bought. `enforcement` and `maxClockSkewMs`
 *      are required constructor arguments because a default for either
 *      one is a decision made on your behalf about which failure you get.
 *
 *   3. There is no correct behaviour when the coordinator is unreachable,
 *      so `partition` is required on the holder, `coast` requires an
 *      explicit rate and duration, and `worstCaseOvershoot()` reports the
 *      exact permits per window your choice can put the fleet over by.
 *
 * Nothing here starts a timer, opens a socket, or reads a clock you did
 * not give it. The coordinator and the holder exchange plain objects, so
 * the transport between them is yours, and every method takes an explicit
 * `now` so a whole fleet hour can be simulated in a test.
 */

export { FleetQuotaError, type FleetQuotaErrorCode } from './errors.js';

export { fairShares, totalShare, type DemandEntry } from './allocate.js';

export {
  validateLease,
  type Enforcement,
  type Lease,
  type StartupMode,
} from './lease.js';

export {
  QuotaCoordinator,
  type CoordinatorConfig,
  type FleetSnapshot,
  type LeaseRequest,
  type LeaseSummary,
  type RenewRequest,
} from './coordinator.js';

export {
  FleetLimiter,
  type Decision,
  type DenyReason,
  type LimiterState,
  type NodeLimiterConfig,
  type OvershootBound,
  type PartitionPolicy,
} from './node.js';
