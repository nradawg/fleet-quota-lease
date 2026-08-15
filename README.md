# fleet-quota-lease

Split a global rate ceiling across nodes by lease, so the fleet total stays under the limit and the nodes that actually have traffic get the permits.

Zero runtime dependencies. No timers, no sockets, no clock you did not pass in. The coordinator and the holder exchange plain objects, so the transport between them is yours.

```ts
import { QuotaCoordinator, FleetLimiter } from 'fleet-quota-lease';

// One process owns the ledger.
const coordinator = new QuotaCoordinator({
  limit: 1000,           // permits per window, fleet wide
  windowMs: 1000,
  leaseTtlMs: 5000,
  enforcement: 'safety', // required: 'safety' or 'billing'
  maxClockSkewMs: 250,   // required
  startupMode: 'fresh',  // required: 'fresh' or 'recovering'
  floorShare: 1,
});

// Every node runs one of these.
const limiter = new FleetLimiter({
  nodeId: process.env.POD_NAME!,
  windowMs: 1000,
  partition: { onUnreachable: 'shed' },  // required
});

limiter.installLease(await rpc.acquire({ nodeId, demand: limiter.demand() }));

if (limiter.tryAcquire(1).allowed) {
  await callTheRateLimitedThing();
}

if (limiter.shouldRenew()) {
  limiter.installLease(await rpc.renew(limiter.renewalRequest()));
}
```

## Dividing the limit by the node count is four lines and wrong

It is correct for exactly one traffic pattern, and that pattern does not survive a sticky balancer, a consistent hash ring, or one large customer whose session pins to one node.

Twenty nodes, a ceiling of 1000 per second, a thousand arrivals per second, and 90 percent of them landing on two nodes:

| | assigned | arrivals | served | rejected |
|---|---|---|---|---|
| hot node (x2) | 50/s | 450/s | 50/s | 400/s |
| cold node (x18) | 50/s | 5.6/s | 5.6/s | 0 |

The fleet serves 200 per second. It rejects 80 percent of its traffic while running at 20 percent of the limit, and every node's local metric truthfully reports that it enforced exactly its assigned rate. Nothing in the system is lying and nothing in the system is right.

The fix is to allocate on measured demand instead of headcount: max-min fairness with each node's demand as its own cap, plus a floor so a cold node can always serve its first request. On the same arrival stream, the simulation in `test/fleet.test.ts` converges to 499.7 and 399.7 permits per window for the two hot nodes and about 5.5 for each of the eighteen cold ones, and the fleet serves 4996 requests out of a possible 5000 across the last five windows.

## Leases fix the imbalance and invert the error

A node that stops renewing holds its slice until the lease expires, and the coordinator cannot tell a crash from a network partition. If it crashed, its permits are idle and reclaiming them early costs nothing. If it is partitioned, it is still serving on a lease it believes is valid, and reclaiming those permits puts the fleet over the ceiling by that node's share.

Three decisions follow, and this module refuses to guess at any of them.

### A target is not a grant

The allocator computes what each node should hold, and those targets sum to the ceiling. So do the leases already outstanding. Handing a node its target without checking the ledger therefore grants the ceiling twice, and the bug is easy to miss because each half is individually correct:

```
node A holds 800 of 1000 under a live lease
node B arrives wanting 500
target allocation says A should be 500 and B should be 500
B is granted 500, A keeps spending 800 until it renews
fleet runs at 1300
```

A live holder cannot be shrunk from the coordinator. It only learns of a smaller share when it renews. So a newcomer is granted the smaller of its target and what is genuinely free, and when that is below the floor the coordinator refuses with `capacityUnavailable` and a `retryAfterMs` pointing at the earliest reclaim, rather than inventing capacity. Renewal is the whole rebalancing mechanism, not a keepalive.

### An expired lease is not a free lease

A lease says "you may serve at this rate until this instant". One timestamp is not enough, because the holder and the coordinator do not share a clock.

Write the coordinator's clock as C and the holder's as N, with an unknown offset d so that N = C + d and the absolute value of d is at most `maxClockSkewMs`. The coordinator writes `expiresAt` in C. The holder compares it against N. If the holder's clock runs slow, it believes the deadline is later than it is and keeps serving for the length of the skew past the point the coordinator considers the lease dead. Reissue at `expiresAt` and the fleet runs at the ceiling plus one share for that whole interval.

So a lease carries three instants:

| field | meaning |
|---|---|
| `expiresAt` | the nominal end of the grant, in coordinator time |
| `usableUntil` | the last instant the holder may serve, skew already applied |
| `reclaimableAt` | the first instant the coordinator may reissue those permits |

Under `safety` those are pushed apart by the declared skew in both directions. The second margin looks redundant given the first and is not: the holder shrinking its own window only helps if the holder actually does it, and a holder one deploy behind, or one that checked the clock and then lost 400ms to a garbage collection pause before the request left the process, does not. The coordinator cannot verify the holder's behaviour, only bound it.

