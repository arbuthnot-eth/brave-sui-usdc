# Brave Shield Agents

[![CI](https://github.com/arbuthnot-eth/brave-sui-usdc/actions/workflows/ci.yml/badge.svg)](https://github.com/arbuthnot-eth/brave-sui-usdc/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

**Brave Shield Agents** is a browser-native wallet firewall and a zero-fee Sui USDC edge plane for human-approved AI agents. Humans keep the keys. Transfers are never auto-signed.

1. **Native C++20/Rust Wallet Firewall** ([`native/ens_multichain_cpp/`](native/ens_multichain_cpp/), [`native/sui_core_ffi/`](native/sui_core_ffi/)) — homoglyph, mixed-script, and address-poisoning checks written to land in `brave-core`.
2. **Zero-Fee Sui USDC & Passkey Wallet** ([`src/`](src/), [`move/personal_vault`](move/personal_vault)) — a Brave MV3 wallet with protocol-level gasless Circle USDC and passkey, Brave Wallet, or WaaP sign-in.
3. **Cloudflare Edge Policy Plane** ([`worker/`](worker/)) — Atlas at [`https://atlas.imbibed.workers.dev`](https://atlas.imbibed.workers.dev): SQLite Durable Objects, Workers AI, twelve MCP tools, and Prometheus / SLO telemetry.

Engineering brief: [`docs/brave-wallet-core-architecture.md`](docs/brave-wallet-core-architecture.md). Upstream map for [`passki`](https://github.com/arbuthnot-eth/passki) and [`brave-core`](https://github.com/brave/brave-core): [`docs/passki-and-brave-wallet-roadmap.md`](docs/passki-and-brave-wallet-roadmap.md). WaaP sign-in stays at [`/waap-bridge`](https://atlas.imbibed.workers.dev/waap-bridge).

## Web3 — Human-Controlled Core

This is the surface that should feel like **passki** and **Brave Wallet**: a person authenticates, holds the account, and signs.

- **Passkeys first.** The popup CTA is **Continue with Passkey**. The HTTPS Worker bridge (`/auth-bridge` or `/waap-bridge`) uses Sui native WebAuthn secp256r1 passkeys (`@mysten/sui/keypairs/passkey`, `rpId = location.hostname`). The private key never leaves Brave / the OS authenticator.
- **Brave Wallet / Wallet Standard** is the second path (`Connect Brave Wallet` on the same HTTPS page). `@mysten/wallet-standard` injection lets Sui dapps in Brave discover this wallet. Brave Solana can be paired with an Ika dWallet under the same Sui alias.
- **WaaP** (`@human.tech/waap-sdk` 2.4.2) is a third, official human.tech wallet option. We call the real API: `initWaaP()` / `initWaaP({ chain: 'sui' })` / `initWaaPSquid({ chains: ['evm','sui'] })` with `environment: 'production' | 'staging'` (not `useStaging`), `deferIframe: true`, official socials from the 2.4.2 `SocialProvider` typings (`google`, `twitter`, `discord`, `github`, `bluesky`, `telegram`), and `authenticationMethods: ['email','phone','social']`. `session.login()` then optional `squid.onboard()`, then `window.waap.login()` + `request({ method: 'eth_requestAccounts' })` for EVM (ENS, `personal_sign`, `eth_signTypedData_v4`, `eth_sendTransaction`) and the Sui facade `connect()` / `signPersonalMessage` / `signTransaction` for USDC. WaaP is available on `/waap-bridge`, `/pay`, and `/demo/creator`, started only after a click. It is not a Sui passkey and not an Ika dWallet — those remain separate signers.
- **Protocol-level gasless USDC** on Sui via `@mysten/sui` + `SuiGrpcClient` and `0x2::balance::send_funds` (minimum 0.01 USDC). The popup shows a **No network fee** badge. This is the same settlement rail x402 uses in Web4.
- **ENS Universal Username** — ENSIP-9 / SLIP-44 coin types (Sui 784, ETH 60, BTC 0, SOL 501), ENSIP-11 EVM L2s (Base, Arbitrum, Optimism, Polygon), ENSIP-19 reverse/primary names, one-click record sync, and a single-call `GET /api/ens/lookup`.
- **Ika dWallets** (`@ika.xyz/sdk` 0.3.1) — 2PC-MPC addresses for Bitcoin, Ethereum, and Solana under the same Sui owner. Ika does not sign the USDC transfer; it adds multi-chain addresses under the account.
- **Native libraries** in [`native/`](native/) — a C++20 ENSIP-9/11/19 resolver (ENSIP-11 L2 coin types, MVR `text`/`setText` ABI, ASan/UBSan adversarial suite) and a Rust-to-C++ Sui FFI (strict BCS gasless-USDC bounds, Nautilus intent-scope decode, caller-owned buffers). Both are written to land in `brave-core`. See [`native/README.md`](native/README.md) and the [Core engineering brief](docs/brave-wallet-core-architecture.md).

Canonical Circle USDC types:

- Mainnet: `0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC`
- Testnet: `0xa1ec7fc00a6f40db9693ad1415d0c193ad3906494428cf252621037bd7117e29::usdc::USDC`

## Web4 — Autonomous Agentic Layer

Web4 is everything that can act *for* you without holding your root key.

- **Lastbook-style local-first AI** (`src/shared/local-ai.ts`) with an Ask AI tab. Default mode is **Offline Local**: an in-memory BM25 index over decrypted Walrus vault records, memory notes, ENS/Sui aliases, Ika addresses, and Gas & IKA Tank state. Answers cite exact Walrus blob IDs and memory timestamps. Optional **Local Gemma/Ollama** talks only to a pinned `127.0.0.1` / `localhost` allowlist. **Atlas Edge Plane** posts to `POST /api/ai/chat` (Workers AI or OpenRouter when configured; otherwise a deterministic tool-router so the route never 500s). Vault plaintext leaves the device only when you opt in.
- **Deterministic tools** — `lookup_address`, `check_tank`, `search_vault`, `draft_usdc_send` (preview only, never auto-sign), and `pay_x402_resource`.
- **Cloudflare Agents runtime** — `StrawmanAgentDO` is a native SQLite-backed Durable Object (`STRAWMAN_AGENTS`) with an automatic `AGENT_STORE` KV / memory fallback so the live Worker stays green if a DO migration cannot attach. HTTP + WebSocket at `/api/agents/:agentCapId/{chat,state,schedule}` (plural; does not collide with `/api/agent/*`).
- **Sui `AgentCap` + `sui::allowance`** — disposable Ed25519 strawman keys with scoped rights (`READ_VAULT`, `WRITE_STORAGE`, `READ_MEMORY`, `APPEND_MEMORY`, `SPEND_USDC`). The agent never receives the passkey / Brave Wallet / WaaP / Ika root key. One-click revoke wipes the Worker-held secret.
- **Personal Gas & IKA Tank** — a monthly USDC budget split into SUI and IKA, with auto-top-up thresholds, alias spend caps, and scheduled agent watches.
- **Walrus + Seal + Nautilus** — Seal-encrypted Walrus vault and memory snapshots; Nautilus TEE attestation for address-lookup receipts; scoped agent swarm fan-out (`POST /api/swarm/fanout`).
- **Shield mission swarm** (`GET /api/shield/roster`, `POST /api/shield/mission`, MCP `shield_mission`) — Director Vale fans a brief out to specialists (Wren for ENS/SuiNS and homoglyphs, Ives for poisoning and memory recall, Mora for transaction decode and an optional Sui dry-run, Pritchard for Walrus memory writes, and optional Quinn briefings). The Director merges a single allow / warn / block verdict with a trace. Never auto-signs. Design: [`docs/shield-swarm.md`](docs/shield-swarm.md).
- **Walrus memory agent** (`GET /api/memory`, `POST /api/memory/{remember,recall,forget}`, MCP `memory_*`) — per-user threat memory (flagged addresses, poisoning attempts, homoglyph ENS names, allow-lists) stored as AES-GCM envelopes on the public Testnet Walrus publisher/aggregator, with a private KV/memory index. Never auto-signs; mainnet writes and MemWal relayer use stay off until explicitly approved. Design: [`docs/walrus-memory-agent.md`](docs/walrus-memory-agent.md).
- **x402 over zero-fee Sui USDC** (`src/shared/x402.ts`, `worker/src/x402.ts`) — unpaid `GET /api/x402/resource` returns **HTTP 402 Payment Required** with `scheme: "exact"`, `network: "sui:mainnet"` or `sui:testnet`, Circle USDC, a recipient, a minimum of 0.01 USDC for protocol-gasless `0x2::balance::send_funds`, and an expiry. A paid request carries a base64 `X-PAYMENT` proof (Sui tx digest / signed gasless proof + `AgentCap` / `sui::allowance` budget). The Worker verifies, rejects replays and over-budget spends, debits the cap, and returns `200` with `X-PAYMENT-RESPONSE` plus the agentic resource.
- **Portable MCP server** (`POST /api/mcp`, `src/shared/mcp-config.ts`) — JSON-RPC 2.0 Streamable HTTP so Cursor, Claude Code, Claude Desktop, ChatGPT MCP, Windsurf, Goose, or Open WebUI can call twelve Web4 tools (`ens_lookup_address`, `tank_status`, `x402_resource_quote`, `list_hosted_models`, `agent_state`, `draft_zero_fee_usdc_send`, `list_ambassador_bounties`, `prepare_ambassador_payout`, `mvr_resolve_contract`, `memory_remember`, `memory_recall`, `memory_forget`) under a scoped `AgentCap` bearer token. The user's existing AI subscription stays inside that official client. **This Worker never proxies, scrapes, or resells Claude Pro/Max, ChatGPT Plus/Pro, Cursor Pro, or any other consumer subscription.**
- **Multichain MVR contract resolution** (`GET /api/mvr/resolve?q=@org/pkg` or `pkg.org.eth`) — hits the official Mysten Move Registry (`mainnet.mvr.mystenlabs.com` / testnet) and the ENS Universal Resolver for coin types 784, 60, ENSIP-11 L2s, 501, 0, and `mvr.*` text records. Exposed as MCP tool `mvr_resolve_contract`.
- **Transaction intent inspection** (`POST /api/tx/inspect`) — the same Circle USDC + `0x2::balance::send_funds` + anti-spoofing + gas-budget-cap verification the Rust FFI and the extension confirmation sheet use. Returns a human-readable preview and Blake2b-256 intent digest. Never auto-signs. Not an MCP tool.
- **Creator micro-tips & x402 pay-per-read** — pages declare `<meta name="brave-usdc-recipient">` (and optional amounts). `GET /demo/creator` is a live article; `GET /api/creator/discover?url=` is SSRF-safe (HTTPS only, no private/loopback targets). The extension Web3 home shows a 1-tap tip bar that opens the confirmation sheet.
- **Brave Pay Links** — `GET /pay?to=&amount=&memo=&network=` plus `POST /api/pay-links/verify`. The official intent digest includes the sender, so it is computed only when `from` is present or after the payer connects WaaP / the extension. Receive tab builds the URL + QR.
- **Pay-for-Inference & local compute rental (Google Strawman)** — `POST /api/inference/quote`, `POST /api/rentals/quote`, `POST /api/rentals/lease`, `GET /api/rentals`. Self-hosted Gemma 3/2 (`ollama` / `vllm` / `llama.cpp` / `sglang` / `nautilus-tee`) settles per-token or as a 15m / 1h / 4h lease in zero-fee USDC. BYO official Gemini API keys stay on-device (personal use). Consumer Google One / Gemini Advanced sessions are rejected. The MCP tool `x402_resource_quote` also quotes these (never auto-signs).
- **Local Wallet Firewall** — `sui_evaluate_wallet_firewall` (Rust FFI + C++ RAII) and a TypeScript twin. Default 50 USDC per tx / 200 USDC daily, first-time recipient step-up, lookalike blocking, `0x2::balance::send_funds` only. Caps and the trusted book stay on-device. Approve & Sign is disabled on `BLOCK`.
- **Open-weights x402 model hosting** (`POST /api/providers/register`, `GET /api/v1/models`, `POST /api/v1/chat/completions`) — only self-hosted engines (`ollama`, `vllm`, `llama.cpp`, `sglang`, `nautilus-tee`) may register. Consumer subscription domains are rejected. Unpaid completions return HTTP 402 with `payTo` set to the host's Sui address; paid `X-PAYMENT` settles zero-fee USDC to the host. Official metered API keys (for example OpenRouter) are **client-direct BYO-key only** (`GET /api/v1/byo-key`) and are never stored or forwarded by this Worker.

```
Human (Web3)                         Agent (Web4)
passkey / Brave Wallet / WaaP   -->  StrawmanAgentDO
Ika dWallet + ENS username      -->  scoped AgentCap + sui::allowance
0x2::balance::send_funds        -->  x402 X-PAYMENT (zero Sui gas)
Walrus / Seal vault             -->  local-first AI citations
```

## Architecture

```
Sui dapp  --Wallet Standard-->  inpage.js  -->  content.js  -->  background
                                                                  |
                                                         chrome.storage
                                                                  |
Popup / side panel  --opens-->  HTTPS auth bridge (Cloudflare Worker
                                or cloudflared tunnel)
                                                                  |
                         Passkey | Brave Wallet | WaaP iframe (waap.xyz)
                                                                  |
                                                          Ika WASM (DKG)
                                                                  |
                                               Sui gRPC-Web (SuiGrpcClient)
                                               POST /api/sponsor (fallback)
                                               POST /api/ai/chat
                                               /api/agents/:id/*  (DO or KV)
                                               /api/x402/*        (402 / verify)
                                               GET  /api/mvr/resolve  (MVR + ENS registry)
                                               POST /api/mcp      (official-client tools)
                                               /api/v1/models + /api/v1/chat/completions
```

1. **Sign in** opens the **HTTPS auth bridge** served by the Cloudflare Worker (`GET /waap-bridge`). The page also works when you open it directly in Brave (mobile or desktop): Atlas mints a one-time nonce, verifies the passkey / SIWE / Solana / WaaP sign-in, and sets an HttpOnly session cookie. The official `waap.xyz` iframe only handshakes with a real `https://` (or localhost) origin — a `chrome-extension://` parent used to fail with `Wallet ping timed out`. The extension does **not** mount WaaP in the offscreen document when the bridge URL is set. The same `/bridge.js` bundle boots official `initWaaP` / `initWaaPSquid` on `/pay` and `/demo/creator`. The extension path still talks back over `chrome.runtime.connect` (`externally_connectable`) with a one-time `state` nonce so random sites cannot spoof login.
2. The selected signer returns a Sui address. The extension stores only that address and UI state — never a seed, never a user share. Keep the bridge tab open to approve sends.
3. **Send USDC** builds a PTB of `0x2::balance::send_funds` with the canonical Circle USDC type, empty `gasPayment`, and `gasPrice` / `gasBudget` of 0 when the SDK exposes `tx.balance()`. The Web3 signer signs and executes. Below 0.01 USDC, self-sends, the zero address, and Circle deny-listed recipients are rejected.
4. **Ika**: existing `DWalletCap` objects on the Sui address are discovered and shown (BTC / ETH / SOL). Creating a new dWallet derives a recoverable 32-byte seed in memory only: `sha256("brave-sui-usdc-ika-user-share-seed:v1" ‖ signatureBytes)` from two identical personal-message signatures (same method as passki, with this product’s own domain). Ika DKG currently uses **mainnet** table IDs only.

## Personal private backend

The **Vault**, **Agents**, **Memory**, and **Ask AI** tabs turn the wallet into a consumer private backend on Sui + Walrus:

- **Vault** — encrypt a note or file (Seal when `VITE_VAULT_PACKAGE_ID` is set; otherwise a local AES-GCM envelope), upload a deletable Walrus blob via the Worker proxy, and keep a user-owned blob registry.
- **Agents** — mint a disposable Ed25519 strawman key with scoped rights and an optional official `sui::allowance` USDC cap. The agent never receives the Web3 root key.
- **Memory** — run a bounded Worker task (`append_note` or `summarize`) under those scopes and append an encrypted snapshot to the `MemoryHead` chain on Walrus.
- **Ask AI** — local-first retrieval with privacy-mode badges (`Offline Local`, `Local Gemma/Ollama`, `Atlas Edge Plane`), cited Walrus blobs, and tool result cards.

The Move package lives at `move/personal_vault` (`PersonalVault`, `AgentCap`, `seal_approve_owner`, `seal_approve_agent`). Testnet package: `0xd101170585c7b0499365b55fbcad806365b86dcaee14692a9d704abd12bb454f`. Publish with Sui CLI ≥ 1.80, then set `VITE_VAULT_PACKAGE_ID` / `VITE_VAULT_PACKAGE_LATEST`. Until then the UI works against local state + Walrus. Nautilus lookup intents live in `move/nautilus_lookup`.

## Atlas — Cloudflare Reference Architecture

**Atlas** is the Cloudflare Edge Plane behind **Brave Shield Agents**. The live script is `atlas` at `https://atlas.imbibed.workers.dev`. `GET /` is the interactive landing. Health and edge-status identify the plane as `name: "Atlas"`, `service: "atlas"`, with `legacyService: "sui-usdc-worker"` for older clients.

```
Brave Wallet / passki / WaaP     Atlas (Cloudflare Edge Plane)        Chains & inference
(Web3, in-browser, no auto-sign)  Workers + KV + SQLite DO + AI         Sui / ENS / Walrus
         |                                    |                                  |
         |  HTTPS bridge, /pay, /api/v1/*     |  0x2::balance::send_funds        |
         |  X-API-Version: 2026-11-30         |  Workers AI Google Gemma         |
         +------------------------------------+----------------------------------+
```

| Pillar | What ships | Why it is here |
| --- | --- | --- |
| **Workers** | `worker/` script `atlas` at `https://atlas.imbibed.workers.dev`, `nodejs_compat`, smart placement, `observability.enabled` | One isolate serves the Brave Shield Agents landing, auth bridge, pay links, x402, MCP, and inference quotes. |
| **KV** | `AGENT_STORE` `883b53cca0be456bbf8fe1c320d1a123` (`atlas-agent-store`) | Agent keys, rental receipts, and flag-safe fallbacks when a unit test has no DO. |
| **SQLite Durable Objects + Alarms** | `StrawmanAgentDO` on script `atlas` (`new_sqlite_classes`, tag `v1-strawman-agent-do`) | Strongly consistent `leases`, `x402_receipts` (replay-safe), `tank_ledger`, `firewall_audit`, `feature_flags`. `alarm()` expires leases and reschedules the next active expiry. |
| **Workers AI Gemma** | `[ai] binding = "AI"` and `engine: "cloudflare-workers-ai"` | Official current models, default `@cf/google/gemma-4-26b-a4b-it`, plus `@cf/aisingapore/gemma-sea-lion-v4-27b-it`. Deprecated LoRA/Gemma 3 IDs are catalogued, not routed. |
| **Versioned JSON APIs** | `X-API-Version: 2026-11-30`, `X-Request-Id`, `X-Edge-Colo`, `X-Durable-Object-SQLite` | Legacy `/api/...` stays; `/api/v1/flags`, `/api/v1/slo`, `/api/v1/health`, `/api/v1/models` are aliases or the current contract. |
| **Feature flags + rollback** | `GET /api/v1/flags` (and `/api/flags`) + DO `feature_flags` + `ATLAS_DISABLED_FLAGS` | Each flag (`creator_micro_tips`, `brave_pay_links`, `wallet_firewall`, `workers_ai_gemma`, `google_strawman_rentals`, `founder_treasury_onboarding`) has a kill switch, rollback criteria, and a rollback action. |
| **Prometheus + SLOs** | `GET /metrics` (text exposition 0.0.4) and `GET /api/v1/slo` | `atlas_http_requests_total`, `atlas_firewall_decisions_total{decision=...}`, `atlas_x402_quotes_total`, `atlas_active_leases`, `atlas_slo_availability_target 0.999`, `atlas_slo_p95_latency_ms_target 250`. |

### Real-world edge notes (friction we actually hit)

- **Same-origin self-fetch.** `GET /api/creator/discover?url=https://…/demo/creator` must not call itself on the same Worker (the subrequest can 404 or recurse). Atlas short-circuits the local demo document and only fetches SSRF-safe remote HTTPS URLs.
- **Edge WAF is not a Unicode name guard.** Cloudflare WAF can stop obvious injection, but ENS/SuiNS spoofing (bidi overrides, zero-width characters, mixed-script confusables, address poisoning) is an *application-layer* problem. `ValidateNameForDisplay` / `DetectAddressPoisoning` in C++20 (`brave_wallet::ens`) and the TypeScript twin run in the wallet and on Atlas before any tip or pay link is offered.
- **4 MB Worker script cap.** The official WaaP `/bridge.js` bundle is gzip+base64 embedded and decompressed on demand so API deploys stay under the limit.
- **DO migrations are one-shot.** The SQLite class is already live. Redeploys keep the existing `v1-strawman-agent-do` tag and never orphan `StrawmanAgentDO`.
- **AI binding is a permission, not a code path.** The `[ai]` binding is declared in `worker/wrangler.jsonc`. If a token cannot attach it, Atlas still serves quotes, flags, and metrics; `workersAi: false` is reported honestly on `/api/cf/edge-status`.
- **Extension popup windows are not tabs.** `chrome.tabs.query({ currentWindow: true })` can miss `/demo/creator` when the toolbar popup opens. Atlas discovery uses `lastFocusedWindow` plus a `chrome.scripting.executeScript` fallback.
- **Tests use the KV/memory fallback on purpose.** Unit tests do not spin a real Durable Object; `MemoryEdgeStore` is the bit-compatible twin of `ctx.storage.sql.exec`.

### Reading the edge plane

- **Brave Wallet / brave-core:** C++20 ENSIP-9/11/19 + anti-spoofing, Rust-to-C++ `sui_core_ffi` (no blind signing, `sui_evaluate_wallet_firewall`), `native/BUILD.gn.example`, and `native/brave_wallet_sui.mojom`. The browser core compiles with no Worker dependency.
- **Payments and treasury:** versioned REST JSON, feature flags with exit criteria, Prometheus metrics, published SLOs/SLIs, structured trace ids, and zero-fee founder/ambassador USDC flows.
- **Cloudflare Workers:** the reference shape here is Workers + KV + SQLite Durable Objects + Alarms + Workers AI + observability, including the edge cases above.

```bash
npm run worker:dev
# in another terminal:
cloudflared tunnel --url http://localhost:8787
```

Atlas also serves the HTTPS auth bridge (`/waap-bridge`, `/auth-bridge`), `POST /api/sponsor`, `/api/walrus/*`, ENS/MVR lookup, the Gas & IKA Tank, `/api/agent/*`, `/api/agents/:id/*`, `/api/ai/chat`, x402, `/api/mcp`, `/api/memory/*`, pay links, creator discovery, and ToS-compliant model hosting (`/api/providers/register`, `/api/v1/models`, `/api/v1/chat/completions`). Smoke: `/`, `/waap-bridge`, `/health`, `/api/cf/edge-status`, `/api/v1/flags`, `/metrics`, `/api/v1/slo`, `/api/v1/models`, `POST /api/tx/inspect`. Commands: [`worker/README.md`](worker/README.md).

## Cross-Chain Ambassador Bounty & Payout

An Ohio LLC hiring cross-chain ambassadors can pay them in protocol-gasless Circle USDC for open-source Brave Browser Wallet work (`brave/brave-core`, `arbuthnot-eth/*`, and other public GitHub PRs).

1. `POST /api/ambassadors/register` — GitHub handle plus a `.eth` (Sui coin type 784), `.sui`, or raw Sui payout alias. The Worker resolves the address through the existing ENS / SuiNS lookup.
2. `POST /api/bounties/create` — attach a GitHub PR URL and a USDC amount (≥ 0.01). When the URL is a public GitHub pull request, the Worker optionally reads `https://api.github.com/repos/{owner}/{repo}/pulls/{number}` and marks the bounty `pr_verified`.
3. **Prepare Zero-Fee Payout** (popup Agents tab, `POST /api/bounties/:id/prepare-payout`, or the MCP tool `prepare_ambassador_payout`) builds an **unsigned** `0x2::balance::send_funds` preview and an immutable audit receipt (LLC bounty ID, PR URL, recipient alias + Sui address, amount, timestamp) ready to pin to Walrus (`PUT /api/walrus/publish`) for bookkeeping, 1099-NEC, and W-8BEN records.
4. Brandon approves the draft in the Send tab with Passkey, Brave Wallet, or WaaP. Nothing is auto-signed.
5. `POST /api/bounties/:id/mark-paid` records the Sui `txDigest` and optional `walrusReceiptBlobId`.

MCP tools `list_ambassador_bounties` and `prepare_ambassador_payout` are available at `POST /api/mcp` so Cursor or Claude Code can operate the same workflow under a scoped AgentCap.

## Setup

```bash
git clone https://github.com/arbuthnot-eth/brave-sui-usdc.git
cd brave-sui-usdc
cp .env.example .env        # optional
npm install --legacy-peer-deps
npm test
npm run typecheck
npm run build
```

The packed extension is written to `dist/`.

Native libraries (optional, not required to load the extension):

```bash
cmake -S native/ens_multichain_cpp -B .tmp-native-build/ens
cmake --build .tmp-native-build/ens
ctest --test-dir .tmp-native-build/ens --output-on-failure
cargo test --manifest-path native/sui_core_ffi/Cargo.toml
```

### Environment variables

There is **no WaaP app ID**. Passki also uses none. This repo calls official `initWaaP` / `initWaaPSquid` with `environment`, `deferIframe`, and the documented socials — never the deprecated `initWaaPSui({ useStaging })`.

| Variable | Default | Purpose |
| --- | --- | --- |
| `VITE_SUI_NETWORK` | `mainnet` | `mainnet` or `testnet` |
| `VITE_WAAP_STAGING` | `false` | `true` to point WaaP at staging |
| `VITE_WAAP_BRIDGE_URL` | `https://atlas.imbibed.workers.dev` | HTTPS Worker origin for sign-in. Override with `http://localhost:8787` for local wrangler, or a trycloudflare.com URL. Set to `off` only to force the legacy in-extension iframe (broken in Brave). |
| `VITE_SPONSOR_URL` | `${VITE_WAAP_BRIDGE_URL}/api/sponsor` | Worker gas station: `POST { transactionBlockB64, sender, network, mode? }` → `{ signature, digest? }` |
| `VITE_CIRCLE_DENYLIST_URL` | _(empty)_ | Optional JSON deny list (array or `{ "addresses": [...] }`) |
| `VITE_SUI_GRPC_URL` | official fullnode | Override the primary gRPC-Web URL |
| `VITE_VAULT_PACKAGE_ID` | Testnet package when published | PersonalVault package id |

Ika network config comes from `getNetworkConfig('mainnet' \| 'testnet')` in `@ika.xyz/sdk`. No extra Ika API key is required. Do not invent or commit `AGENT_STORE_KEY`, `OPENROUTER_API_KEY`, or `NAUTILUS_ENCLAVE_SECRET_KEY`.

## Sign-in

The popup's primary CTA is **Continue with Passkey**. That opens the HTTPS Worker bridge at `https://atlas.imbibed.workers.dev` (`/auth-bridge` or `/waap-bridge`) and uses Sui native WebAuthn secp256r1 passkeys. **Connect Brave Wallet** uses Wallet Standard on that same HTTPS page. **Continue with WaaP** remains as a third option (started only after a click).

## Load unpacked in Brave

1. Build as above (`npm run build`).
2. Open `brave://extensions`.
3. Turn on **Developer mode**.
4. Click **Load unpacked** and select the `dist/` folder (not the repo root).
5. Start the Worker and (for real WaaP) a cloudflared HTTPS tunnel — see [`worker/README.md`](worker/README.md):
   `npm run worker:dev` and `cloudflared tunnel --url http://localhost:8787`.
6. Pin **Sui USDC**. The popup defaults to the deployed Worker at `https://atlas.imbibed.workers.dev`. Paste `http://localhost:8787` or a `*.trycloudflare.com` URL to override, then choose a sign-in method. Keep the HTTPS tab open to approve sends.

## Security notes

- Web3 keys never leave the chosen signer (passkey authenticator, Brave Wallet, or WaaP). This extension does not generate, import, or persist seed phrases or Ika user shares (the share seed is memory-only for DKG). Strawman agent secrets are sent only to the Worker runner and are wiped on revoke; they are never stored next to the session.
- The Wallet Standard inpage script cannot see keys; it only forwards sign requests.
- Local-first AI never sends vault plaintext off-device unless you enable **Share vault context with the Worker**. Local inference is pinned to localhost.
- Agents never auto-sign USDC. `draft_usdc_send` / `draft_zero_fee_usdc_send` are previews; `pay_x402_resource` can only spend inside a pre-authorized `sui::allowance` cap.
- Web4 portability is MCP + self-hosted open-weights only. Consumer AI subscriptions are not proxied, scraped, or resold. BYO metered API keys never touch this server.
- Extension CSP allows `wasm-unsafe-eval` (Ika WASM), WaaP frames at `https://waap.xyz` (and Silk aliases), Sui / Ika / Walrus HTTPS / WSS endpoints, and localhost Ollama (`127.0.0.1:11434`).
- DKG is not a gasless USDC transfer and may need a little SUI or the optional sponsor hook. USDC sends on mainnet — including x402 settlement — do not.

## Repository

Source of truth: [`https://github.com/arbuthnot-eth/brave-sui-usdc`](https://github.com/arbuthnot-eth/brave-sui-usdc).

```bash
git clone https://github.com/arbuthnot-eth/brave-sui-usdc.git
git push origin main    # no force-push
```
