/**
 * Target allocation: how the ceiling *should* be divided right now.
 *
 * The obvious split is `limit / nodeCount`. It is correct for exactly one
 * traffic pattern, perfectly even balance, and that pattern does not
 * survive contact with a sticky load balancer, a consistent hash ring, or
 * a single large customer whose session pins to one node.
 *
 * Concretely: twenty nodes, a ceiling of 1000 per second, a thousand
 * arrivals per second, and a balancer that sends 90 percent of them to
 * two nodes. The even split hands every node 50 per second. The two hot
 * nodes see 450 arrivals each, serve 50, and reject 400. The other
 * eighteen see about 5.6 each and use 11 percent of what they hold. The
 * fleet serves 200 per second against a ceiling of 1000, so it rejects 80
 * percent of the traffic while running at 20 percent of the limit, and
 * every node's local metric truthfully reports that it enforced exactly
 * its assigned rate. Nothing in the system is lying and nothing in the
 * system is right.
 *
 * The fix is to allocate by measured demand rather than by headcount,
 * which is max-min fairness with the demands as caps:
 *
 *   1. Every participating node is guaranteed `floorShare`, so a node
 *      that has seen no traffic yet can still serve its first request
 *      and thereby report a demand above zero. Without the floor the
 *      allocator has a fixed point at zero: no permits means no served
 *      requests, which some implementations then read back as no demand.
 *   2. What is left over is divided equally among the nodes that want
 *      more, except that no node is given more than it asked for, and
 *      the surplus from nodes that asked for less is redivided among
 *      the rest until either every node is satisfied or the pool is dry.
 *
 * The result never sums above `limit`, gives an idle node nothing beyond
 * its floor, and gives a hot node everything the idle nodes are not using.
 */

import { FleetQuotaError, requireFinite, requireNonNegative } from './errors.js';

export interface DemandEntry {
  readonly nodeId: string;
  /** Permits per window this node believes it needs. Zero is meaningful. */
  readonly demand: number;
}

/**
 * Compute the target share for every node, in permits per window.
 *
 * This is a target, not a grant. The coordinator cannot hand a node its
 * target if another node is still holding those permits under a live
 * lease, which is why `coordinator.ts` clamps the result of this function
 * against what is actually free. Confusing the two is the mistake that
 * makes a lease based limiter exceed its own ceiling: the target sums to
 * the limit, and so does the set of leases already outstanding, so
 * granting targets without checking outstanding leases grants the ceiling
 * twice.
 */
export function fairShares(
  limit: number,
  floorShare: number,
  demands: readonly DemandEntry[],
): Map<string, number> {
  requireFinite(limit, 'limit', 'fairShares');
  requireNonNegative(floorShare, 'floorShare', 'fairShares');

  const shares = new Map<string, number>();
  if (demands.length === 0) return shares;

  const floorTotal = floorShare * demands.length;
  if (floorTotal > limit) {
    throw new FleetQuotaError(
      `A floor of ${floorShare} permits per window for each of ${demands.length} nodes needs ${floorTotal} ` +
        `permits, which is more than the fleet ceiling of ${limit}. Handing every node its floor would put the ` +
        `fleet over the limit, and silently shrinking the floor would break the guarantee that every node can ` +
        `serve at least one request. Lower floorShare, raise limit, or split the fleet into shards that each ` +
        `carry their own ceiling.`,
      'fleetTooLarge',
    );
  }

  const want = new Map<string, number>();
  for (const entry of demands) {
    if (want.has(entry.nodeId)) {
      throw new FleetQuotaError(
        `Node id ${JSON.stringify(entry.nodeId)} appears twice in the demand list passed to fairShares. ` +
          `Two entries for one node would each receive a share and the fleet total would exceed the ceiling by ` +
          `the smaller of them. Deduplicate by node id before allocating.`,
        'badRequest',
      );
    }
    requireNonNegative(entry.demand, `demand for node ${entry.nodeId}`, 'fairShares');
    shares.set(entry.nodeId, floorShare);
    want.set(entry.nodeId, Math.max(0, entry.demand - floorShare));
  }

  let pool = limit - floorTotal;
  const unsatisfied = new Set<string>();
  for (const [nodeId, residual] of want) {
    if (residual > 0) unsatisfied.add(nodeId);
  }

  // Each round either satisfies at least one node or terminates, so the
  // loop cannot run more than once per node. The bound is a guard against
  // floating point keeping a residual alive at 1e-17, not a design choice.
  for (let round = 0; round <= demands.length && unsatisfied.size > 0 && pool > 0; round++) {
    const equalCut = pool / unsatisfied.size;
    let satisfiedSomeone = false;

    for (const nodeId of [...unsatisfied]) {
      const residual = want.get(nodeId) ?? 0;
      if (residual <= equalCut) {
        shares.set(nodeId, (shares.get(nodeId) ?? 0) + residual);
        pool -= residual;
        unsatisfied.delete(nodeId);
        satisfiedSomeone = true;
      }
    }

    if (!satisfiedSomeone) {
      // Everyone still in the running wants more than an equal cut, so an
      // equal cut is the max-min fair answer and the pool is exhausted.
      for (const nodeId of unsatisfied) {
        shares.set(nodeId, (shares.get(nodeId) ?? 0) + equalCut);
      }
      pool = 0;
      unsatisfied.clear();
    }
  }

  return shares;
}

/** Sum of a share map, used by the coordinator to check its own arithmetic. */
export function totalShare(shares: ReadonlyMap<string, number>): number {
  let total = 0;
  for (const share of shares.values()) total += share;
  return total;
}
