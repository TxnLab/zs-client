# ZeroSignal Connect

Rules for `src/connect/`, which the root `AGENTS.md` keeps out of every
session. Each rule below has a test; read it before you change the code it
names.

- `VITE_ZS_CONNECT=1` — turns on ZeroSignal Connect (`src/connect/`): the
  `/connect` popup, which an app on another origin opens from a click to get a
  **spending grant** of its own. The grant is a balance in the escrow app that
  the user's account owns; the app gets one string, the grant's token, which
  holds a key that can spend that balance on AI requests to the operators the
  user picked, and nothing else. It is posted back to `window.opener` after a
  fresh UV assertion scoped to the session's passkey, or, when the user just
  signed in or unlocked in the popup itself, after that ceremony instead: one
  prompt per connect. An unlock in another tab never counts. A signed-out popup
  signs in in place rather than via `/login`, which would land on `/chat`. The
  route is `notFound()` without the flag, the page loads behind the literal, and
  the worker answers every Connect request with `unknown-message`. `pnpm run
  verify:connect-dce` fails a build without the flag that carries any of its
  marker strings, the worker chunk included; CI runs it. Production sets it,
  with `VITE_ZS_CONNECT_ORIGINS=*`; the IPFS build never does, since
  `.github/workflows/ipfs.yml` passes an explicit env list.
  Settings → App accounts lists the grants the account owns. Each can be
  switched off, which brings back all the grant holds, the setup deposit
  included, and have its overdue requests ended; one this device can name can
  also be given more USDC and have its operators changed. What holds it
  together, each with a test:
  - **the token is the app's whole credential.** No log, error or stored record
    may hold it, and only `approve.ts` asks the worker for the seed in it
    (`connectGrantSeed`);
  - **a site's key on a grant is derived, never stored**
    (`src/connect/grant-key.ts`): from the network, escrow app, grant id and
    origin, under its own HKDF salt, which keeps `derive(info)` from reaching
    it. So connecting again hands over the same token, and any of the user's
    devices can tell which grant is a site's. The contract never gives a grant's
    number out twice, so a site switched off and connected again gets a new key.
    Changing the derivation makes every connected app a stranger to its grant;
  - the key handed out must be the one the chain read showed on the grant
    (`approve.ts`): the worker derives from whichever account is loaded when
    asked, and another tab can change that mid-read (`siteKeys` in
    `src/connect/fund-chain.ts` asks it who is loaded, too);
  - **the chain says which grant is a site's, never the device's record**
    (`readSiteGrant`): the account's grants are listed and the first the site's
    key can spend from is used. A failed read throws, since a grant that was not
    found would be made a second time. The list is read as a listing, never as
    one box, whose 404 a gateway's error can imitate
    (`src/connect/grant-read.ts`);
  - **an approval is one atomic group, planned from the grant's state on
    chain** (`src/connect/grant-plan.ts`, pure). It holds only the calls that
    state lacks, so one function covers a first connect, a reconnect, a top-up
    and a change of operators, and a retry sends nothing twice. Every
    transaction is the user's account's. A lease per site keeps two groups for
    one site from both landing;
  - **a new grant's group names the number the contract gives out next.** If
    another account takes it first the whole group is refused, so nothing is
    half made, and `runFunding` reads again and retries a few times. It retries
    only a group refused outright, and only when the number has moved. The
    number's read names no round, so one a grant of the account already has is
    read again (`readNextGrantId`): recorded under it, the new grant would
    replace that one's name on this device;
  - **the operator list sent is never empty**: the contract reads an empty one
    as any operator. `grant-plan.ts` throws, and the pickers keep their button
    off;
  - **approving sends the operators ticked on screen, so the screen shows them
    all and only the user changes them** (`src/connect/ui/operator-picker.tsx`).
    One the grant already pays, or that is ticked, stays listed when it stops
    answering, and a discovery refresh ticks nothing once a pick has been
    shown;
  - what leaves the user's account is shown before Approve, or before Top up,
    and is a ceiling when it is pressed (`runFunding` in `src/connect/fund.ts`):
    the app can spend its grant between the read and the click, which would turn
    a cent into the whole amount. USDC out, a setup
    swap's included, never dips into the emergency reserve
    (`src/connect/allowance.ts`);
  - **a Settings top-up is for the row's grant and no other**
    (`src/connect/top-up.ts`, `topUpFundDeps` in `src/connect/grant-runs.ts`).
    It runs the popup's funding path with a `pin` on `fundChainDeps`: the read
    throws `PinnedGrantError` unless the grant is active and the site's key can
    still spend from it, and `record` and `send` refuse any other. Without the
    pin that read would make a grant where the site has none. The run is started
    with the arguments the dialog's own read used, never the section's current
    render: the session's account can change in another tab under an open
    dialog. It adds an amount (`runFundingAdding`), where the popup sets a
    target: the target is taken from each read under the lock, so the USDC sent
    is what the user typed whatever the app spent meanwhile. It hands no key
    out, so it asks for no passkey, and it must never reach `./approve`,
    `./handoff` or `connectGrantSeed`. An origin off `VITE_ZS_CONNECT_ORIGINS`
    gets no top-up, in the row and again in `runTopUp`; switching it off still
    works;
  - **a Web Lock named for the account** (`src/connect/op-lock.ts`) is held
    across an approval and every Settings run, and the autoswap tick runs under
    it or not at all. The popup is another tab, so `suspendAutoswap` cannot
    reach its watcher; without the lock the chat tab sells the ALGO an approval
    just bought. Off mainnet the swap is a stand-in, so an account short of ALGO
    gets `needs-algo` and the router is never called;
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
  - **a grant is recorded on the device, and its note sealed, before anything
    is signed** (`record` in `runFunding`): at once when the grant already
    exists, otherwise just before the setup swap or the group. A crash then
    cannot leave a grant this device can show only by number, and the record
    cannot fail after a swap is signed. A first approval refused at its checks
    writes nothing;
  - **the device's list only names grants.** `zs-connect-<cred>`
    (`src/connect/app-store.ts`) holds one sealed row per grant under
    `derive('dek.connect')`, keyed in the clear by network, escrow app and
    number (all public on chain) with the origin inside. Settings lists every
    grant the account owns (`src/connect/grant-rows.ts`), and names one when
    the key of an origin this device has recorded is on it. One made on another
    device, or with another tool, is listed by its number. Nothing deletes a
    record;
  - **switching a grant off never waits on the app** (`runGrantOff` in
    `src/connect/grant-off.ts`, planned from chain). With no request open it is
    one group: every key deleted and the grant closed. The app can make any
    group holding a close or a withdrawal fail by opening a request just before
    it, so a revoke always goes in a group of its own, and a close that is
    refused while the grant is active is followed by one. With a request open
    the grant is revoked, what no request holds comes out, and the row offers
    "Get the rest back" once it has ended. Every run plans only what the chain
    lacks, so the same call starts a switch-off, retries it and finishes it;
  - **the app cannot refund a request whose node vanished**: its key holds no
    ALGO. The user's account ends it (`src/connect/grant-tickets.ts`) and the
    money returns to the grant. The popup does so on a reconnect, only for a
    plain refund, whose fee is in the total it showed; Settings offers it as
    "Free it up", and a switch-off runs it first;
  - **Connect builds no escrow call by hand.** A grant's calls and fees are the
    SDK's `grantCalls`, `addGrantCalls` and `grantCallsFee`, a ticket's end is
    its `algorandGrantOwner`, and an old account's legs are its `addDepositMbr`,
    `addCloseDeposit` and `addSetTombstone`. The method signatures, box names
    and read budgets are therefore the SDK's, and a change to any of them
    arrives with a pin bump. Connect keeps the validity window, the lease, the
    note and the send;
  - **every group Connect itself sends goes through `sendAndConfirm`**
    (`src/connect/send-group.ts`; `src/connect/grant-send.ts` for a grant's);
    the setup swap is the router's to send, and shares only the watch. A group
    algod refuses outright has failed; after that, only the blocks of its valid
    rounds say it never landed (`src/connect/group-watch.ts`). The submit goes
    through `getAlgodClientNoRetry()` (`src/algorand/algod.ts`), never the app's
    usual client: that one resends a submit that fails on some statuses, and a
    refusal would then answer a later attempt while an earlier one could still
    land. A run that stops after one of its groups confirmed throws
    `RevokeInterruptedError`; "nothing was sent" is said only before that. A
    node reporting a minimum fee above ten times the protocol's is refused
    (`MAX_MIN_FEE_MICROALGOS`), so a bad node setting cannot burn the
    account's ALGO in fees;
  - **a read after a group must not come from a node that is behind.** The
    round a group confirmed in (or its last valid round, when undecided) is
    kept per network and account (`src/connect/revoke-floor.ts`,
    `localStorage`), and every read that a run, a Settings row or the popup acts
    on is at or past it. From behind, a grant just made reads as absent and
    would be made again, and one just switched off reads as live. It lasts five
    minutes: a node is behind by a round or two, and a floor no node reaches
    must not block every read for good;
  - **an account move is held back while the account owns a grant**
    (`src/connect/move-gate.ts`, reached only by a literal-flag dynamic
    import): a move mints a new root key, and only the old account can switch a
    grant off, or an old account below. Checked at Settings → Account → "Move
    to a new account" and again at the `/migrate` preview, where the old key is
    in the worker's auxiliary slot. A read that fails blocks too, and so does a
    row whose keys could not be derived. `/recover` is not gated, a known limit:
    that flow has only the phrase;
  - **the funding note's shape is permanent** (`src/connect/fund-note.ts`).
    Every group that pays into a site's grant carries the app's origin and the
    grant's number, sealed under `derive('dek.connect.note')`, so a later build
    can restore the names from an indexer: 320 bytes of padded plaintext, 574
    sealed, the AAD naming the escrow app and the owner, the stanza tag
    `aad:zs`. It is per-user ciphertext on a public chain, so a change is a new
    version beside the old, never an edit. Version 1 named an old account, and
    is still read. A restore must still check that what a note names derives a
    key on that grant. `pnpm run connect:note <txid>` (dev only, recovery phrase
    on stdin) opens one;
  - the worker re-checks the origin policy itself before `connectGrantSeed`
    hands a key out. `connectGrantKeys` skips that check on purpose: naming a
    delisted app's grant needs its public key;
  - **the handoff's wire is the SDK's** (`@txnlab/zerosignal/connect`, which
    the app's `connect()` reads too): the version, the message type, the
    reply's shape and the query's patterns. `src/connect/handoff.ts` keeps
    what is this site's: the origin rules and what a request is refused for.
    Version 1 handed over an account's key, and a request that speaks it is
    refused by name (`outdated-app`). A request may name the network the app
    expects, and one that names another than the build's is refused before
    anything is read or funded (`wrong-network`): `connect()` refuses such a
    reply too, but only after the user has paid. It may name the models the app
    needs, and Approve then stays off until a ticked operator serves one;
  - the page refuses to run inside a frame, where the embedding page could
    cover Approve. `vercel.json` also sends an enforced `frame-ancestors
    'none'` on every path, `/connect` included, so the browser never loads
    it there; the app's full policy is report-only and enforces nothing;
  - the site sends no `Cross-Origin-Opener-Policy`, which would null
    `window.opener`. That test reads only this repo's `vercel.json`: served
    from zerosignal.ai, `/connect` also takes `zs-website`'s headers,
    and that repo's `vercel-config.test.ts` holds the same rule there.
- **A user's own grants** — made with New grant in Settings → App accounts, for
  a CI job or any agent of theirs, behind the same flag. Such a grant is an
  ordinary spending grant with no site: its row has `agent`
  (`src/connect/grant-rows.ts`) and `origin: null`, and it goes through the same
  funding path, lock, sends and switch-off as a site's. What differs:
  - **the secret can be shown again, so it is derived and never stored**
    (`src/connect/agent-key.ts`): from the network, escrow app, grant id and a
    number, under a salt of its own, so no site's key can be one. Changing the
    derivation loses every secret the user has saved. A run hands the token to
    its caller's `onSecret` and keeps it out of module state
    (`src/connect/grant-runs.ts`), and a dialog holds it only while it shows it.
    Every token is behind a passkey prompt, which comes before anything is
    sent: a grant whose secret can't be shown is money moved for nothing;
  - **a key's number is never used twice.** The contract lets a deleted key be
    added again at the same address, and a revoked secret would then work again.
    The next number is one past the highest on the grant, and past what the
    device's name row remembers, whichever is more (`src/connect/agent-keys.ts`).
    So stopping a secret revokes its key and does not delete it, and a revoked
    one is deleted only in the group that adds a later one
    (`src/connect/agent-plan.ts`), which leaves a higher number on chain. The
    number is written down as used before the group is signed;
  - **which grants are the user's own is read from their keys**, never from the
    device's rows: a name whose grant holds none of the user's keys is not shown,
    save on a grant with no keys at all;
  - **a name never goes on chain** (`src/connect/agent-names.ts`): these grants
    have no funding note. Names are sealed rows beside the connected apps', and
    reach the user's other devices only through chat sync
    (`src/connect/agent-names-sync.ts`), as one file per device that the mirror
    carries beside the chats (`src/persistence/mirror/companion.ts`). Two copies
    merge the same way on every device: the later name, the higher number. Only
    giving a name moves its date, or a device that doesn't have the name yet
    would blank it everywhere by making a secret. A name missing from a device's
    file is never taken for deleted, and no chat pass waits for the names;
  - **limits are lowered in one group, and the deposit they free comes out in a
    second** (`startLimitsChange`): an agent can have a group that takes deposit
    out refused, by opening a request just before it, and a lower daily limit
    must not wait on that. What open requests hold stays, so the requests at
    once are read off the keys as well as the deposit (`grantSlots`), and Limits
    offers the rest once they end. The keys hold the number, so with every secret
    stopped it can't be set, and the next secret gets the lowest one a stopped
    secret had. The dialog sends only what was changed, and the run pays in no
    more than it showed;
  - **a create of unknown fate is not offered again from its dialog**: a second
    could make a second grant. Its name is kept, for the list to show it by.
    After any failure that proves nothing was made, the name is forgotten, or it
    would show on whichever grant gets that number next. Until a grant is known
    to be made its name is `pending` and stays on this device: once sent, it
    could not be forgotten, since every other device would send it back. It gives
    way to a name another device sends for that grant, and to nothing less;
  - **a grant gets at most 12 keys here** (`MAX_GRANT_KEYS`), so that a change
    to its requests at once, which updates every key, stays one group.
- `VITE_ZS_CONNECT_ORIGINS` — which app origins may connect: a comma-separated
  list of exact origins (`https://app.example.com`), or `*` for any, which is
  what Production sets. Unset refuses every origin, so a preview needs it set
  to be usable. Local origins
  (`localhost`, its subdomains, any IP address) are refused on mainnet
  whatever it says: every app on one such origin (`localhost:5173`) shares one
  key. Best effort, since a DNS name that resolves to the machine can't be
  told from a site. Read only by `src/connect/origin-policy.ts`; checked by
  the page and again in `approve()`, for a top-up by the Settings row and
  again in `runTopUp`, and by the worker before it hands a key out.

## Old accounts ("cards")

Before grants, Connect gave each app an Algorand account of its own, whose key
the app holds. None is made or funded any more; the popup only mentions the
money in one. They can still be switched off, in Settings under the grants and
by `pnpm run connect:revoke <origin>` (dev only, recovery phrase on stdin), for
one no browser can reach: `--dry-run` simulates and sends nothing, and an
explicit `--generation` is refused unless the walk would act on it. Until every
one is off:

- **the revocation record is a tombstone in the escrow, never the card.** The
  card's key is derived per (origin, generation); the live generation is the
  lowest whose tombstone key (`src/connect/tombstone.ts`, its own salt, never
  handed out) has no tombstone (`src/connect/generation.ts`, `readTombstones` in
  `src/connect/chain.ts`). A tombstone is an empty box in the escrow app, named
  `r` and that key, which the contract writes only for a `setTombstone` call
  that key sent, and never deletes. The app holds the card key, so anything
  written on the card, a rekey included, can be undone by whoever held it. The
  tombstone account need never exist on chain: its one call pays no fee, so it
  holds nothing. The read is a simulate of `hasTombstone`, never a box GET,
  whose 404 for "absent" a gateway's error can imitate; a read that fails or
  does not decode must throw, never count as absent. **The record lives in the
  one escrow app the build names** (`VITE_ZS_ESCROW_APP_ID`): an escrow
  redeployed under a new id holds none of them, and every revoked key would read
  as live there. Changing either derivation strands funds or un-revokes keys;
- **the device's list is the only pointer to a card.** Its rows
  (`CONNECT_APP_RECORD_VERSION` in `src/connect/app-store.ts`) are read and
  never written. What state a card is in always comes from chain. The Settings
  list (`src/connect/app-rows.ts`) hides a row only when reads that succeeded
  say its card is empty and nothing happened to it since Settings opened. A
  failed read is not a reason to hide a row: it is drawn with the error. The one
  exception is a card this device last read as switched off and empty
  (`src/connect/off-empty-cards.ts`, `localStorage`), which is counted in one
  line under the list, so a device with a long history does not draw an error
  row per dead card offline. That is a hint about what to draw: no read is
  skipped for it, and the account-move check never reads it. A row is not drawn
  before its first read lands, since most would flash and vanish; while any
  first read is out the section says it is still reading. A row's state is
  `revokeRowState` (`src/connect/revoke-plan.ts`) over the snapshot a switch-off
  plans from, so the row and the run cannot disagree;
- **switching a card off is two groups, and the record never waits on the
  app** (`runRevoke` in `src/connect/revoke.ts`, planned from chain by
  `src/connect/revoke-plan.ts`). The kill pays the escrow what the tombstone's
  box locks (`mbrForTombstone()`, 15,700 µALGO, read from the contract beside
  the tombstone; it never comes back, since nothing deletes the box), has the
  tombstone key call `setTombstone` and, in the same group, rekeys the card to
  the user's account. The app holds the card's key until that leg lands and can
  make any group holding it fail, so a kill that is refused or expires is sent
  again as the tombstone's legs alone, whatever the card then looks like, and
  the card is rekeyed in a group of its own afterwards. No two kill groups can
  both land, so no lease is needed: each holds a `setTombstone`, which the
  contract refuses a second time, or the card's rekey, signed by a key that
  group de-authorises;
- **the sweep sends only to the user's account, and never closes the USDC
  holding with a ticket open.** Every leg is the card's, signed by the user's
  account as its auth-addr. With no ticket open: `closeDeposit`, the USDC closed
  out, the ALGO closed out, in that order (the ledger checks a minimum balance
  after each transaction and refuses to close an account that still holds an
  opt-in). With one open: a plain USDC transfer and nothing else, since the
  escrow refunds a ticket to its payer's holding or, when there is none, to its
  treasury for good; the row then offers "Get the rest back" once the ticket has
  settled. Nothing here runs by itself;
- **the worker signs as a tombstone key only that key's `setTombstone` call**
  (`src/connect/tombstone-rule.ts`, `connectSign` with `key: 'tombstone'`):
  bytes identical to the canonical encoding of a plain call to this build's
  escrow app, with the one selector, the key's own box and the SDK's four empty
  box references after it, and no fee, rekey, note, lease or other reference. An
  SDK release that changes that number needs this rule changed with it, or no
  card can be switched off. The app id is the worker's own, never the message's,
  and so is the genesis hash on a network that has a fixed one. A tombstone
  cannot be undone, so a stray signature could only revoke early; the rule keeps
  the key to that one call. The worker has no algosdk, so the rule re-encodes
  the transaction and compares bytes. It stays hand-built on purpose, as the
  worker's own guard, and its test builds the call with the SDK's
  `addSetTombstone`, so the rule accepts exactly what the app sends;
- `readTombstones` in `src/connect/chain.ts` wraps the SDK's to keep three
  things the callers rely on: the backdated params, every failure rethrown as
  `ConnectChainReadError`, and its own deadline. **The deadline must stay**: the
  SDK sets its timeout as an abort signal on the request, and the app's usual
  algod client (algokit's) drops request options, so through it that signal
  never reaches fetch;
- the worker signs as a card only bytes tagged `TX` (`connectSign`).
  `connectSign` and `connectKeys` skip the origin policy on purpose: revoking a
  delisted app's card still needs both. `connectKeys` alone answers for the
  auxiliary slot too (public keys only), for the account-move check.
