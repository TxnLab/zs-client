## What and why

<!-- What changes for a user or a maintainer, and why. Link an issue if there is one. -->

## How it was tested

<!-- The checks you ran (`scripts/check.sh && pnpm run build`), and anything you tried in a browser. -->

## Risk

<!-- Tick what this touches, so review looks there first. See REVIEW.md. -->

- [ ] Money: funding, payments, Connect, the spend estimates
- [ ] Privacy: the relay hop, what leaves the browser
- [ ] Trust: the TEE gates, routing to a node
- [ ] Signing: passkeys, the session worker, what it signs
- [ ] SDK drift: payer-turn behavior changed here instead of in `TxnLab/zerosignal`
- [ ] None of these