`test/fleet.test.ts` runs a partitioned node whose clock lags by exactly the declared bound, alongside the replacement that inherits its permits, and samples the combined rate every 5ms. Under `safety` the worst combined value is 100 against a ceiling of 100. Under `billing` it is 200.

### Two modes, because there is no third answer

`enforcement` is a required constructor argument.

**`safety`** protects something that breaks when exceeded: a connection pool, a partner API that bans you, a thermal budget. The reclaim instant is pushed out by the skew, overshoot is impossible, and the fleet gives up two skew widths of utilisation at every lease turnover.

**`billing`** meters something that is merely counted: a paid request quota, a spend cap with a grace band. The three instants collapse to one, utilisation never dips at a boundary, and the fleet can sit one share above the ceiling for as long as the skew. A customer served a few extra requests is a rounding error on an invoice. A customer throttled at 96 percent of what they bought is a support ticket.

There is no default, because a default would be this module deciding on your behalf which of those two failures you get.

### Demand has to be measured from attempts

The allocator divides the ceiling by reported demand, which makes the report a control signal rather than a metric. Reporting what the node served closes the loop the wrong way round:

```
node is starved  ->  serves less  ->  reports less demand  ->  is allocated less
```

The starved node converges on its floor and the allocator sees a fleet where nobody wants anything. `FleetLimiter` records every attempt inside `tryAcquire`, including the rejected ones, which is what makes the signal say "I need more" instead of "I am fine". The estimator is an exponentially weighted rate rather than a counter over a tumbling window, because a tumbling counter reports zero for a fraction of every window and the node's permits get handed away during that gap.

### The bucket is never refilled by a renewal

Reinstalling a lease carries the spent tokens across and clamps them to the new capacity. Resetting the bucket instead is the cheapest way to break the ceiling: renew four times per window, refill on each one, and the node spends four windows worth of permits per window while the coordinator's ledger reports the fleet comfortably inside the limit the whole time. There is a test that runs both side by side.

Buckets also start empty rather than full. Twenty nodes each starting with a full window of burst is one extra ceiling's worth of permits emitted at the same instant.

### A restarted coordinator has an empty ledger, and an empty ledger means nothing

It looks exactly like an idle fleet. Granting from it hands out permits that the previous incarnation already gave to nodes which are still spending them. `startupMode` is required for the same reason `enforcement` is: only the operator knows which one it is. `'recovering'` declines to grant until the longest lease the dead incarnation could have issued has expired and been reclaimed, and says so with a `retryAfterMs`.

### What a node does when the coordinator is unreachable

Keeping the lease risks the fleet exceeding the ceiling, because the coordinator may have reclaimed the share and given it to a node that can still reach it. Shedding guarantees the ceiling holds and throws away requests during exactly the incident where throwing away requests hurts most. Neither is right for both a billing quota and a safety limit.

So `partition` is required, `coast` requires an explicit rate and an explicit duration, and the node will tell you what your choice costs:

```ts
limiter.worstCaseOvershoot();
// { sharePerWindow: 100, forMs: 900 }
```

Only the part of the coast window that runs past `reclaimableAt` counts. Before that instant nobody else has those permits, so spending them is not overshoot, it is using the grant. Under `safety` a coast window shorter than two skew widths reports zero.

The coast window is measured from `usableUntil`, not from the moment the outage was noticed. A node whose renewals fail silently might not find out for a full lease period, and starting the clock at the discovery would let it coast well past the point its permits were reissued.

## Known limitations

**The coordinator is one process and this module does not replicate it.** The ledger is in memory. Run two and you have two ceilings, and the fleet total is their sum. Putting it behind a single-writer store or a leader election is your problem, and it is the harder half of the system.

**Restart recovery is a wait, not a log.** A coordinator started as `'recovering'` sits out one lease lifetime plus the skew. Persisting the ledger would let it resume immediately, and nothing here does that.

**Each node may burst up to one window of its share.** The long run rate is strictly bounded by the ceiling, and the whole-fleet simulation asserts it. A single sliding window is not: a fleet with full buckets can emit up to twice the ceiling across one window boundary before settling. There is no burst parameter to tune this down.

**Demand lags by about one half life.** A node going from idle to saturated is held near its old share for a renewal or two. Setting `demandHalfLifeMs` short makes the allocator responsive and noisy, long makes it stable and slow, and there is no setting that is both.

**Nodes are trusted.** Demand is self reported and the allocator believes it. A node that overstates its demand gets a larger share at the expense of honest ones. There is no priority, no weighting, and no tenant model.

**Shares are real numbers, not integer counts.** A share of 5.5625 permits per window is meaningful to a token bucket and is not a number of requests. If you need integer accounting, round at the call site and expect the rounding to cost you a little utilisation.

**`windowMs` is a rate denominator, not a reset boundary.** Nothing here aligns to a wall clock window or resets a counter, so behaviour at a provider's fixed window boundary will not match a provider's own fixed window quota.

## Test

```bash
npm install
npm test   # 111 tests: allocation under imbalance, reclaim under clock skew,
           # lease fencing, partition policy, restart recovery, whole fleet simulation
```

## License

MIT
