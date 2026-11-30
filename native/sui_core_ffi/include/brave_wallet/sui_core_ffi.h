// Copyright (c) 2026 The Brave Authors. All rights reserved.
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this file,
// You can obtain one at https://mozilla.org/MPL/2.0/.

// C ABI for the sui_core_ffi Rust static library. Intended brave-core home:
// components/brave_wallet/browser/sui/rust/ (mirroring browser/zcash/rust/),
// where it would be exposed through a #[cxx::bridge] like
// components/brave_wallet/common/lib.rs instead of this hand-written header.
//
// Contract for every function:
//   - Returns a SUI_FFI_* status; never unwinds across the boundary.
//   - `const char*` inputs must be NUL-terminated UTF-8 or NULL (NULL is
//     SUI_FFI_INVALID_ARGUMENT unless documented as optional).
//   - (pointer, length) inputs may be (NULL, 0); (NULL, n > 0) and
//     n > PTRDIFF_MAX are rejected with SUI_FFI_INVALID_ARGUMENT.
//   - Outputs are written only into caller-owned buffers; nothing returned
//     needs to be freed. Out-parameters need no particular alignment.

#ifndef BRAVE_COMPONENTS_BRAVE_WALLET_BROWSER_SUI_RUST_SUI_CORE_FFI_H_
#define BRAVE_COMPONENTS_BRAVE_WALLET_BROWSER_SUI_RUST_SUI_CORE_FFI_H_

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

enum {
  SUI_FFI_OK = 0,
  SUI_FFI_INVALID_ARGUMENT = 1,
  SUI_FFI_INVALID_ADDRESS = 2,
  SUI_FFI_AMOUNT_TOO_SMALL = 3,
  SUI_FFI_INVALID_SIGNATURE = 4,
  SUI_FFI_BUFFER_TOO_SMALL = 5,
  SUI_FFI_INTERNAL = 6,
  SUI_FFI_ZERO_ADDRESS = 7,
  SUI_FFI_SELF_TRANSFER = 8,
  SUI_FFI_UNKNOWN_COIN_TYPE = 9,
  SUI_FFI_INVALID_TARGET = 10,
  SUI_FFI_GAS_BUDGET_TOO_HIGH = 11
};

/* Mainnet Circle USDC type and protocol-level minimum (0.01 USDC). */
#define SUI_FFI_MAINNET_USDC_TYPE \
  "0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC"
#define SUI_FFI_SEND_FUNDS_TARGET "0x2::balance::send_funds"
#define SUI_FFI_TESTNET_USDC_TYPE \
  "0xa1ec7fc00a6f40db9693ad1415d0c193ad3906494428cf252621037bd7117e29::usdc::USDC"
#define SUI_FFI_MIN_USDC_BASE_UNITS 10000u
#define SUI_FFI_ADDRESS_STRING_LEN 66u /* "0x" + 64 hex, no NUL */
#define SUI_FFI_ADDRESS_BUFFER_LEN 67u /* including NUL */
#define SUI_FFI_DIGEST_LEN 32u
#define SUI_FFI_DEFAULT_MAX_GAS_BUDGET_MIST 50000000ull
#define SUI_FFI_FLAG_REJECT_SELF_TRANSFER 1u
#define SUI_FFI_SUMMARY_BUFFER_LEN 1024u
#define SUI_FFI_FW_ALLOW 0
#define SUI_FFI_FW_REQUIRE_STEP_UP 1
#define SUI_FFI_FW_BLOCK 2
#define SUI_FFI_FW_REASON_PER_TX_CAP 1u
#define SUI_FFI_FW_REASON_DAILY_CAP 2u
#define SUI_FFI_FW_REASON_FIRST_TIME 4u
#define SUI_FFI_FW_REASON_LOOKALIKE 8u
#define SUI_FFI_FW_REASON_INVALID_TARGET 16u
#define SUI_FFI_FLAG_FIRST_TIME_RECIPIENT 1u

