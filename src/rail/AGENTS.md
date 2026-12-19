# The Solana rail

Rules for the Solana rail (`src/rail/` and the Solana paths in `src/funding/`
and `src/auth/`), kept out of the root `AGENTS.md`.

- `VITE_ZS_SOLANA=1` — offers the Solana rail (`src/rail/`) as an opt-in: every
  passkey pays on Algorand until it switches in Settings → Account, or signs
  up by an invite link (`?try=solana-devnet` on any app route, taken by the
  root route's `beforeLoad` before a redirect drops the query, and adopted
  only by the passkey "Create new account" makes within the hour; any other
  unlock spends it unadopted, since on mainnet no existing passkey has chosen
  a rail and it would otherwise move a real-USDC account). Solana pays on
  devnet beside Algorand mainnet or testnet, and on localnet beside localnet;
  Solana has no mainnet preset, so on zerosignal.ai it is test money and is
  labelled so. Both accounts derive from the passkey's one PRF output, so the
  exported phrase recovers both. The Algorand account is set up
  (`ensureSessionFunded`) at unlock for every passkey not on Solana (an invite
  is adopted first, so an invited sign-up never gets one), or by the switch
  back from Solana (`provisionAlgorand`), never by a reload or another tab's
  unlock. Each turn records the rail it paid on (`MessageModelAttribution.rail`),
  so its cost line adds that rail's protocol fee. On Solana the composer also
  blocks a paid send the SDK's checks say can't open a ticket, no SOL for the
  rent pool above all (`useSolanaSendBlock`). On Solana the tab's discovery reads the
  `zs_escrow` program, the SDK Client pays with the worker's Solana key, and the
  balance is the Solana account's USDC (`src/funding/solana-balances.ts`), all
  of it spendable: the Algorand reserve is the ALGO auto-swap's fuel, and Solana
  has no auto-swap. The Algorand funding surfaces (the onboarding walkthrough,
  Balance & funds, the auto-swap, the free quota) stay off; Balance & funds is
  `SolanaFundsModal` there: the USDC, the SOL and the ticket rent pool, the
  address to send to, and a warning when the SDK's Solana doctor checks
  (`solanaDoctorChecks`, over readings `src/funding/solana-funding.ts` gathers)
  say a paid message can't open. Unset, the build is Algorand-only and the
  Settings switch never appears.
- `VITE_ZS_SOLANA_RPC` — optional Solana RPC endpoint for that rail, in place of
  the cluster preset's public one. Browser-public: a paid endpoint's key in the
  URL ships in the bundle.
