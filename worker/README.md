# Atlas — Cloudflare Edge Plane for Brave Shield Agents (script: atlas)

Serves the public Brave Shield Agents surface plus the HTTPS APIs the Brave MV3 extension cannot host on a `chrome-extension://` origin:

1. **Brave Shield Agents landing** (`GET /`) — interactive Live Shield Console (edge telemetry + wallet-firewall / tx inspector sandbox). Same-origin `/shield-console.js`, no external CDNs, tight CSP so it stays fast with Brave Shields on Strict.
2. **HTTPS auth bridge** (`GET /auth-bridge` and `GET /waap-bridge`) — a real `https://` page for passkeys (`rpId = location.hostname`), Brave Wallet (EIP-1193 SIWE), Brave Solana, and optional WaaP. Opens standalone in Brave on mobile or desktop: Atlas mints a one-time nonce, verifies the sign-in, and sets an HttpOnly session cookie. The extension path (`?extId=&state=`) still works. The private key never leaves the authenticator or wallet. `/waap-bridge` stays for backward compatibility.
3. **Sponsored-transaction gas station** (`POST /api/sponsor`) — a locked-down fallback when protocol-level gasless USDC is unavailable (testnet, congestion) or for Ika DKG gas.
4. **Walrus proxy** (`PUT /api/walrus/publish`, `GET /api/walrus/blobs/:id`) — CORS-clean upload/download for the extension (testnet public publisher, or `WALRUS_PUBLISHER_URL` on mainnet).
5. **Walrus memory agent** (`GET /api/memory`, `POST /api/memory/remember|recall|forget`, MCP `memory_remember` / `memory_recall` / `memory_forget`) — Shield threat memory as AES-GCM envelopes on Testnet Walrus, with a private KV/memory index. Requires an `AgentCap` bearer token and `APPEND_MEMORY` / `READ_MEMORY` / `WRITE_STORAGE`. Never auto-signs. See [`docs/walrus-memory-agent.md`](../docs/walrus-memory-agent.md).
6. **Strawman agent runner** (`POST /api/agent/register`, `POST /api/agent/run`, `DELETE /api/agent/:id`) — holds only the disposable agent key in the `AGENT_STORE` KV namespace (`sui-usdc-agent-store`), enforces scope/expiry/revocation (KV `expiration` follows `expiresMs`; revoke deletes immediately), and never stores a WaaP, passkey, or Ika root key. Optional at-rest AES-GCM with the `AGENT_STORE_KEY` secret. Falls back to an in-memory Map when the binding is absent (unit tests / local).

Style follows `arbuthnot-eth/passki`: TypeScript, `wrangler.jsonc`, `nodejs_compat`, observability.

## Why the HTTPS bridge exists

`@human.tech/waap-sdk` `WalletMessageManager.pingIframe()` posts a Silk `ready` notification to the official iframe at `https://waap.xyz` (or `https://staging.waap.xyz`) and waits **10 seconds** for a `ready` reply. That handshake does **not** complete when the parent page is `chrome-extension://…`, which is why Brave Nightly logged:

```
Uncaught (in promise) Wallet ping timed out.
```

Mounting WaaP again in the extension offscreen document would only add a second iframe and more `message` listeners. When `VITE_WAAP_BRIDGE_URL` is set, the extension **does not** mount WaaP in the offscreen page. It opens this HTTPS tab instead, then talks to it over `chrome.runtime.connect` (`externally_connectable`) with a **one-time `state` nonce** so a random site cannot spoof login.

## Local development

From the repo root:

```bash
cp worker/.dev.vars.example worker/.dev.vars   # optional sponsor key
npm run worker:dev
```

This builds `worker/public/bridge.js` and starts Wrangler at <http://localhost:8787>. Check:

```bash
curl -i http://localhost:8787/
curl -i http://localhost:8787/waap-bridge
curl -i http://localhost:8787/health
curl -sI http://localhost:8787/bridge.js
```

### HTTPS via cloudflared (recommended for WaaP)

WaaP is more reliable on `https://` than on `http://localhost`. In a second terminal:

```bash
cloudflared tunnel --url http://localhost:8787
```

cloudflared prints a `https://<random>.trycloudflare.com` URL. Use that as the extension bridge URL (popup field, or `VITE_WAAP_BRIDGE_URL` at build time). The MV3 manifest already allows `https://*.trycloudflare.com/*` in `externally_connectable`.

Then load the unpacked extension from `dist/` and click **Continue with WaaP**.

If the hostname is issued but the page returns Cloudflare **530**, the connector could not reach the tunnel edge. Quick tunnels need outbound **UDP/TCP 7844** to `*.v2.argotunnel.com`. `--protocol http2` is worth trying when only QUIC is blocked; it still uses 7844, so a network that blocks that port entirely cannot serve trycloudflare.com and should use a named tunnel or `wrangler deploy` to `*.workers.dev` instead.

`GET /bridge.js` is served from the Worker module itself (the Vite bridge bundle is embedded at build time). That works in `wrangler dev` and when the script is uploaded through the Workers Scripts API, without depending on a Wrangler `ASSETS` binding.

### Deploy

Live Brave Shield Agents / Atlas (hostname unchanged): <https://atlas.imbibed.workers.dev>

The extension defaults to that URL. Override with `VITE_WAAP_BRIDGE_URL=http://localhost:8787` or the popup field for local wrangler. Optional sponsor key:

```bash
npx wrangler secret put SPONSOR_PRIVATE_KEY --config worker/wrangler.jsonc
npm run worker:deploy
```

`GET /bridge.js` is a bundled JavaScript module (`Content-Type: application/javascript; charset=utf-8`).

## `POST /api/sponsor`

Body:

```json
{
  "transactionBlockB64": "<base64 BCS>",
  "sender": "0x…",
  "network": "testnet",
  "mode": "usdc"
}
```

`mode` is `usdc` (default) or `dkg` (Ika coordinator Move calls; requires `SPONSOR_ENABLE_DKG=true`).

Anti-abuse checks:

- PTB may only contain `MoveCall`, `TransferObjects`, `SplitCoins`, `MergeCoins`
- USDC Move calls must be allowlisted (`0x2::balance::send_funds`, coin/pay split-merge, etc.) with the canonical Circle USDC type
- `tx.gas` as a command input is rejected
- Gas budget may not exceed `SPONSOR_GAS_BUDGET_CAP_MIST` (default 0.02 SUI)
- 10 requests / 60s per sender and per IP
- The Worker co-signs with `SPONSOR_PRIVATE_KEY` and never sees user keys

If the secret is unset, the endpoint returns `503` and the WaaP bridge still works.

## Scripts (repo root)

| Script | What it does |
| --- | --- |
| `npm run worker:bridge` | Bundle the browser WaaP page to `worker/public/bridge.js` |
| `npm run worker:dev` | Build the bridge and run `wrangler dev` |
| `npm run worker:typecheck` | Typecheck Worker isolate sources |
| `npm run worker:test` | Allowlist, nonce, and rate-limit unit tests |
| `npm run worker:deploy` | Build the bridge and `wrangler deploy` |
