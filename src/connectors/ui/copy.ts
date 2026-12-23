// Connector copy shared by Settings, the + menu and the thread's cards.

import type { PassthroughBasis } from '../../operators/tee-attestation.ts'

// Chrome's own prompt says "View and edit files" although only read access is
// ever requested, so the app says what it actually does, next to the action.
export const FOLDER_READ_ONLY_COPY = 'Read-only. ZeroSignal never changes your files.'

// "Allow on every visit" is the answer in Chrome's three-way prompt that
// survives a browser restart; the others lapse and bring this state back.
export const FOLDER_RECONNECT_STEER_COPY =
  'Chrome will ask again. Choose “Allow on every visit” so access lasts after a restart.'

// The attested-nodes mode ("Private connectors" internally), in the product's
// TEE terms. One
// place, because Settings, the + menu and the refusal card must say the same
// rule the same way.
export const ATTESTED_MODE_COPY = {
  switchLabel: 'Only use attested nodes for connectors',
  noNodeOff: 'No attested node can run connectors right now.',
  noNodeOnTitle: 'No attested node can run connectors right now',
  noNodeOnDetail:
    'Connectors are paused while this is on. They resume when an attested node is available.',
  // "Doesn't qualify", not "isn't attested": an attested node fails the rule
  // too when it forwards to a provider the rule doesn't admit.
  menuOtherNode:
    "Connectors are set to attested nodes only, and this model's node doesn't qualify.",
  menuNoNode:
    'Connectors are set to attested nodes only, and no attested node can run them right now.',
  refusalTitle: 'This chat can only continue on an attested node.',
  refusalOtherNode:
    "It used connectors, which are set to attested nodes only, and this node doesn't qualify.",
  refusalPending:
    "It used connectors, which are set to attested nodes only, and this node's key hasn't been checked yet.",
  // "That can run connectors": a node serving only image models can qualify
  // and still not be one the chat could move to.
  refusalNoNode:
    'It used connectors, which are set to attested nodes only, and no node that can run connectors qualifies right now.',
  // After whichever reason above. A turn can be refused between rounds, once
  // it has paid for the round that ran a lookup.
  refusalUncharged: 'Nothing was sent or charged.',
  refusalNoMoreCharged: 'Nothing more was sent or charged.',
  refusalTryAgain: 'Try again in a moment.',
  // The review card on a passthrough attempt. The host comes only from an
  // attested posture (tee-attestation.ts, attestedUpstreamHost).
  // The reason is the evidence the gate admitted the host on, and none for a
  // host without a route, rather than a reason it didn't rely on.
  reviewPassthrough: (host: string, basis: PassthroughBasis | null) =>
    basis === 'appraised'
      ? `Goes to ${host} through an attested node. The operator can't read it; the node checked the provider's enclave before sending.`
      : basis === 'model-enclave'
        ? `Goes encrypted through ${host} to the enclave that runs the model. The operator can't read it; the node checked that enclave before sending.`
        : basis === 'zero-retention'
          ? `Goes to ${host} through an attested node. The operator can't read it; the provider confirms zero data retention.`
          : `Goes to ${host} through an attested node. The operator can't read it.`,
} as const
