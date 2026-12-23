/*
 * Copyright (c) 2026. TxnLab Inc.
 * SPDX-License-Identifier: Apache-2.0
 */

import type { MeasurementChecks, Measurements, Verdict } from '@txnlab/zerosignal/tee'
import type { TEEPosture } from '@txnlab/zs-proto/attest'

/** The fields a test sets on a TEE verdict, flattened out of `detail`. */
export interface TeeVerdictFixture {
  pass?: boolean
  failureTag?: string
  verifierId?: string
  attestedAt?: number
  attestedModelIds?: string[]
  checks?: Partial<MeasurementChecks>
  measurements?: Measurements
  posture?: TEEPosture
  composeViolations?: string[]
  tcbStatus?: string
  upstreamAppraised?: true
  upstreamCarveOuts?: string[]
  sealedToModelEnclaves?: true
}

/**
 * An SDK verdict for a test. The default is the attested case: a passing
 * dstack verdict whose guest image and compose release both checked, so a
 * test that wants anything less says which part. A failing one carries no
 * measurement checks unless the test sets them, as the SDK's does not.
 */
export function teeVerdict(over: TeeVerdictFixture = {}): Verdict {
  const pass = over.pass ?? true
  return {
    pass,
    failureTag: over.failureTag ?? (pass ? '' : 'measurement_mismatch'),
    verifierId: over.verifierId ?? 'dstack-tdx',
    attestedAt: over.attestedAt ?? 0,
    ...(over.attestedModelIds !== undefined && { attestedModelIds: over.attestedModelIds }),
    ...(over.upstreamAppraised !== undefined && { upstreamAppraised: over.upstreamAppraised }),
    ...(over.upstreamCarveOuts !== undefined && { upstreamCarveOuts: over.upstreamCarveOuts }),
    ...(over.sealedToModelEnclaves !== undefined && {
      sealedToModelEnclaves: over.sealedToModelEnclaves,
    }),
    detail: {
      ...((pass || over.checks !== undefined) && {
        measurementChecks: {
          osImage: true,
          composeRelease: true,
          composeHash: false,
          ...over.checks,
        },
      }),
      ...(over.measurements !== undefined && { measurements: over.measurements }),
      ...(over.posture !== undefined && { posture: over.posture }),
      ...(over.composeViolations !== undefined && { composeViolations: over.composeViolations }),
      ...(over.tcbStatus !== undefined && { tcbStatus: over.tcbStatus }),
    },
  }
}
