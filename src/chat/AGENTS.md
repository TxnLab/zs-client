# Chat UI

Rules for `src/chat/`, kept out of the root `AGENTS.md`.

- **The weights badge is derived once and rendered by BOTH operator branches.**
  `OperatorWeightsSummary` (`chat/model-detail.tsx`) is built in the panel and
  passed as the `weightsBadge` prop to `OperatorPager` *and* `OperatorIdentity`,
  which render it inline on the operator line. Building it inside the pager
  instead means a model served by ONE operator displays **nothing** — no digest,
  no tier, no registry verdict — which is the common self-hosted case and the only
  one a `runtime_attested` claim can describe. Four rules keep it honest, each
  pinned by a test in `model-picker.test.tsx`:
  - **Both branches, on the operator line.** A digest is a fact about the node
    answering, not about the model, so it must NOT drift up into the
    capability-chip row, where it would sit among model-level chips (those read
    `row.defaultModelInfo`) and appear to contradict them while changing as you
    page.
  - **Signals are additive, never replacing.** Peer disagreement (`caution`) and
    runtime self-contradiction (`conflict`) are different claims — "your peers
    disagree with you" vs "your own runtime disagrees with you" — and both are
    stated alongside the tier and registry verdict. Let one overwrite another and
    the rows carrying the most evidence show the least.
  - **A real popup, never a `title`.** Four ranked tiers, a registry verdict and
    two contradiction flags do not fit in a hover string. Use the **HoverCard**,
    deliberately not a Tooltip: the content is structured, its trigger may be a
    link, and HoverCard is the popup primitive this codebase can drive in tests,
    so the evidence stays assertable. Keep `weightsTrustLabel` /
    `weightsRegistryLabel` / `weightsReasonLabel` exhaustive against the node's
    `config.WeightsTrust*` / `WeightsRegistry*` / `WeightsReason*` — an unlabelled
    value renders as no clause, so a strong tier reads as weaker than
    `operator_pinned`.
  - **The badge links to the artifact, and only when that link proves something.**
    `huggingFaceBlobUrl` needs BOTH the lean `source` and the deep-only
    `weights_registry_path`; without both, render a plain non-clickable pill. Do
    **not** fall back to the model-card URL — it shows the repo but not the hash,
    so it cannot settle the claim, and a link that looks like corroboration
    without being any is worse than none. Escape path segments individually;
    encoding the separators 404s every artifact in a subdirectory.

  Colour is `weightsToneFor`, and its three rules are the display half of SPEC
  § 3c's "never promote on a self-reported field": **emerald only for the two
  tiers where a process hashed local bytes** (`node_supervised`,
  `runtime_attested`); **amber only for contradictions**, overriding the tier, and
  NOT for `operator_pinned`, which is unverified rather than alarming and gets a
  struck shield — spending the alarm colour there blunts it where a real
  contradiction needs it; and **`weights_registry_match` never moves the tone**,
  being node-authored exactly like the tier, so letting a self-reported `matched`
  paint an operator green would reward the boldest claim. It is stated in the text
  and weighted nowhere.

  One thing that surprises people: a bare digest with no clause is AMBIGUOUS,
  because `weights_digest` rides the lean catalog list while the tier and registry
  verdict need the per-operator `?expand=digest` drill-in. So the line
  distinguishes `checking provenance…` from `provenance not reported`, fed by
  `DeepWeights.pending` — which is `isFetching`, deliberately **not** `isPending`:
  a disabled query (an unreachable operator) sits in status `'pending'` forever
  and would claim a fetch that never happens.
