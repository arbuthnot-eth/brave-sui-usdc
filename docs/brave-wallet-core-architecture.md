# Brave Wallet Web3 Core — Engineering Brief

This document is a drop-in map from this repository's native libraries to
[`brave/brave-core`](https://github.com/brave/brave-core) `components/brave_wallet/`.
It is written for a Brave Wallet Core hiring manager or staff engineer: no
roadmap poetry, no extra surface area.

The line in the sand is sharp:

- **Web3** lives in the browser process. It is memory-safe, has zero
  external network bloat, and never phones an agent runtime. A human holds
  the keys and confirms every spend.
- **Web4** is an *optional, opt-in* layer outside `brave-core`: MCP,
  x402, Walrus, Durable Objects, strawman `AgentCap`s. It must not leak
  into the wallet core's signing path.


## 0. Three-team reading guide (Brave, Stripe Atlas, Cloudflare FDE)

This repository is one product with three review surfaces:

- **Brave Web3 Core** — sections 1–4 below. Memory-safe C++20 (`brave_wallet::ens`, BIP/EIP/ENSIP-9/11/19, anti-spoofing) and Rust-to-C++ FFI (`sui_core_ffi`, no blind signing, local wallet firewall), wired through `native/BUILD.gn.example` and `native/brave_wallet_sui.mojom`. User privacy is the default: the browser core never phones Atlas to sign.
- **Stripe Atlas / Full-Stack Edge** — versioned REST JSON (`X-API-Version: 2026-11-30`, `X-Request-Id`), feature flags with explicit rollback criteria and kill switches (`GET /api/v1/flags`), Prometheus `/metrics` plus published SLOs/SLIs (`GET /api/v1/slo`, availability 0.999, p95 250 ms), and zero-fee founder/ambassador USDC treasury flows.
- **Cloudflare Senior Forward Deployed Engineer** — the Atlas reference architecture in the README and in §0a is a reusable Developer Platform implementation: Workers, KV, SQLite Durable Objects + Alarms, Workers AI Google Gemma, security, and observability, including real edge friction (same-origin self-fetch, WAF vs. application-layer Unicode guards, 4 MB script limits, one-shot DO migrations).

The live hostname remains `https://sui-usdc-worker.brandon-arbuthnot.workers.dev`. The product name is **Atlas** (`service: "atlas"`, `legacyService: "sui-usdc-worker"`).

## 0a. Atlas Cloudflare Reference Architecture

```
Brave Wallet (Web3 core)  <-->  Atlas Edge Plane (Cloudflare)  <-->  Sui / ENS / Walrus / Workers AI
   C++20 + Rust FFI              Workers + KV + SQLite DO             0x2::balance::send_funds
   Confirmation sheet            Alarms, flags, /metrics, Gemma       ENSIP-19 / MVR / x402
```

| Binding | ID / name | Role |
| --- | --- | --- |
| Worker script | `sui-usdc-worker` (do not rename) | HTTPS edge, `/api` and `/api/v1` contracts |
| KV | `AGENT_STORE` `c659a2c0949f4eef9388a5a390de68f9` | Fallback + durable documents |
| SQLite DO | `StrawmanAgentDO` `0e4878d67d604628b3d57250f56a71ac` | `leases`, `x402_receipts`, `tank_ledger`, `firewall_audit`, `feature_flags`; `alarm()` expires leases |
| AI | binding `AI` | `@cf/google/gemma-4-26b-a4b-it` and current Gemma-family models |

**Edge notes that belong in a reference architecture, not a footnote:**

1. **Same-origin self-fetch.** Discovering `/demo/creator` through `/api/creator/discover` must short-circuit. A Worker fetching its own URL is a classic production foot-gun (404s, recursion, or burned subrequest budget).
2. **WAF vs. application-layer Unicode guardrails.** A Cloudflare WAF is necessary and insufficient for name security. Homograph, bidi, and zero-width spoofs are rejected by `ValidateNameForDisplay` in the wallet core and again on Atlas before a tip or pay link is shown. Security is layered; it is not "the edge will catch it."
3. **Script size and bindings.** Official WaaP `bridge.js` is gzip-embedded to stay under the 4 MB API upload cap. Deployments keep the existing DO migration tag. The `AI` binding is declared in `worker/wrangler.jsonc`; status is reflected on `GET /api/cf/edge-status` rather than assumed.


## 1. `native/ens_multichain_cpp/` → `components/brave_wallet/browser/ens_resolver_task.*`

The C++20 library is a self-contained, brave-core-idiomatic subset of what
`EnsResolverTask` already does, plus the gaps this repo was built to close.

| This repo (`brave_wallet::ens`) | brave-core landing zone | What it adds |
| --- | --- | --- |
| `KeccakHash` (dsbyte `0x01`, not NIST SHA3) | Existing `KeccakHash` in wallet utilities | Same domain; no second hash |
| `Namehash` / `DnsEncode` | `ens_resolver_task` name prep | 63-byte label and 255-byte DNS caps; 64-hex ENSIP-19 labels via `NamehashAllowLongLabels` only |
| `EncodeCoinAddress` / `DecodeCoinAddress` | `addr(bytes32,uint256)` encode/decode | Sui `784`, Solana `501`, BTC `0`, ETH `60`, **ENSIP-11 L2s** |
| `EvmChainIdToCoinType` / `CoinTypeToEvmChainId` | Missing in current `brave-core` ENS PRs | `0x80000000 \| chain_id` for Base `8453`, Arbitrum `42161`, Optimism `10`, Polygon `137`; mainnet `1` stays coin type `60` |
| `EncodeAddrCalldata` / `EncodeSetAddrCalldata` / `EncodeMulticallCalldata` | Public Resolver calldata | Existing selectors `0xf1cb7e06`, `0x8b95dd71`, `0xac9650d8` |
| `EncodeTextCalldata` / `EncodeSetTextCalldata` / `DecodeAbiString` | Public Resolver `text` / `setText` | Selectors `0x59d1d43c` / `0x10f13a8c`. Strict 32-byte word bounds; rejects `0xffffffff` offsets and truncated payloads. Enables `mvr.version`, `mvr.sui`, `mvr.abi`, `mvr.idl`, `mvr.walrus` without heap bloat |
| `ParseOffchainLookup` | ERC-3668 CCIP-Read in `ens_resolver_task` | HTTPS-only gateways; rejects `file://`, `http://`, loopback (`127.0.0.1`, `localhost`) |
| `BuildReverseNode` / `VerifyForwardReverseMatch` | ENSIP-19 reverse + forward verify | EVM `*.addr.reverse`; Sui `<64-hex>.310.reverse`; Solana `<64-hex>.1f5.reverse`; constant-time compare |
| `ValidateNameForDisplay` / `DetectAddressPoisoning` | Confirmation-sheet name + address guard | Rejects bidi overrides, zero-width / invisible chars, controls, empty labels, mixed-script / raw non-ASCII confusables; flags punycode `xn--` as a warning; detects classic prefix+suffix address poisoning |

This is the concrete extension of Brandon's open `brave-core` ENS work:

- [#41748](https://github.com/brave/brave-core/pull/41748)
- [#41825](https://github.com/brave/brave-core/pull/41825)
- [#41826](https://github.com/brave/brave-core/pull/41826)

Those PRs established ENSIP-9 coin-type `addr` records and the resolver
task shape. The library here is the next patch set: Sui `784`, Solana
`501`, ENSIP-11 L2 coin types, ERC-3668 URL hardening, ENSIP-19 reverse
verification, and MVR `text` records — all of which compile with
`-std=c++20 -O2 -Wall -Wextra -Werror -fsanitize=address,undefined` under
both `g++` and `clang++`.

The unit test (`tests/ens_multichain_unittest.cc`) is the review artifact:
known EIP-137 namehashes, official Bech32 / Base58 vectors, adversarial
malformed ABI, overflow offsets, and a deterministic microbenchmark for
`Namehash`, `DnsEncode`, and `EncodeMulticallCalldata`. Nothing in this
library talks to the network. `EnsResolverTask` keeps the JSON-RPC /
CCIP-Read I/O; this code only hashes, encodes, and validates.

Drop path:

```
native/ens_multichain_cpp/include/brave_wallet/ens_multichain.h
native/ens_multichain_cpp/src/ens_multichain.cc
native/ens_multichain_cpp/src/keccak256.cc
        │
        ▼
components/brave_wallet/browser/ens_multichain.h
components/brave_wallet/browser/ens_multichain.cc
components/brave_wallet/browser/ens_resolver_task.{h,cc}   # call sites only
```

No Chromium `//third_party` additions. No viem, no ethers, no RTTI.

## 2. `native/sui_core_ffi/` → `components/brave_wallet/rust/` + `SuiTxManager`

Modeled on the existing `components/brave_wallet/rust/` FFI pattern:
Rust owns the cryptographic and BCS logic; a tiny C ABI never panics
across the boundary (`catch_unwind` → `SUI_FFI_*` status codes); a C++20
RAII header (`brave_wallet::sui`) is the only thing `SuiTxManager` should
include.

| C ABI / C++ wrapper | Role in `SuiTxManager` |
| --- | --- |
| `sui_normalize_address` / `NormalizeAddress` | Strict 32-byte `0x` + 64 hex. Caller-owned output buffer. |
| `sui_build_gasless_usdc_send_intent` / `BuildGaslessUsdcSendIntent` | Deterministic BCS preview of protocol-level **zero-fee** Circle USDC `0x2::balance::send_funds` plus a Blake2b-256 digest. Enforces the 10,000 base-unit (0.01 USDC) minimum and the mainnet Circle USDC type. |
| `sui_verify_gasless_usdc_transfer_bounds` / `VerifyGaslessUsdcTransferBounds` | Strict BCS re-parse of that intent: target, coin type, addresses, amount, no trailing bytes. The wallet can re-validate a preview before the human confirms. |
| `sui_verify_nautilus_envelope` / `VerifyNautilusEnvelope` | RFC-8032 Ed25519 verification of a Sui Nautilus `IntentMessage { intent, timestamp_ms, payload }`. Official Mysten weather vector is a unit test. |
| `sui_decode_nautilus_intent_scope` / `DecodeNautilusIntentScope` | Extracts `intent_scope` and `timestamp_ms` into caller-owned out-params. **No allocation crosses the FFI boundary.** |
| `sui_inspect_gasless_usdc_tx` / `InspectGaslessUsdcTx` | Pre-sign confirmation preview: official Circle USDC only, exact `0x2::balance::send_funds` target, zero/self-transfer/gas-cap checks, integer-math `"1.00 USDC"` formatting, deterministic summary, and the same Blake2b-256 digest the signer will see. Caller-owned summary buffer (NUL-terminated). |
| `ByteView` (`std::string_view` / `std::span`) | Non-owning view helper so C++ call sites do not copy into `std::string` just to call C. |

`SuiTxManager` (new, next to `EthTxManager` / `SolanaTxManager`) should:

1. Build the unsigned `send_funds` intent in Rust.
2. Run `InspectGaslessUsdcTx` and show the structured preview (recipient,
   exact USDC amount, `$0.00 (Gas Sponsored)`, Move target, permission
   scope, intent digest) in the confirmation bubble. Never auto-sign.
3. Re-run `VerifyGaslessUsdcTransferBounds` on the bytes about to be signed.
4. Hand the payload to the existing Brave Wallet signer (passkey, hardware,
   or imported key). The FFI never holds a private key.

Adversarial coverage (`tests/sui_core_ffi_unittest.cc` + `cargo test`):
null pointers, zero lengths, truncated BCS, amount below the protocol
minimum, flipped signature bits, wrong enclave key. The C++ integration
test is compiled with ASan/UBSan against the Rust staticlib; every out
buffer is caller-owned, so there is no allocator mixing and no leak.

Drop path:

```
native/sui_core_ffi/src/lib.rs
native/sui_core_ffi/include/brave_wallet/sui_core_ffi.h
native/sui_core_ffi/include/brave_wallet/sui_core.h
        │
        ▼
components/brave_wallet/rust/src/sui_core.rs      # or a sui_core crate)
components/brave_wallet/rust/lib.rs               # cxx / c-abi exports
components/brave_wallet/browser/sui_core.h        # RAII header
components/brave_wallet/browser/sui_tx_manager.*  # new manager
```

## 3. Web3 vs Web4 boundary

```
┌─────────────────────────────────────────────────────────────┐
│  Web3 — brave-core / this repo's native/                    │
│  Human-controlled. In-process. No agent runtime.            │
│                                                             │
│  passkeys, Brave Wallet, Wallet Standard                    │
│  ens_multichain_cpp  (ENSIP-9/11/19, ERC-3668, MVR text)    │
│  sui_core_ffi        (gasless USDC BCS, Nautilus verify,    │
│                       local wallet firewall)                │
│  SuiTxManager confirmation UI                               │
└──────────────────────────────┬──────────────────────────────┘
                               │ optional, user-opt-in
                               ▼
┌─────────────────────────────────────────────────────────────┐
│  Web4 — this repo's Worker + extension UI, NOT brave-core   │
│                                                             │
│  POST /api/mcp          portable MCP tools (official AI     │
│                         clients; never a subscription proxy)│
│  GET  /api/mvr/resolve  Mysten MVR + ENS contract registry  │
│  POST /api/tx/inspect   same USDC / send_funds / anti-spoof │
│                         preview the native FFI produces     │
│  GET  /demo/creator     live micro-tip + x402 article       │
│  GET  /api/creator/discover  SSRF-safe page identity        │
│  GET  /pay              Brave Pay Links (digest when payer  │
│                         is known; official WaaP sign-in)    │
│  /api/x402/*            HTTP 402 over zero-fee Sui USDC     │
│  StrawmanAgentDO        Durable Objects / KV, AgentCap      │
│  Walrus + Seal          encrypted vault, not in the browser │
│                         signing path                        │
└─────────────────────────────────────────────────────────────┘
```

Rules that must survive a `brave-core` review:

1. **The browser core must compile and sign with no Worker, no MCP, no
   Durable Object, and no x402 dependency.** `native/` already does.
2. **Web4 may call Web3 helpers; Web3 must never call Web4.** A strawman
   agent can ask the Worker to *draft* a `send_funds` intent. Only the
   Web3 wallet confirms it. MCP tool `draft_zero_fee_usdc_send` returns
   `autoSign: false` and that is not negotiable.
3. **No consumer-AI ToS violation in either layer.** The MCP server is a
   tool endpoint for the user's official client (Cursor, Claude Code,
   ChatGPT MCP). It does not proxy, scrape, or resell Claude Pro, ChatGPT
   Plus, or Cursor Pro.
4. **Memory safety is a release condition, not a nice-to-have.** C++ is
   built with ASan/UBSan; Rust does not panic across FFI; every buffer
   the C ABI writes is caller-owned.

The live Atlas edge (`https://sui-usdc-worker.brandon-arbuthnot.workers.dev`,
script name unchanged) is the Web4 demonstration, not a prerequisite for
merging the native libraries. `GET /api/mvr/resolve` and the `mvr_resolve_contract` MCP tool
exist so an agent can resolve `@org/pkg` or `pkg.org.eth` to a verified
package id — still read-only, still outside the signer.


## 3a. Drop-in build + Mojo blueprint

Concrete wiring files live next to the libraries so a `brave-core` reviewer
does not have to invent the build graph:

- [`native/BUILD.gn.example`](../native/BUILD.gn.example) — `source_set("ens_multichain")` and `source_set("sui_core")` / `sui_tx_manager` under `components/brave_wallet/browser/`, plus the Rust staticlib landing under `components/brave_wallet/rust/`. No `//third_party` additions.
- [`native/brave_wallet_sui.mojom`](../native/brave_wallet_sui.mojom) — `SuiTxManager.InspectGaslessUsdcTx` and `EnsDisplayGuard` for the confirmation sheet. There is deliberately no `Sign()` method; approval stays on the existing keyring / hardware / passkey path.

Copy those two files into `components/brave_wallet/common/` and
`components/brave_wallet/browser/BUILD.gn` as annotated. The extension
Send sheet and the Worker `POST /api/tx/inspect` route implement the
same preview contract in TypeScript so reviewers can exercise the UX
before the Mojo land, but they are not a dependency of the native
libraries.

`sui_evaluate_wallet_firewall` / `EvaluateWalletFirewall` is the local-first
spend policy (per-tx cap, daily cap, first-time recipient, lookalike,
`send_funds` only). The TypeScript twin (`src/shared/walletFirewall.ts`)
must stay bit-compatible. Decision values are written to caller-owned
outs; the function returns `SUI_FFI_OK` or an argument error.

Official WaaP (`@human.tech/waap-sdk` 2.4.2) is a Web3 signer on HTTPS
pages, not a `brave-core` library. EVM (`initWaaP()`, EIP-1193) signs
ENS / EIP-191 / EIP-712; Sui (`initWaaP({ chain: 'sui' })`) signs
`send_funds`. Multi-chain pages use `initWaaPSquid`. It is distinct from
passkeys (secp256r1) and Ika dWallets.

## 4. What a first `brave-core` PR should contain

A single, reviewable PR:

1. Land `ens_multichain.{h,cc}` next to `ens_resolver_task` and wire
   ENSIP-11 + ENSIP-19 + hardened CCIP-Read + `text`/`setText`, plus
   `ValidateNameForDisplay` / `DetectAddressPoisoning`.
2. Land the `sui_core` Rust crate and C++ RAII header, including
   `sui_inspect_gasless_usdc_tx` and `sui_evaluate_wallet_firewall`. Do **not** land `SuiTxManager` UI in
   the same PR unless the FFI is already reviewed. Use
   `native/BUILD.gn.example` and `native/brave_wallet_sui.mojom` as the
   wiring map.
3. Bring the unit tests and sanitizer flags with the code. Do not
   "add tests later."
4. Leave MCP, x402, Walrus, and Durable Objects in this repository.
   Link this brief from the PR description so the boundary is explicit.

That is the whole argument: small, tested, memory-safe C++ and Rust that
extends work already in flight, with a hard wall between the wallet core
and the agentic layer.
