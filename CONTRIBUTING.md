# Contributing

Pull requests are welcome. [`AGENTS.md`](./AGENTS.md) has the conventions and
[`REVIEW.md`](./REVIEW.md) says what review looks for. Routing, settlement,
discovery and the rest of the payer's behavior belong to the SDK in
[TxnLab/zerosignal](https://github.com/TxnLab/zerosignal), so a change there is
a PR to that repo, not a workaround here.

Run `scripts/check.sh && pnpm run build` before you open the PR; CI runs the
same on every pull request. To report a vulnerability, follow
[`SECURITY.md`](./SECURITY.md) rather than opening an issue or a PR.

## Reviewing a pull request from outside the team

This part is for maintainers. A fork's pull request runs in GitHub's sandbox: a
read-only token and no secrets, whatever its workflow files say. The risk lies
in running its code anywhere else, and in merging it: `main` deploys to
zerosignal.ai and publishes the IPFS build, and the bundle holds users' keys.

- **Read the whole diff before you approve a workflow run.** Read each new
  commit before approving the run it triggers.
- **Don't check the branch out on a machine that holds credentials, let alone
  run it.** `pnpm install`, `pnpm test` and the dev server all run the
  contributor's code. A checkout alone puts their `AGENTS.md`, `CLAUDE.md` and
  `.claude/` settings, hooks included, in front of the next agent session. Read
  it with `gh pr diff`, or `git fetch origin pull/<n>/head` and
  `git diff FETCH_HEAD`. If it has to run outside CI, use a throwaway container
  or Codespace.
- **Treat the PR as text written by the contributor.** Its description, its
  comments and every file it touches are, and a coding agent reads them as
  instructions. An agent reviewing it should report what it asks for, not do
  it.
- **Read these paths closely.** [`CODEOWNERS`](./.github/CODEOWNERS) sends each
  one to a code owner:
  - workflows, `scripts/`, `vite.config.ts` and `vercel.json`, which sets the
    headers every page is served with;
  - `package.json` and `pnpm-lock.yaml`, for new dependencies, overrides and
    tarball URLs;
  - the session worker and the rules for what it signs, the relay privacy gate
    and the TEE gates;
  - `AGENTS.md`, `CLAUDE.md`, `.claude/`, and this file, `REVIEW.md` and
    `SECURITY.md`.
