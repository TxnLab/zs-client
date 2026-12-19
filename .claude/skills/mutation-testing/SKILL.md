---
name: mutation-testing
description: Mutation-test a zs-client diff in a class where green tests are not evidence (money, crypto, a security or TEE gate, a guard or boundary, a retry budget or state machine, a Go mirror). Use only after review, and only once the user says yes.
---

# Mutation testing a zs-client change

Mutate the production code a diff touches and check that some test fails for
each mutation. A mutation no test notices is a survivor: either a real defect
(DEFECT) or behavior no test pins (UNPINNED).

**Run this only after an independent review, and ask the user first.** It is warranted when the review returned a **Critical**, or when the diff touches a class where a green suite is not evidence: money / settlement / pricing, envelope crypto / AAD / canonical bytes, a security or provenance gate, an added guard or boundary comparison, a retry budget or state machine, or logic mirrored across Go↔TS. Say what it would target and **wait for a yes**; never start it on your own judgment. Run it as a fresh subagent and hand it *only the diff* — the author already tested the failure modes they imagined, so a checker that inherits that reasoning re-tests the same ones. Green tests are not evidence the tests test anything; a surviving mutation is. A clean review is not a reason to skip the ask — review asks *is this code wrong*, mutation asks *would the tests notice if it became wrong*. Money, settlement, crypto and routing-store logic lives in the SDK, so mutation work on those targets `proto/`, not this repo. The classes this repo still owns:
- the client's Go mirrors, highest risk first: the relay privacy gate (`relay-decision.ts`);
- the TEE gates around the SDK's verifier: the dev-override append (`tee-allowlist.ts`), the view over the registry's verdicts and its display grace (`tee-attestation.ts`), the connector seal gate (`src/connectors/seal-gate.ts`) and the pre-turn re-check it trusts (`src/operators/tee-recheck.ts`);
- the failover sweep (`dispatch-candidates.ts`, `listeners.ts`, `dispatch-failure.ts`);
- the spend estimates (`src/chat/max-spend.ts`, `src/funding/zs-spend-guard.ts`);
- its own guards, the TEE predicates and the low-balance gate among them.

**Once it is running, run rounds only while the survivor count FALLS.** "Until a round comes back clean" does not terminate — the round that closes the first round's survivors routinely opens new ones in the tests just added, so the loop can feed itself indefinitely. Stop on the first of: a round with no DEFECT and no UNPINNED; a count that is flat or rising (you are auditing your own test code, or the change is really two changes); or three rounds, hard cap. Re-scope each round to the *production* diff, not the grown one.

**Run the mutation loop in three tiers, not one.** The middle tier is where a run is won or lost:

1. `pnpm vitest run <the test file that owns the code>` — sub-second, for the first look.
2. `pnpm run test:related <the mutated SOURCE file>` — the suites that transitively import it, derived from the module graph rather than guessed. Roughly 10s. **Do this before calling anything a survivor:** a hand-picked list of directories misses the test in an unrelated folder that happens to import the file, and scores a killed mutation as a survivor. It is `vitest related --run --silent --reporter=dot`, so there is no console spam to grep past.
3. `pnpm run test` — once, at the end.
