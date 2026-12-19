# Testing the dev server on a physical iPhone

Two ways to reach the local Vite dev server (`pnpm dev`, port 3000) from an
iPhone on your desk. Which one you need depends on whether you're touching
secure-context features.

## Quick decision

| You're working on…                          | Use                       |
| ------------------------------------------- | ------------------------- |
| Marketing / home page, layout, styling only | `pnpm dev:host` (LAN)     |
| Auth, passkeys, crypto, on-device embedder  | Tailscale `serve` (HTTPS) |

**Why the split:** WebAuthn/passkeys ([src/auth/webauthn.ts](../src/auth/webauthn.ts)),
`crypto.subtle`, and WebGPU are only exposed by iOS Safari in a **secure
context** (HTTPS, or `localhost`). Over plain `http://<lan-ip>:3000` those APIs
fail, so anything past the front door needs a real HTTPS origin.

## Option A — LAN IP (no HTTPS, fastest)

```bash
pnpm dev:host          # vite dev --port 3000 --host
```

Vite prints a `Network:` URL. On the iPhone (same Wi-Fi) open
`http://<your-macs-lan-ip>:3000`. Zero extra tooling. UI/visual work only —
auth and crypto will not work here.

## Option B — Tailscale `serve` (HTTPS, private)

Gives a **stable** HTTPS hostname reachable only from your own devices — nothing
is exposed to the public internet. The stable hostname matters: passkeys bind to
the hostname as their RP ID, so a URL that changes per run (e.g. Cloudflare quick
tunnels) would orphan the credential and its funded test account every session.
Tailscale's `.ts.net` name is constant.

### One-time setup

1. **Mac:** `brew install tailscale`, then start the daemon and authenticate:
   ```bash
   sudo brew services start tailscale
   tailscale up                      # opens a browser login
   ```
2. **iPhone:** install **Tailscale** from the App Store, sign in with the **same
   account**. Both devices are now on your private tailnet.
3. **Enable HTTPS certs** for the tailnet (one-time): admin console →
   [DNS settings](https://login.tailscale.com/admin/dns) → **Enable HTTPS**.

### Each session

```bash
pnpm dev                                        # terminal 1
tailscale serve --bg --https=443 localhost:3000 # terminal 2 (once; --bg persists)
```

`--bg` detaches and persists the config across reboots, so after the first run
you only need `pnpm dev` + Tailscale toggled on. Check / manage it with:

```bash
tailscale serve status          # show the mapping + URL
tailscale serve --https=443 off # tear it down
```

On the iPhone (Tailscale toggled on) open the printed
`https://<machine>.<tailnet>.ts.net` URL. Register and fund your test account
**once** — the RP ID is stable, so the passkey and account persist across
sessions.

> Vite's `server.allowedHosts` in [vite.config.ts](../vite.config.ts) is set to
> `['.ts.net']` so it accepts the Tailscale Host header. Widen that list if you
> adopt a different stable-hostname tunnel.
