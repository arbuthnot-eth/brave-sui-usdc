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

// Non-owning view of a caller-owned buffer. Never allocates; used to pass
// `std::string_view` / `std::span` across the C ABI without copies.
struct ByteView {
  const uint8_t* data = nullptr;
  size_t size = 0;

  ByteView() = default;
  ByteView(std::span<const uint8_t> bytes)
      : data(bytes.data()), size(bytes.size()) {}
  ByteView(std::string_view text)
      : data(reinterpret_cast<const uint8_t*>(text.data())),
        size(text.size()) {}

  std::span<const uint8_t> span() const {
    return data == nullptr ? std::span<const uint8_t>()
                           : std::span<const uint8_t>(data, size);
  }
};

inline bool VerifyGaslessUsdcTransferBounds(std::span<const uint8_t> bcs) {
  return sui_verify_gasless_usdc_transfer_bounds(bcs.data(), bcs.size()) ==
         SUI_FFI_OK;
}

struct NautilusIntentScope {
  uint8_t intent_scope = 0;
  uint64_t timestamp_ms = 0;
};

// Decode intent + timestamp into a value type. Out pointers stay on the
// stack; nothing is allocated across the FFI boundary.
inline std::optional<NautilusIntentScope> DecodeNautilusIntentScope(
    std::span<const uint8_t> message) {
  NautilusIntentScope out;
  const int rc = sui_decode_nautilus_intent_scope(
      message.data(), message.size(), &out.intent_scope, &out.timestamp_ms);
  if (rc != SUI_FFI_OK) return std::nullopt;
  return out;
}

struct GaslessUsdcTxInspection {
  std::string summary;
  Digest256 digest{};
  int status = SUI_FFI_OK;
};

// Human-readable confirmation preview for a gasless USDC send. The
// summary and digest are written into a stack buffer on the C ABI; this
// wrapper copies the NUL-terminated summary into a std::string.
inline GaslessUsdcTxInspection InspectGaslessUsdcTx(
    std::string_view sender,
    std::string_view recipient,
    std::string_view sponsor,
    uint64_t amount_base_units,
    std::string_view coin_type,
    std::string_view target,
    uint64_t gas_budget_mist,
    uint64_t max_gas_budget_mist,
    uint32_t flags) {
  const std::string sender_z(sender);
  const std::string recipient_z(recipient);
  const std::string sponsor_z(sponsor);
  const std::string coin_z(coin_type);
  const std::string target_z(target);
  const char* sponsor_c = sponsor.empty() ? nullptr : sponsor_z.c_str();
  const char* coin_c = coin_type.empty() ? nullptr : coin_z.c_str();
  const char* target_c = target.empty() ? nullptr : target_z.c_str();
  GaslessUsdcTxInspection out;
  size_t needed = 0;
  int rc = sui_inspect_gasless_usdc_tx(
      sender_z.c_str(), recipient_z.c_str(), sponsor_c, amount_base_units,
      coin_c, target_c, gas_budget_mist, max_gas_budget_mist, flags, nullptr,
      &needed, nullptr);
  if (rc != SUI_FFI_BUFFER_TOO_SMALL && rc != SUI_FFI_OK) {
    out.status = rc;
    return out;
  }
  std::string buf(needed, char{0});
  rc = sui_inspect_gasless_usdc_tx(
      sender_z.c_str(), recipient_z.c_str(), sponsor_c, amount_base_units,
      coin_c, target_c, gas_budget_mist, max_gas_budget_mist, flags, buf.data(),
      &needed, out.digest.data());
  out.status = rc;
  if (rc == SUI_FFI_OK) {
    if (needed > 0) buf.resize(needed - 1);  // drop trailing NUL
    out.summary = std::move(buf);
  }
  return out;
}

struct WalletFirewallResult {
  int status = SUI_FFI_OK;
  int decision = SUI_FFI_FW_ALLOW;
  uint32_t reasons = 0;
};

inline WalletFirewallResult EvaluateWalletFirewall(
    uint64_t amount_base_units,
    uint64_t per_tx_cap_base_units,
    uint64_t daily_cap_base_units,
    uint64_t daily_spent_base_units,
    uint32_t flags,
    std::string_view candidate_recipient,
    std::string_view known_trusted_recipients,
    std::string_view target) {
  const std::string candidate(candidate_recipient);
  const std::string known(known_trusted_recipients);
  const std::string target_z(target);
  WalletFirewallResult out;
  const int rc = sui_evaluate_wallet_firewall(
      amount_base_units, per_tx_cap_base_units, daily_cap_base_units,
      daily_spent_base_units, flags,
      candidate.empty() ? nullptr : candidate.c_str(),
      known.empty() ? nullptr : known.c_str(),
      target.empty() ? nullptr : target_z.c_str(), &out.decision, &out.reasons);
  out.status = rc;
  return out;
}

}  // namespace sui
}  // namespace brave_wallet

#endif  // BRAVE_WALLET_SUI_CORE_H_
