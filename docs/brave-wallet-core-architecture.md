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

The live hostname remains `https://atlas.imbibed.workers.dev`. The product name is **Atlas** (`service: "atlas"`, `legacyService: "sui-usdc-worker"`).

## 0a. Atlas Cloudflare Reference Architecture

```
Brave Wallet (Web3 core)  <-->  Atlas Edge Plane (Cloudflare)  <-->  Sui / ENS / Walrus / Workers AI
   C++20 + Rust FFI              Workers + KV + SQLite DO             0x2::balance::send_funds
   Confirmation sheet            Alarms, flags, /metrics, Gemma       ENSIP-19 / MVR / x402
```

| Binding | ID / name | Role |
| --- | --- | --- |
| Worker script | `atlas` at `https://atlas.imbibed.workers.dev` | HTTPS edge, `/api` and `/api/v1` contracts |
| KV | `AGENT_STORE` `883b53cca0be456bbf8fe1c320d1a123` (`atlas-agent-store`) | Fallback + durable documents |
| SQLite DO | `StrawmanAgentDO` on script `atlas` (`v1-strawman-agent-do`) | `leases`, `x402_receipts`, `tank_ledger`, `firewall_audit`, `feature_flags`; `alarm()` expires leases |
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
| `KeccakHash` (dsbyte `0x01`, not NIST SHA3) | `KeccakHash()` in `components/brave_wallet/common/hash_utils.h` | Not ported: upstream already has it (and `Namehash()`, `Blake2bHash<N>()`) |
| `Namehash` / `DnsEncode` | `Namehash()` in `common/hash_utils.h`; DNS encoding in `ens_resolver_task.cc` | 63-byte label and 255-byte DNS caps; 64-hex ENSIP-19 labels via `NamehashAllowLongLabels` only |
| `EncodeCoinAddress` / `DecodeCoinAddress` | `ens_address_utils.{h,cc}` from [#41748](https://github.com/brave/brave-core/pull/41748) | Adds Sui `784` (not in upstream `mojom::CoinType` yet) on top of #41748's BTC/ETH/SOL/FIL/ADA/DOT/ZEC records |
| `EvmChainIdToCoinType` / `CoinTypeToEvmChainId` | `GetEnsCoinType()` in #41748 | Same ENSIP-11 rule and the same `0x7fffffff` chain-id bound: returns `nullopt` for chain id `0` and ids `> 0x7fffffff` (they would alias other coin types). Adds the ENSIP-19 default EVM coin type `0x80000000` (`kDefaultEvm`, `<addr>.default.reverse`) |
| `EncodeAddrCalldata` / `EncodeSetAddrCalldata` / `EncodeMulticallCalldata` | Public Resolver calldata | Existing selectors `0xf1cb7e06`, `0x8b95dd71`, `0xac9650d8` |
| `EncodeTextCalldata` / `EncodeSetTextCalldata` / `DecodeAbiString` | Public Resolver `text` / `setText` | Selectors `0x59d1d43c` / `0x10f13a8c`. Strict 32-byte word bounds; rejects `0xffffffff` offsets and truncated payloads. Enables `mvr.version`, `mvr.sui`, `mvr.abi`, `mvr.idl`, `mvr.walrus` without heap bloat |
| `ParseOffchainLookup` | `OffchainLookupData::ExtractFromEthAbiPayload` in `ens_resolver_task.h` | Strict ABI bounds (offsets relative to the array body, verified byte-for-byte against viem `encodeErrorResult`); drops unsafe gateway URLs instead of failing the whole lookup |
| `IsSafeCcipReadGatewayUrl` / `BuildCcipReadRequest` | `EnsResolverTask::FetchOffchainData()` | Upstream accepts any `GURL` with `SchemeIsCryptographic()` and takes the **first** valid URL (`TODO(apaymyshev)`: EIP-3668 step 9). This adds: EIP-3668 step-5 sender check, `{sender}`/`{data}` substitution with post-substitution re-validation, GET/POST selection, an 8 KiB URL cap, and an SSRF policy rejecting userinfo, backslashes, `localhost`/`.local`/`.internal`/`.home.arpa`, IPv4 in every WHATWG form (`2130706433`, `0x7f.1`, octal) and all IPv6 literals. Callers iterate `url_index` for failover |
| `BuildReverseNode` / `VerifyForwardReverseMatch` | ENSIP-19 reverse + forward verify | EVM `*.addr.reverse`; Sui `<64-hex>.310.reverse`; Solana `<64-hex>.1f5.reverse`; constant-time compare |
| `ValidateNameForDisplay` | Confirmation-sheet name guard | Rejects bidi controls (incl. ALM U+061C), zero-width chars and word joiner, default-ignorable padding (soft hyphen, CGJ, variation selectors, tag characters, Hangul fillers), UTS-46 alternate dots (U+3002 / U+FF0E / U+FF61), controls, empty labels, invalid / overlong / surrogate UTF-8, mixed-script and raw non-ASCII confusables; flags punycode `xn--` as a warning |
| `DetectAddressPoisoning` / `DetectAddressPoisoningInList` / `ShortenAddressForDisplay` | Send form + address book | 4+4 prefix/suffix lookalikes for hex (EIP-55 case-insensitive), bech32/bech32m (`bc1q`/`bc1p`/`tb1` stripped so the HRP is never "matched entropy"), and case-sensitive Base58. `ShortenAddressForDisplay` implements the [brave-browser#47416](https://github.com/brave/brave-browser/issues/47416) test plan (`bc1qar0s***5mdq`) |

This is the concrete extension of Brandon's open `brave-core` ENS work:

- [#41748](https://github.com/brave/brave-core/pull/41748)
- [#41825](https://github.com/brave/brave-core/pull/41825)
- [#41826](https://github.com/brave/brave-core/pull/41826)

Those PRs (tracked in [brave-browser#61869](https://github.com/brave/brave-browser/issues/61869))
add ENSIP-9/11 coin-type `addr(bytes32,uint256)` lookups on top of the
ENSIP-23 Universal Resolver work in brave-core#40950. The library here
prototypes the follow-ups: EIP-3668 gateway failover and SSRF policy,
ENSIP-19 reverse verification, Sui `784`, and MVR `text` records. It
compiles with `-std=c++20 -Wall -Wextra -Werror -Wpedantic -Wshadow
-Wconversion -Wsign-conversion -Wold-style-cast` (plus clang's
`-Wshorten-64-to-32`) and `-fsanitize=address,undefined` under both `g++`
and `clang++`.

The unit test (`tests/ens_multichain_unittest.cc`, 18 cases / 444
assertions) is the review artifact: known EIP-137 namehashes, official
Bech32 / Base58 vectors, viem-generated OffchainLookup golden vectors,
~50 SSRF URL cases, ENSIP-11 boundary chain ids, a 20,000-iteration
deterministic mutation fuzz of every parser under ASan/UBSan, and a
deterministic microbenchmark for
`Namehash`, `DnsEncode`, and `EncodeMulticallCalldata`. Nothing in this
library talks to the network. `EnsResolverTask` keeps the JSON-RPC /
CCIP-Read I/O; this code only hashes, encodes, and validates.

Drop path:

```
native/ens_multichain_cpp/include/brave_wallet/ens_multichain.h
native/ens_multichain_cpp/src/ens_multichain.cc
native/ens_multichain_cpp/tests/ens_multichain_unittest.cc
        │
        ▼
components/brave_wallet/browser/ens_multichain.h          # static_library("browser")
components/brave_wallet/browser/ens_multichain.cc
components/brave_wallet/browser/ens_multichain_unittest.cc # source_set("unit_tests")
components/brave_wallet/browser/ens_resolver_task.{h,cc}   # call sites only
```

`keccak256.cc` is not ported (use `common/hash_utils.h`). Upstream, the
string/URL helpers become `base::` / `GURL` / `url::HostIsIPAddress`
calls; the standalone versions exist so CI can build without Chromium.
No `//third_party` additions. No viem, no ethers, no RTTI.

## 2. `native/sui_core_ffi/` → `components/brave_wallet/browser/sui/rust/` + `SuiTxManager`

brave-core has no `components/brave_wallet/rust/` directory. Wallet Rust
lives in `components/brave_wallet/common/lib.rs` (`rust_static_library("rust_lib")`
with `cxx_bindings = [ "lib.rs" ]`) and per chain in
`components/brave_wallet/browser/zcash/rust/` (`group("rust")` +
`rust_static_library("rust_lib")` + header/impl `source_set`s). A Sui
port would mirror the zcash layout under `browser/sui/rust/` and expose
the API through a `#[cxx::bridge]`.

The standalone crate keeps a plain C ABI so the C++ test needs no cxx
build step, but holds it to the same bar: every entry point is
`unsafe extern "C"` with a `# Safety` contract, `#![deny(unsafe_op_in_unsafe_fn,
clippy::undocumented_unsafe_blocks, clippy::arithmetic_side_effects)]`,
`std::ffi::c_char` (not `i8`, which is wrong on ARM), `(NULL, 0)` spans
handled without `slice::from_raw_parts(NULL, 0)` UB, lengths above
`isize::MAX` rejected, unaligned out-params written with
`write_unaligned`, and `catch_unwind` as defense in depth (Chromium builds
Rust with `panic = "abort"`, so the code paths themselves are panic-free).
`cargo clippy --all-targets -- -D warnings` is clean and runs in CI.

| C ABI / C++ wrapper | Role in `SuiTxManager` |
| --- | --- |
| `sui_normalize_address` / `NormalizeAddress` | Strict 32-byte `0x` + 64 hex. Caller-owned output buffer. |
| `sui_build_gasless_usdc_send_intent` / `BuildGaslessUsdcSendIntent` | Deterministic BCS preview of protocol-level **zero-fee** Circle USDC `0x2::balance::send_funds` plus a Blake2b-256 digest. Enforces the 10,000 base-unit (0.01 USDC) minimum and the mainnet Circle USDC type. |
| `sui_verify_gasless_usdc_transfer_bounds` / `VerifyGaslessUsdcTransferBounds` | Strict BCS re-parse of that intent: **canonical (minimal) ULEB128 only** (otherwise two byte strings describe one transfer with two digests), lengths ≤ u32, target, coin type, non-zero addresses, amount, no trailing bytes. |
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

Adversarial coverage (`tests/sui_core_ffi_unittest.cc`, 7 cases / 266
assertions, plus 16 `cargo test` cases): null pointers, `(NULL, 0)` and
`SIZE_MAX` spans, embedded NULs in `std::string_view` (the wrapper used
to validate the truncated prefix), invalid UTF-8, non-canonical ULEB128,
every BCS truncation, zero addresses, unaligned out-params, amount below
the protocol minimum, flipped signature bits, wrong enclave key, and
fail-closed wrapper defaults (`EvaluateWalletFirewall` reports
`SUI_FFI_FW_BLOCK` on any error). The C++ test runs under ASan/UBSan
with both `g++` and `clang++`; every out buffer is caller-owned, so there
is no allocator mixing and no leak.

Drop path:

```
native/sui_core_ffi/src/lib.rs
native/sui_core_ffi/include/brave_wallet/sui_core_ffi.h
native/sui_core_ffi/include/brave_wallet/sui_core.h
        │
        ▼
components/brave_wallet/browser/sui/rust/lib.rs       # #[cxx::bridge] exports
components/brave_wallet/browser/sui/rust/BUILD.gn     # mirrors zcash/rust/BUILD.gn
components/brave_wallet/browser/sui/rust/sui_core.h   # value-type C++ wrapper
components/brave_wallet/browser/sui/sui_tx_manager.*  # next to the Solana/BTC managers
```

Dependencies: `//brave/third_party/rust/blake2b_simd/v1` and
`//brave/third_party/rust/hex/v0_4` are already vendored (or use
`Blake2bHash<32>()` from `common/hash_utils.h` on the C++ side). There is
no vendored ed25519 crate, so Nautilus verification should move to
BoringSSL `ED25519_verify` in C++ rather than adding `ed25519-dalek`.
Sui itself also needs `SUI = 784` in `mojom::CoinType`
(`common/mojom/brave_wallet_common.mojom`) and a `SuiTxData` arm in
`TxDataUnion` -- a product decision for the Brave Wallet team, not
something to send unsolicited.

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

The live Atlas edge (`https://atlas.imbibed.workers.dev`) is the Web4
demonstration, not a prerequisite for merging the native libraries. `GET /api/mvr/resolve` and the `mvr_resolve_contract` MCP tool
exist so an agent can resolve `@org/pkg` or `pkg.org.eth` to a verified
package id — still read-only, still outside the signer.


## 3a. Drop-in build + Mojo blueprint

Concrete wiring files live next to the libraries so a `brave-core` reviewer
does not have to invent the build graph:

- [`native/BUILD.gn.example`](../native/BUILD.gn.example) — additions to the existing `static_library("browser")` and `source_set("unit_tests")` in `components/brave_wallet/browser/BUILD.gn`, a new `browser/sui/rust/BUILD.gn` modeled on `browser/zcash/rust/BUILD.gn`, and the existing `mojom("mojom")` target in `common/BUILD.gn`.
- [`native/brave_wallet_sui.mojom`](../native/brave_wallet_sui.mojom) — `SuiTxManagerProxy.InspectGaslessUsdcTx` (named like `SolanaTxManagerProxy` / `BtcTxManagerProxy`) and `EnsDisplayGuard` for the confirmation sheet. There is deliberately no `Sign()` method; approval stays on the existing keyring / hardware path.

These declarations merge into the existing `common/brave_wallet.mojom`
and `common/mojom/brave_wallet_common.mojom`; brave-core does not add a
separate mojom file per chain. The extension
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

## 4. What the next `brave-core` PRs should contain

brave-core reviews small, issue-linked PRs. In order:

1. Finish the open ENS series for
   [brave-browser#61869](https://github.com/brave/brave-browser/issues/61869):
   [#41748](https://github.com/brave/brave-core/pull/41748) →
   [#41825](https://github.com/brave/brave-core/pull/41825) →
   [#41826](https://github.com/brave/brave-core/pull/41826).
2. EIP-3668 gateway failover in `EnsResolverTask::FetchOffchainData()`
   (the in-code `TODO(apaymyshev)`), using `BuildCcipReadRequest` as the
   reference: try each URL in order, re-validate after substitution, and
   add the SSRF host policy on top of `SchemeIsCryptographic()`. Open a
   brave-browser issue first (no existing issue turned up in a search).
3. ENSIP-19 primary names for
   [brave-browser#24139](https://github.com/brave/brave-browser/issues/24139)
   (`BuildReverseNode` / `VerifyForwardReverseMatch`), after asking the
   assignee.
4. Sui (`CoinType SUI = 784`, `SuiTxManager`, the Rust crate) only after
   the Wallet team signals it wants Sui.

Every PR brings its unit tests in `source_set("unit_tests")`. MCP, x402,
Walrus, and Durable Objects stay in this repository.

That is the whole argument: small, tested, memory-safe C++ and Rust that
extends work already in flight, with a hard wall between the wallet core
and the agentic layer.
