# ZeroSignal Connect

Rules for `src/connect/`, which the root `AGENTS.md` keeps out of every
session. Each rule below has a test; read it before you change the code it
names.

- `VITE_ZS_CONNECT=1` — turns on ZeroSignal Connect (`src/connect/`): the
  `/connect` popup, which an app on another origin opens from a click to get
  its own Ed25519 key for that origin (a "card"), posted back to
  `window.opener` after a fresh UV assertion scoped to the session's passkey,
  or, when the user just signed in or unlocked in the popup itself, after that
  ceremony instead: one prompt per connect. An unlock in another tab never
  counts. A signed-out popup signs in in place rather than via `/login`, which
  would land on `/chat`. The route is `notFound()` without the flag, the page
  loads behind the literal, and the worker answers `connectSeed`,
  `connectKeys` and `connectSign` with `unknown-message`. `pnpm run
  verify:connect-dce` fails a build without the flag that carries any of its
  marker strings, the worker chunk included; CI runs it. Production sets it, with `VITE_ZS_CONNECT_ORIGINS=*`; the IPFS build never
  does, since `.github/workflows/ipfs.yml` passes an explicit env list.
  Approve funds
  the card from the user's Algorand account before it hands the key over: the
  user picks the USDC the card should hold, and one atomic group sets the card
  up (USDC opt-in, escrow opt-in, a pool for the SDK's `CONNECT_TICKET_SLOTS`
  tickets, the count `CONNECT_CLIENT_CONFIG` sizes the app's Client for) and
  sends the difference.
  The app holds the card's key, so it controls all of it, the setup deposit
  included. Settings → App accounts lists the apps this device has connected
  and switches one off: the app's key stops working, what is in its account
  comes back, and the next connect from that origin gets a new card. A live
  row there also has Top up, which adds USDC to the app's card without the
  popup. `pnpm run connect:revoke <origin>` (dev only, recovery
  phrase on stdin) runs the same switch-off from the phrase alone, for a card
  no browser can reach; `--dry-run` simulates and sends nothing, and an
  explicit `--generation` is refused unless the walk would act on it. What holds it
  together, each with a test:
  - the card key's HKDF salt keeps `derive(info)` from reaching it;
  - **the revocation record is a tombstone in the escrow, never the card.**
    The key is derived per (origin, generation); the live generation is the
    lowest whose tombstone key (`src/connect/tombstone.ts`, its own salt,
    never handed out) has no tombstone (`src/connect/generation.ts`,
    `readTombstones` in `src/connect/chain.ts`). A tombstone is an empty box
    in the escrow app, named `r` and that key, which the contract writes only
    for a `setTombstone` call that key sent, and never deletes. The app holds
    the card key, so anything written on the card, a rekey included, can be
    undone by whoever held it. The tombstone account need never exist on
    chain: its one call pays no fee, so it holds nothing. The read is a
    simulate of `hasTombstone`, never a box GET, whose 404 for "absent" a
    gateway's error can imitate; a read that fails or does not decode must
    throw, never count as absent. **The record lives in the one escrow app the
    build names** (`VITE_ZS_ESCROW_APP_ID`): an escrow redeployed under a new
    id holds none of them, and every revoked key would read as live there.
    **Connect needs an escrow, and a pinned `@txnlab/zerosignal`, that have
    the tombstone methods**: without them every Connect read throws, the
    popup's included, and there is no fallback.
    Changing either derivation strands funds or un-revokes keys;
  - the key handed out must be the card the walk read (`approve.ts`): the
    worker derives from whichever account is loaded when asked, and another
    tab can change that mid-walk;
  - **the fund group is planned from the card's state on chain**
    (`src/connect/fund-plan.ts`, pure) and holds only the legs that state
    lacks, so a retry or a reconnect sends nothing twice. The pool is sized by
    the SDK's `planMbrDeposit`. Every group has a leg the card must sign, so
    money cannot land on a card rekeyed since it was read, and a lease on
    main's fee leg, so two groups for one card cannot both land. That leg
    proves only the rekey: a card whose tombstone is written while its own
    key still signs (switched off but not yet rekeyed, or swept and closed)
    passes it, and only the tombstone read keeps money off it;
  - what leaves the user's account is shown before Approve, or before Top up,
    and is a ceiling when it is pressed (`runFunding` in
    `src/connect/fund.ts`): the app can take its card's setup apart between
    connects, and each approval or top-up then pays for it again. USDC out, a
    setup swap's included, never dips into the emergency reserve
    (`src/connect/allowance.ts`);
  - **a Settings top-up is for the row's card and no other**
    (`src/connect/top-up.ts`, `src/connect/top-up-store.ts`). It runs the
    popup's funding path with a `pin` on `fundChainDeps`: the read throws
    `PinnedCardError` unless the node setting is for the row's network, the
    origin's live generation and card are the row's, and the card reads as
    live, so a
    row that is switched off, held, foreign, closed or unread is never signed
    for. The network is the build's (`VITE_ALGOD_NETWORK`), and the node
    setting changes only which node is asked, so the pin's network cannot
    differ from the read's today; it is in the pin so the rule holds if the
    network ever becomes a setting, since a card's address is the same on
    every network and the ceiling is bare amounts. The check sits after the
    tombstone re-read, inside the lock, and `record` and `send` refuse any
    other card. The run is started with the arguments the dialog's own read
    used, never the section's current render: the session's account can
    change in another tab under an open dialog. It adds an
    amount (`runFundingAdding`), where the popup sets
    a target: the target is taken from each read under the lock, so the USDC
    sent is what the user typed whatever the app spent meanwhile. A second
    top-up therefore adds again, and what stops one after an unconfirmed send
    is the floor below: the row offers nothing until it is read past the
    rounds that send could land in. It hands no key out, so it asks for no
    passkey, and it must never reach `./approve`, `./handoff` or
    `connectSeed`. An origin off `VITE_ZS_CONNECT_ORIGINS` gets no top-up,
    in the row and again in `runTopUp`; switching it off still works;
  - **a Web Lock named for the account** (`src/connect/op-lock.ts`) is held
    across an approval or a top-up, and the autoswap tick runs under it or
    not at all.
    The popup is another tab, so `suspendAutoswap` cannot reach its watcher;
    without the lock the chat tab sells the ALGO an approval just bought. Off
    mainnet the swap is a stand-in, so an account short of ALGO gets
    `needs-algo` and the router is never called;
  - a swap that throws has not necessarily failed: the router's wait for
    confirmation can fail by itself after the swap is sent. Giving up at the
    throw releases the lock, and the chat tab sells the ALGO back. So
    Connect's swap is signed valid for ten rounds past its first, not 1,000
    (`validRounds` in `convertUsdcToAlgo` caps the user's own leg, and a
    group lands whole or not at all), and reports its ids once signed, before
    the send. If nothing was signed, nothing was sent. Otherwise `runFunding`
    keeps the lock and reads the block of every round the swap was valid for
    (`src/connect/swap-watch.ts`): a block that lists an id is the swap, and
    every block read without one means it can never land. **Blocks, never
    algod's pending lookup:** the public algod is load-balanced, and a node
    that is behind answers "not found" for a swap that has confirmed. The
    autoswap passes neither option, and its swap is as the router built it;
  - **a card is recorded on the device, and its note sealed, before anything
    is signed** (`record` in `runFunding`): at once when the card already
    exists on chain, otherwise just before the setup swap or the group. A
    crash then cannot leave a funded card that no list shows, and the record
    cannot fail after a swap is signed. A first approval refused at its
    checks writes nothing; one whose swap or send then fails leaves a row for
    an empty card, which Settings does not list;
  - **the device's list is a pointer, never the record.** `zs-connect-<cred>`
    (`src/connect/app-store.ts`) holds one sealed row per card under
    `derive('dek.connect')`, keyed in the clear by network and card address
    (both public on chain) with the origin inside. Which generation is live
    and what state a card is in always come from chain. The Settings list
    (`src/connect/app-rows.ts`) uses only the checked reads in
    `src/connect/chain.ts`, hides a row only when reads that succeeded say its
    card is empty (revoked or not) and nothing happened to it since Settings
    opened, and never deletes one. A failed read is not a reason to hide a
    row: it is drawn with the error. The one exception is a card this device
    last read as switched off and empty (`src/connect/off-empty-cards.ts`,
    `localStorage`), which is counted in one line under the list, so a device
    with a long history does not draw an error row per dead card offline. Only
    `off-empty` is remembered, never a card that is empty and not switched
    off: an approval can fund that one again. The list is a hint about what to
    draw: no read is skipped for it, the empty state never comes from it, and
    the account-move check never reads it. A row is not
    drawn before its first read lands, since most records are of cards long
    switched off and each would
    flash and vanish; while any first read is out the section says it is
    still reading, so a list that is not yet whole never looks whole. A
    Switch off or Top up dialog stays open only while the section's account
    is the one it was opened on (another tab can change it), and its network,
    which no setting can change today. A row's state is `revokeRowState`
    (`src/connect/revoke-plan.ts`) over the snapshot a switch-off plans from,
    so the row and the run cannot disagree;
  - **switching an app off is two groups, and the record never waits on the
    app** (`runRevoke` in `src/connect/revoke.ts`, planned from chain by
    `src/connect/revoke-plan.ts`). The kill pays the escrow what the
    tombstone's box locks (`mbrForTombstone()`, 15,700 µALGO, read from the
    contract beside the tombstone; it never comes back, since nothing deletes
    the box), has the tombstone key call `setTombstone` and, in the same
    group, rekeys the card to the user's account. The app holds the card's key
    until that leg lands and can make any group holding it fail, so a kill
    that is refused or expires is sent again as the tombstone's legs alone,
    whatever the card then looks like, and the card is rekeyed in a group of
    its own afterwards. No two kill groups can both land, so no lease is
    needed: each holds a `setTombstone`, which the contract refuses a second
    time, or the card's rekey, signed by a key that group de-authorises. The
    record's leg touches nothing in the escrow that the app can change: only
    its own box, which only the tombstone key can write;
  - **the sweep sends only to the user's account, and never closes the USDC
    holding with a ticket open.** Every leg is the card's, signed by the
    user's account as its auth-addr. With no ticket open: `closeDeposit`, the
    USDC closed out, the ALGO closed out, in that order (the ledger checks a
    minimum balance after each transaction and refuses to close an account
    that still holds an opt-in). With one open: a plain USDC transfer and
    nothing else, since the escrow refunds a ticket to its payer's holding or,
    when there is none, to its treasury for good; the row then offers "Get the
    rest back" once the ticket has settled. Nothing here runs by itself;
  - **the worker signs as a tombstone key only that key's `setTombstone`
    call** (`src/connect/tombstone-rule.ts`, `connectSign` with `key:
    'tombstone'`): bytes identical to the canonical encoding of a plain call
    to this build's escrow app, with the one selector, the key's own box and
    the SDK's four empty box references after it, and no fee, rekey, note,
    lease or other reference. An SDK release that changes that number needs
    this rule changed with it, or no app can be switched off. The app id is the
    worker's own, never the message's, and so is the genesis hash on a network
    that has a fixed one. A tombstone cannot be undone, so a stray signature
    could only revoke early; the rule keeps the key to that one call. The
    worker has no algosdk, so the rule re-encodes the transaction and compares
    bytes. It stays hand-built on purpose, as the worker's own guard, and its
    test builds the call with the SDK's `addSetTombstone`, so the rule accepts
    exactly what the app sends;
  - **Connect builds no escrow call by hand.** The pool deposit,
    `closeDeposit` and `setTombstone` legs are the SDK's `addDepositMbr`,
    `addCloseDeposit` and `addSetTombstone`, added to Connect's own groups
    beside its own legs, and the tombstone read is the SDK's `readTombstones`.
    The method signatures, the tombstone box name and the read budget (the
    empty box references that pad every call to five, or algod refuses the
    group with "read budget exceeded") are therefore the SDK's, and a change
    to any of them arrives with a pin bump. The builders set no fee and take
    the caller's params whole, so the groups' fee legs and validity windows
    are still Connect's. `readTombstones` in `src/connect/chain.ts` is a
    wrapper that keeps three things the callers rely on: the backdated
    params, every failure rethrown as `ConnectChainReadError`, and its own
    deadline. **The deadline must stay**: the SDK sets its timeout as an
    abort signal on the request, and the app's usual algod client (algokit's)
    drops request options, so through it that signal never reaches fetch;
  - **every group Connect itself sends goes through `sendAndConfirm`**
    (`src/connect/send-group.ts`), the fund group included; the setup swap is
    the router's to send, and shares only the watch. A group algod refuses
    outright has failed; after that, only the blocks of its valid rounds say
    it never landed (`src/connect/group-watch.ts`). The submit goes through
    `getAlgodClientNoRetry()` (`src/algorand/algod.ts`), never the app's usual
    client: that one resends a submit that fails on some statuses, and a
    refusal would then answer a later attempt while an earlier one could still
    land. A run that stops after one of its groups confirmed throws
    `RevokeInterruptedError`; "nothing was sent" is said only before that. A
    node reporting a minimum fee above ten times the protocol's is refused
    (`MAX_MIN_FEE_MICROALGOS`), so a bad node setting cannot burn the
    account's ALGO in fees;
  - **a read after a revoke must not come from a node that is behind.** The
    round a group confirmed in (or its last valid round, when undecided) is
    kept per network and account (`src/connect/revoke-floor.ts`,
    `localStorage`), and the run, the Settings rows and the popup read at or
    past it. A top-up's group raises the same floor, so the row read after it
    shows the new balance; the popup's fund group does not. It lasts five
    minutes: a node is behind by a round or two, and a
    floor no node reaches must not block every read for good. The popup also
    re-reads the live generation's tombstone at or past the card's round
    (`readSnapshot` in `src/connect/fund-chain.ts`): a swept
    card is closed, which hands its address back to the app's key, and a stale
    "not revoked" beside it would fund a revoked card;
  - **an account move is held back while a card is unsettled**
    (`src/connect/move-gate.ts`, reached only by a literal-flag dynamic
    import): a move mints a new root key, and only the old one can switch a
    card off or sweep it. Checked at Settings → Account → "Move to a new
    account" and again at the `/migrate` preview, where the old key is in the
    worker's auxiliary slot. A row that cannot be read blocks too, and so does
    one whose keys could not be derived: only the worker's own refusal says a
    card is not this account's. `/recover` is not gated, a known limit: that
    flow has only the phrase, and nothing here signs as a card from one;
  - **the funding note's shape is permanent** (`src/connect/fund-note.ts`).
    The fee leg of every fund group carries the app's origin and generation,
    sealed under `derive('dek.connect.note')`, so a later build can restore
    the list from an indexer: 320 bytes of padded plaintext, 574 sealed, the
    AAD naming the card, the stanza tag `aad:zs`. It is per-user ciphertext
    on a public chain, so a change is a new version beside the old, never an
    edit. A restore must still check that the origin and generation derive
    the card the note was sent to;
  - the worker signs as a card only bytes tagged `TX` (`connectSign`), and
    re-checks the origin policy itself before `connectSeed` hands a key out.
    `connectSign` and `connectKeys` skip that check on purpose: revoking a
    delisted app's card still needs both. `connectKeys` alone answers for the
    auxiliary slot too (public keys only), for the account-move check;
  - **the handoff's wire is the SDK's** (`@txnlab/zerosignal/connect`, which
    the app's `connect()` reads too): the version, the message type, the
    reply's shape and the query's patterns. `src/connect/handoff.ts` keeps
    what is this site's: the origin rules and what a request is refused for.
    A request may name the network the app expects, and one that names
    another than the build's is refused before anything is read or funded
    (`wrong-network`). `connect()` refuses a reply from another network than
    the one the app named too, but only after the user has paid for the
    account, so the popup's check is the one that protects the money. No name
    means the build's, and `connect()` then takes whichever it is told;
  - the page refuses to run inside a frame, where the embedding page could
    cover Approve. `vercel.json` also sends an enforced `frame-ancestors
    'none'` on every path, `/connect` included, so the browser never loads
    it there; the app's full policy is report-only and enforces nothing;
  - the site sends no `Cross-Origin-Opener-Policy`, which would null
    `window.opener`. That test reads only this repo's `vercel.json`: served
    from zerosignal.ai, `/connect` also takes `zs-website`'s headers,
    and that repo's `vercel-config.test.ts` holds the same rule there.
- `VITE_ZS_CONNECT_ORIGINS` — which app origins may connect: a comma-separated
  list of exact origins (`https://app.example.com`), or `*` for any, which is
  what Production sets. Unset refuses every origin, so a preview needs it set
  to be usable. Local origins
  (`localhost`, its subdomains, any IP address) are refused on mainnet
  whatever it says: every app on one such origin (`localhost:5173`) shares one
  key. Best effort, since a DNS name that resolves to the machine can't be
  told from a site. Read only by `src/connect/origin-policy.ts`; checked by
  the page and again in `approve()`, and for a top-up by the Settings row and
  again in `runTopUp`.