/* Normalize a Sui address to "0x" + 64 lowercase hex. `out_len` must be at
 * least SUI_FFI_ADDRESS_BUFFER_LEN. Never panics across the FFI boundary. */
int sui_normalize_address(const char* input, char* out, size_t out_len);

/* BCS-serialize a gasless `0x2::balance::send_funds` USDC transfer preview
 * and write its Blake2b-256 digest. Enforces the 10,000 base-unit minimum
 * and the mainnet Circle USDC coin type. If `bcs_len` is too small,
 * returns SUI_FFI_BUFFER_TOO_SMALL and writes the required size. */
int sui_build_gasless_usdc_send_intent(const char* sender,
                                       const char* recipient,
                                       uint64_t amount_base_units,
                                       uint8_t* bcs_out,
                                       size_t* bcs_len,
                                       uint8_t digest_out[32]);

/* Verify a Sui Nautilus IntentMessage { intent: u8, timestamp_ms: u64,
 * payload: T } Ed25519 signature. `payload` is the already-BCS-encoded
 * `T` (for the official weather vector, the weather struct bytes). */
int sui_verify_nautilus_envelope(uint8_t intent_scope,
                                 uint64_t timestamp_ms,
                                 const uint8_t* payload,
                                 size_t payload_len,
                                 const uint8_t* enclave_public_key,
                                 size_t enclave_public_key_len,
                                 const uint8_t* signature,
                                 size_t signature_len);

/* Strict BCS validation of a gasless send_funds USDC intent. Never
 * allocates. Rejects truncated payloads, trailing bytes, a wrong target
 * or coin type, and amounts below SUI_FFI_MIN_USDC_BASE_UNITS. */
int sui_verify_gasless_usdc_transfer_bounds(const uint8_t* bcs, size_t bcs_len);

/* Extract intent_scope and timestamp_ms from a Nautilus IntentMessage
 * into caller-owned outs. Does not allocate across the FFI boundary. */
int sui_decode_nautilus_intent_scope(const uint8_t* message,
                                     size_t message_len,
                                     uint8_t* intent_scope_out,
                                     uint64_t* timestamp_ms_out);

/* Validate a gasless Circle USDC send_funds intent and write a
 * deterministic human-readable preview plus the Blake2b-256 digest of
 * the canonical BCS payload into caller-owned buffers. `sponsor`,
 * `coin_type`, and `target` may be NULL (defaults: no sponsor, mainnet
 * USDC, 0x2::balance::send_funds). `max_gas_budget_mist` of 0 uses
 * SUI_FFI_DEFAULT_MAX_GAS_BUDGET_MIST. When `summary_len` is too small,
 * returns SUI_FFI_BUFFER_TOO_SMALL and writes the required size
 * (including the trailing NUL). */
int sui_inspect_gasless_usdc_tx(const char* sender,
                                const char* recipient,
                                const char* sponsor,
                                uint64_t amount_base_units,
                                const char* coin_type,
                                const char* target,
                                uint64_t gas_budget_mist,
                                uint64_t max_gas_budget_mist,
                                uint32_t flags,
                                char* summary_out,
                                size_t* summary_len,
                                uint8_t digest_out[32]);

/* Local-first spend firewall. Writes SUI_FFI_FW_* into *decision_out and a
 * reason bitmask into *reasons_out. known_trusted_recipients is a comma
 * or newline-separated list and may be NULL; target may be NULL. */
int sui_evaluate_wallet_firewall(uint64_t amount_base_units,
                                 uint64_t per_tx_cap_base_units,
                                 uint64_t daily_cap_base_units,
                                 uint64_t daily_spent_base_units,
                                 uint32_t flags,
                                 const char* candidate_recipient,
                                 const char* known_trusted_recipients,
                                 const char* target,
                                 int* decision_out,
                                 uint32_t* reasons_out);

#ifdef __cplusplus
}  /* extern "C" */
#endif

#endif  /* BRAVE_WALLET_SUI_CORE_FFI_H_ */
