/**
 * The tab's routing stores, handed to the SDK Client as Config.stores so the
 * client's own paths and the SDK's dispatch read and write one set of
 * signals. The affinity stores stay the SDK's defaults: the client keeps no
 * continuation state of its own.
 */

import type { Stores } from '@txnlab/zerosignal'

import { nodeExclusionStore } from './excluded-nodes.ts'
import { relayLatencyStore } from './latency-store.ts'
import { relayReputationStore } from './relay-reputation.ts'
import { targetBackoffStore } from './target-backoff.ts'

export function zsRoutingStores(): Required<
  Pick<Stores, 'relayLatency' | 'relayReputation' | 'targetBackoff' | 'nodeExclusions'>
> {
  return {
    relayLatency: relayLatencyStore(),
    relayReputation: relayReputationStore(),
    targetBackoff: targetBackoffStore(),
    nodeExclusions: nodeExclusionStore(),
  }
}
