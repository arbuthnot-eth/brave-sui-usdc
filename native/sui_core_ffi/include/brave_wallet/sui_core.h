// Copyright 2026 The Brave Authors. All rights reserved.
// Idiomatic C++20 RAII wrapper over the sui_core_ffi C ABI.

#ifndef BRAVE_WALLET_SUI_CORE_H_
#define BRAVE_WALLET_SUI_CORE_H_

#include "brave_wallet/sui_core_ffi.h"

#include <array>
#include <cstdint>
#include <optional>
#include <span>
#include <string>
#include <string_view>
#include <vector>

namespace brave_wallet {
namespace sui {

inline constexpr uint64_t kMinUsdcBaseUnits = SUI_FFI_MIN_USDC_BASE_UNITS;
inline constexpr const char kMainnetUsdcType[] = SUI_FFI_MAINNET_USDC_TYPE;
inline constexpr const char kSendFundsTarget[] = SUI_FFI_SEND_FUNDS_TARGET;

using Digest256 = std::array<uint8_t, 32>;

// Strict 32-byte Sui address normalization (`0x` + 64 lowercase hex).
inline std::optional<std::string> NormalizeAddress(std::string_view input) {
  std::string in(input);
  std::string out(SUI_FFI_ADDRESS_BUFFER_LEN, '\0');
  const int rc =
      sui_normalize_address(in.c_str(), out.data(), out.size());
  if (rc != SUI_FFI_OK) return std::nullopt;
  out.resize(SUI_FFI_ADDRESS_STRING_LEN);
  return out;
}

struct GaslessUsdcSendIntent {
  std::vector<uint8_t> bcs;
  Digest256 digest{};
};

// Deterministic BCS preview of a protocol-level gasless USDC send plus
// its Blake2b-256 digest. Returns nullopt when an address is invalid or
// the amount is below 0.01 USDC (10,000 base units).
inline std::optional<GaslessUsdcSendIntent> BuildGaslessUsdcSendIntent(
    std::string_view sender,
    std::string_view recipient,
    uint64_t amount_base_units) {
  const std::string sender_z(sender);
  const std::string recipient_z(recipient);
  size_t needed = 0;
  int rc = sui_build_gasless_usdc_send_intent(sender_z.c_str(),
                                              recipient_z.c_str(),
                                              amount_base_units, nullptr,
                                              &needed, nullptr);
  if (rc != SUI_FFI_BUFFER_TOO_SMALL && rc != SUI_FFI_OK) return std::nullopt;
  GaslessUsdcSendIntent intent;
  intent.bcs.resize(needed);
  rc = sui_build_gasless_usdc_send_intent(sender_z.c_str(), recipient_z.c_str(),
                                          amount_base_units, intent.bcs.data(),
                                          &needed, intent.digest.data());
  if (rc != SUI_FFI_OK) return std::nullopt;
  intent.bcs.resize(needed);
  return intent;
}

// Cryptographically verify a Nautilus enclave signature over
// IntentMessage { intent, timestamp_ms, payload }.
inline bool VerifyNautilusEnvelope(uint8_t intent_scope,
                                   uint64_t timestamp_ms,
                                   std::span<const uint8_t> payload,
                                   std::span<const uint8_t> enclave_public_key,
                                   std::span<const uint8_t> signature) {
  return sui_verify_nautilus_envelope(
             intent_scope, timestamp_ms, payload.data(), payload.size(),
             enclave_public_key.data(), enclave_public_key.size(),
             signature.data(), signature.size()) == SUI_FFI_OK;
}

}  // namespace sui
}  // namespace brave_wallet

#endif  // BRAVE_WALLET_SUI_CORE_H_
