// Copyright 2026 The Brave Authors. All rights reserved.
// C ABI for the sui_core_ffi Rust static library.
// Modeled on brave-core's components/brave_wallet/rust/ FFI surface.

#ifndef BRAVE_WALLET_SUI_CORE_FFI_H_
#define BRAVE_WALLET_SUI_CORE_FFI_H_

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
  SUI_FFI_INTERNAL = 6
};

/* Mainnet Circle USDC type and protocol-level minimum (0.01 USDC). */
#define SUI_FFI_MAINNET_USDC_TYPE \
  "0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC"
#define SUI_FFI_SEND_FUNDS_TARGET "0x2::balance::send_funds"
#define SUI_FFI_MIN_USDC_BASE_UNITS 10000u
#define SUI_FFI_ADDRESS_STRING_LEN 66u /* "0x" + 64 hex, no NUL */
#define SUI_FFI_ADDRESS_BUFFER_LEN 67u /* including NUL */
#define SUI_FFI_DIGEST_LEN 32u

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

#ifdef __cplusplus
}  /* extern "C" */
#endif

#endif  /* BRAVE_WALLET_SUI_CORE_FFI_H_ */
