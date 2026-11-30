# Native libraries for brave-sui-usdc

Two small, self-contained libraries that follow `brave-core`'s
`components/brave_wallet/` layout so they can be dropped next to the
browser's wallet code later without a rewrite.

| This repo | brave-core counterpart | Role |
| --- | --- | --- |
| `native/ens_multichain_cpp/` | `components/brave_wallet/browser/ens_multichain.{h,cc}` (next to `ens_resolver_task.*`) | C++20 ENSIP-9 / ENSIP-11 / ENSIP-19 / ERC-3668 helpers (`namespace brave_wallet::ens`) |
| `native/sui_core_ffi/` | `components/brave_wallet/browser/sui/rust/` (mirrors `browser/zcash/rust/`; there is no `components/brave_wallet/rust/` upstream) | Rust `staticlib` + C ABI + C++20 wrapper (`brave_wallet::sui`) |

Neither library talks to the network. They only do hashing, encoding, and
signature verification, and they share the same test vectors as the
TypeScript package (`src/tests/ens.test.ts`,
`src/tests/ensip19-reverse.test.ts`, and the official MystenLabs/nautilus
weather envelope).

Build artifacts go under the repo-root `.tmp-native-build/` directory (and
are gitignored). Do **not** use a folder named `build/`, `target/`,
`dist/`, `out/`, or `coverage/` for anything you want to keep — those
names can be wiped when this box is refreshed.

## Toolchain

Verified on this box:

- g++ 14.2.0, clang++ 19.1.7, CMake 3.31.6
- rustc 1.85.1, cargo 1.85.1

C++ is compiled with `-std=c++20 -Wall -Wextra -Werror -Wpedantic -Wshadow
-Wimplicit-fallthrough -Wextra-semi -Wold-style-cast` (library code also
`-Wconversion -Wsign-conversion`; clang adds `-Wshorten-64-to-32
-Wunreachable-code`). Both suites run under `-fsanitize=address,undefined`
with `g++` and `clang++`. Rust must pass `cargo clippy --all-targets -- -D
warnings`.

## 1. C++20 ENSIP-9 / ENSIP-19 (`ens_multichain_cpp`)

Provides:

- Ethereum Keccak-256 (`brave_wallet::KeccakHash`, padding `0x01`, not NIST SHA3)
- EIP-137 `Namehash` and RFC-1035 `DnsEncode` with 63-byte label / 255-byte total bounds
- ENSIP-9 / ENSIP-11 `EncodeCoinAddress` / `DecodeCoinAddress` for BTC `0`, EVM `60`, Solana `501`, Sui `784`, and L2s (`EvmChainIdToCoinType`, Base / Arbitrum / Optimism / Polygon)
- `addr` / `setAddr` / `multicall` / `text` / `setText` calldata (`0xf1cb7e06`, `0x8b95dd71`, `0xac9650d8`, `0x59d1d43c`, `0x10f13a8c`) plus `DecodeAbiString` with 32-byte word bounds
- ERC-3668 `ParseOffchainLookup` (`0x556f1830`, ABI offsets verified against viem), `IsSafeCcipReadGatewayUrl` (SSRF policy) and `BuildCcipReadRequest` (EIP-3668 sender check, `{sender}`/`{data}` substitution, per-URL failover)
- ENSIP-19 `BuildReverseNode` (`addr.reverse`, `<64-hex>.310.reverse`, `<64-hex>.1f5.reverse`) and `VerifyForwardReverseMatch`
- `ValidateNameForDisplay`, multichain `DetectAddressPoisoning` (hex / bech32 / Base58) and `ShortenAddressForDisplay`
- 18 test cases / 444 assertions: adversarial ABI / overflow / checksum tests, a 20,000-iteration mutation fuzz smoke test, and a deterministic microbenchmark (`Namehash`, `DnsEncode`, `EncodeMulticallCalldata`)

```bash
cmake -S native/ens_multichain_cpp -B .tmp-native-build/ens_multichain_cpp -DCMAKE_BUILD_TYPE=Debug
cmake --build .tmp-native-build/ens_multichain_cpp
.tmp-native-build/ens_multichain_cpp/ens_multichain_unittest
```

## 2. Rust-to-C++ FFI for Sui (`sui_core_ffi`)

The Rust crate (`crate-type = ["staticlib", "rlib"]`) implements:

1. `sui_normalize_address` — strict 32-byte Sui address padding / validation
2. `sui_build_gasless_usdc_send_intent` — deterministic BCS of a
   `0x2::balance::send_funds` transfer on mainnet Circle USDC, plus a
   Blake2b-256 digest preview, with a 10,000 base-unit (0.01 USDC) minimum
3. `sui_verify_nautilus_envelope` — official Nautilus
   `IntentMessage { intent, timestamp_ms, data: T }` BCS layout and
   RFC-8032 Ed25519 verification (official weather test vector included)
4. `sui_verify_gasless_usdc_transfer_bounds` — strict BCS re-parse of a
   gasless intent (target, coin type, addresses, minimum amount, no trailing bytes)
5. `sui_decode_nautilus_intent_scope` — extract `intent_scope` and
   `timestamp_ms` into caller-owned out-params (no allocation across FFI)
6. `sui_inspect_gasless_usdc_tx` — pre-sign preview: official Circle USDC
   and `0x2::balance::send_funds` only, integer-math amount formatting,
   gas-budget cap, zero/self-transfer checks, deterministic summary, and
   the Blake2b-256 digest the signer will see (caller-owned buffer)

Entry points are `unsafe extern "C"` with documented `# Safety`
contracts, take `c_char` strings, accept `(NULL, 0)` spans without UB,
reject `(NULL, n)` and `n > isize::MAX`, use checked arithmetic
(`clippy::arithmetic_side_effects` is denied), and wrap everything in
`catch_unwind` as defense in depth. The C ABI lives in `include/brave_wallet/sui_core_ffi.h`; the
idiomatic C++20 wrapper is `include/brave_wallet/sui_core.h`.

```bash
# Rust unit tests (Nautilus weather vector, address, min-amount)
CARGO_TARGET_DIR=.tmp-native-build/sui_core_ffi cargo test --manifest-path native/sui_core_ffi/Cargo.toml

# Lints (CI-enforced)
CARGO_TARGET_DIR=.tmp-native-build/sui_core_ffi cargo clippy --manifest-path native/sui_core_ffi/Cargo.toml --all-targets -- -D warnings

# C++ integration test (ASan/UBSan), linked against libsui_core_ffi.a
CXX=g++ native/sui_core_ffi/run_ffi_test.sh
CXX=clang++ native/sui_core_ffi/run_ffi_test.sh
```

## TypeScript package

The extension and Worker suites must stay green alongside these native
tests:

```bash
npm run typecheck
npm test
npm run build
```

See [`docs/brave-wallet-core-architecture.md`](../docs/brave-wallet-core-architecture.md)
for the exact drop path into `brave-core`.


## Display-name and address-poisoning guard

`ens_multichain_cpp` also ships `ValidateNameForDisplay` and
`DetectAddressPoisoning` so a confirmation sheet never silently renders
a bidi / zero-width / punycode / prefix-suffix lookalike as trusted.
See `docs/brave-wallet-core-architecture.md`, `BUILD.gn.example`, and
`brave_wallet_sui.mojom`.
