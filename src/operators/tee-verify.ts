/*
 * Copyright (c) 2026. TxnLab Inc.
 * SPDX-License-Identifier: Apache-2.0
 */

// The TEE evidence verifier this tab runs: the SDK's `BundleVerifier`, built
// as `defaultVerifier()` builds it except that its references take the dev
// additions from `tee-allowlist.ts`. Every check, the Intel chain step and the
// collateral cache are the SDK's, so the browser and zs-proxy reach the same
// verdict on the same evidence.
//
// `discovery.ts` reaches this module through a dynamic `import()`, so the SDK's
// verifier and proto's attest module load only once a node advertises a TEE.

import { consoleLogger, discardLogger, type Logger } from '@txnlab/zerosignal'
import {
  BundleVerifier,
  carriedChainVerifier,
  pccsChainVerifier,
  type Node,
  type Verdict,
} from '@txnlab/zerosignal/tee'
import { nodeReleasePolicy } from '@txnlab/zs-proto/attest'
import type { TEEAdvertisement, TEEEvidenceBundle } from '@txnlab/zs-proto/inject'

import { composePolicyForBundle, trustedOSImageDigests } from './tee-allowlist.ts'

/** Warnings only: the SDK says there why a node was refused or why the PCCS
 *  could not be reached, which is a payer's only view of a badge's cause. */
const TEE_LOGGER: Logger = { ...discardLogger, warn: consoleLogger('[zs/tee]').warn }

export interface TeeVerifierOptions {
  /** Dev-laptop pipelines only (`scripts/tee-inspect.ts`). The app leaves it
   *  false: a stub bundle carries no quote, so accepting one would let a dev
   *  fixture satisfy `require_tee`. */
  allowStub?: boolean
  /** Overrides the SDK's default PCCS mirror. */
  pccsUrl?: string
  log?: Logger
}

/** A verifier with this build's references, as `defaultVerifier()` wires one. */
export function buildTeeVerifier(opts: TeeVerifierOptions = {}): BundleVerifier {
  const now = Date.now
  return new BundleVerifier({
    trustedOSImages: trustedOSImageDigests(),
    composePolicy: composePolicyForBundle(),
    // A verifier without this ignores release records, so every node on a
    // release newer than this build's SDK would read as unattested.
    releases: nodeReleasePolicy(),
    verifyChain: pccsChainVerifier({
      now,
      ...(opts.pccsUrl !== undefined && { pccsUrl: opts.pccsUrl }),
    }),
    verifyChainCarried: carriedChainVerifier({ now }),
    allowStub: opts.allowStub === true,
    log: opts.log ?? TEE_LOGGER,
    now,
  })
}

/**
 * One per tab, because the Intel collateral cache lives in the verifier: a new
 * one starts cold and, during a PCCS outage, would judge every node on the
 * collateral the node carried rather than on documents we fetched ourselves.
 */
let shared: BundleVerifier | undefined

/** Verify one bundle with this tab's verifier. */
export function verifyTeeEvidence(
  advertised: TEEAdvertisement,
  bundle: TEEEvidenceBundle,
  node: Node,
  signal?: AbortSignal,
): Promise<Verdict> {
  shared ??= buildTeeVerifier()
  return shared.verify(advertised, bundle, node, signal)
}

/** Drop the tab's verifier, so the next call builds one from the current env. */
export function __resetTeeVerifierForTests(): void {
  shared = undefined
}
