# Upstream roadmap: passki and Brave Wallet

This repository is a working demonstration of how **Web3** (human-controlled keys and accounts) and **Web4** (autonomous but budgeted agents) can share one Circle USDC rail on Sui. The split is intentional:

- **Web3 belongs in [`arbuthnot-eth/passki`](https://github.com/arbuthnot-eth/passki) and Brave Wallet (`brave/brave-core`).** These are surfaces a person unlocks, inspects, and signs with.
- **Web4 is the agentic layer on top of that core.** Lastbook-style local AI, Cloudflare Agents, `AgentCap` + `sui::allowance`, the Gas & IKA Tank, Walrus / Seal / Nautilus, and x402 payments must never hold the root key.

The modules below are already implemented here. Each row is a concrete offer to upstream, not a slogan.

## Web3 — Human-Controlled Core (passki & Brave Wallet)

| Module in this repo | What it does | Upstream target | Suggested landing |
| --- | --- | --- | --- |
| Passkey sign-in (`@mysten/sui/keypairs/passkey`, Worker `/auth-bridge`) | WebAuthn secp256r1 Sui passkeys; private key never leaves the authenticator | passki first, then Brave Wallet “Continue with Passkey” | Reuse the HTTPS-bridge pattern so Chromium extension pages are not the WebAuthn parent |
| Wallet Standard + **Connect Brave Wallet** | Sui dapp discovery; secondary signer next to passkeys | Brave Wallet / `brave-core` | Keep Wallet Standard inpage script key-blind |
| Brave Solana ↔ Ika pairing | One Sui alias, a Solana address, and an Ika dWallet shown together | Brave Wallet (Brave Solana) + passki | Shared “multichain account” row in the wallet UI |
| WaaP social login | Third-path MPC social login; no seed | passki (already production) | Keep as optional, click-started only |
| Protocol-level gasless USDC (`0x2::balance::send_funds`, min 0.01 USDC) | Zero Sui gas Circle USDC on mainnet; “No network fee” badge | Brave Wallet send flow + passki | First-class USDC coin type, deny-list hook, SuiNS recipient resolution |
| ENSIP-9 / ENSIP-19 (`src/shared/ens*.ts`, `GET /api/ens/lookup`) | Universal username: Sui 784, ETH 60, BTC 0, SOL 501, reverse + primary, one-click sync | passki usernames; Brave Wallet account names | Single-call lookup; allow 64-hex ENSIP-19 labels |
| Ika dWallets (`@ika.xyz/sdk`) | 2PC-MPC BTC / ETH / SOL under the Sui owner; Ika does not sign USDC | passki (`dika` already documents the SDK) | Discover existing `DWalletCap`s; memory-only user-share seed |
| `native/ens_multichain_cpp` | C++20 ENSIP-9/19 resolver with sanitizer-clean unit tests | `brave-core` (C++ wallet / ENS stack) | Drop in as a static library; TS remains the extension reference |
| `native/sui_core_ffi` | Rust Sui helpers exposed through a C ABI to C++ | `brave-core` (Rust FFI next to other wallet rust crates) | Use the C ABI, not a JS bridge, inside Chromium |

These are the pieces a Brave user should see as “my wallet”: sign in, name, balances, send, receive, multichain addresses. They should stay human-gated even when Web4 agents are present.

## Web4 — Autonomous Agentic Layer

Web4 is allowed to *act*, not to *own*. Every spend goes through a capability the Web3 core already signed.

| Module in this repo | What it does | How it should sit next to passki / Brave Wallet | Notes |
| --- | --- | --- | --- |
| Local-first AI (`src/shared/local-ai.ts`, Ask AI tab) | Offline BM25 retrieval with exact Walrus / memory citations; optional localhost Gemma/Ollama; optional Worker AI | A Brave Wallet “Ask” drawer that is local-first by default | Never ship vault plaintext to a cloud model unless the user opts in. Pinned-host allowlist only (`127.0.0.1`, `localhost`, `::1`). |
| Cloudflare Agents (`StrawmanAgentDO`) | Per-`AgentCap` Durable Object: chat, audit log, tank schedule, lookup cache. KV fallback if DO is unavailable | Optional hosted runtime; the wallet remains useful offline | Do not add the `agents` npm package to the MV3 bundle |
| `AgentCap` + `sui::allowance` (`move/personal_vault`, Agents tab) | Scoped, expiring, revocable strawman keys with a USDC cap | Brave Wallet “connected agents” panel, passki policy objects | Root key never copied. Scopes: `READ_VAULT`, `WRITE_STORAGE`, `READ_MEMORY`, `APPEND_MEMORY`, `SPEND_USDC` |
| Personal Gas & IKA Tank | Monthly USDC budget split into SUI / IKA, auto-top-up, alias caps | A Brave Wallet “gas tank” funded in USDC | Agents can watch the threshold; they cannot refill without a signed top-up |
| Walrus + Seal + Nautilus | Encrypted personal vault / memory; TEE-attested lookup receipts; swarm fan-out | Private storage and verified lookup behind the Web3 account | Intent messages are BCS + Ed25519; signatures must not be invalidated by later metadata |
| **x402 zero-fee Sui USDC** (`src/shared/x402.ts`, `/api/x402/*`) | HTTP `402 Payment Required` with `scheme: "exact"` on `sui:mainnet` / `sui:testnet`. `X-PAYMENT` carries a gasless `send_funds` proof and an AgentCap budget check. Replays and over-budget spends are rejected. | The Web4 payment rail for agent-to-service settlement; the Web3 wallet still originates the allowance | Minimum 0.01 USDC. Tool: `pay_x402_resource`. Response header: `X-PAYMENT-RESPONSE` |
| **Portable MCP server** (`POST /api/mcp`) | JSON-RPC 2.0 Streamable HTTP tools for official AI clients, gated by `AgentCap` | A “Use Anywhere” panel in Brave Wallet / passki that copies Cursor and Claude Code config | ToS-compliant: the subscription stays in the official app. Never proxy Claude, ChatGPT, or Cursor. |
| **Open-weights x402 model hosting** (`/api/providers/register`, `/api/v1/*`) | Self-hosted ollama / vLLM / llama.cpp / SGLang / Nautilus hosts earn zero-fee Sui USDC | Optional “Host a model, get paid” card next to the agent panel | Reject consumer subscription domains. BYO keys are client-direct only and are never stored. |

### x402 and why it is Web4

x402 is not a new token and not a new chain. It is HTTP settlement on the same zero-fee Sui USDC path the human wallet already uses. An unpaid `GET /api/x402/resource` returns a payment requirement (`exact`, Circle USDC, recipient, amount ≥ 0.01, expiry). A scoped agent may attach `X-PAYMENT` and continue only inside its remaining `sui::allowance`. That is the contract: **Web3 authorizes, Web4 spends what was authorized.**

### ToS-compliant portability

Web4 agents should be usable from the user's existing AI subscription, but only in the official client. The MCP server at `POST /api/mcp` is the compliant path: Cursor, Claude Code, or Claude Desktop keeps the subscription, and calls our scoped tools. The model router at `/api/v1/chat/completions` pays self-hosted open-weights operators in USDC. Registering `claude.ai`, `chatgpt.com`, `cursor.com`, or similar consumer hosts is rejected. A personal OpenRouter (or other official) API key is used only inside that vendor's client — this Worker never stores or proxies it.

## Suggested implementation order for upstream

1. **Brave Wallet / passki (Web3):** gasless `send_funds` USDC, passkey + Wallet Standard sign-in, ENSIP-9/19 username, Ika / Brave Solana account row, then the C++ / Rust native libraries.
2. **passki policy objects (Web3→Web4 hinge):** `AgentCap` scopes and official `sui::allowance` so a human can cap an agent without sharing a key.
3. **Wallet-adjacent Web4:** local-first Ask AI (offline default), Gas & IKA Tank, Walrus vault citations.
4. **Hosted Web4:** Strawman Durable Object / Worker tool-router, Nautilus-attested lookup, x402 paywall negotiation, portable MCP, and self-hosted open-weights model hosting.

## What should not be upstreamed as-is

- Worker-specific KV IDs, Cloudflare account bindings, or any secret (`AGENT_STORE_KEY`, `OPENROUTER_API_KEY`, `NAUTILUS_ENCLAVE_SECRET_KEY`, sponsor keys).
- Demo merchant addresses and default `X402_PAY_TO`.
- The MV3 popup styling and tab layout — take the flows, not the chrome.

## Related repos

- This repo: [`arbuthnot-eth/brave-sui-usdc`](https://github.com/arbuthnot-eth/brave-sui-usdc)
- Passkeys and production WaaP / Ika flows: [`arbuthnot-eth/passki`](https://github.com/arbuthnot-eth/passki)
- Ika SDK notes: [`arbuthnot-eth/dika`](https://github.com/arbuthnot-eth/dika)
- Brave Wallet: [`brave/brave-core`](https://github.com/brave/brave-core)
- ENSIP-19 draft notes in this repo: [`docs/ensip-non-evm-reverse.md`](ensip-non-evm-reverse.md)
