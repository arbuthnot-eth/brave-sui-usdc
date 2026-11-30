// Copyright 2026 The Brave Authors. All rights reserved.
// C++ → Rust FFI integration test, linked against libsui_core_ffi.a.

#include "brave_wallet/sui_core.h"

#include <array>
#include <iostream>
#include <optional>
#include <string>
#include <vector>

using brave_wallet::sui::BuildGaslessUsdcSendIntent;
using brave_wallet::sui::ByteView;
using brave_wallet::sui::DecodeNautilusIntentScope;
using brave_wallet::sui::EvaluateWalletFirewall;
using brave_wallet::sui::InspectGaslessUsdcTx;
using brave_wallet::sui::NormalizeAddress;
using brave_wallet::sui::VerifyGaslessUsdcTransferBounds;
using brave_wallet::sui::VerifyNautilusEnvelope;
using brave_wallet::sui::kMinUsdcBaseUnits;

namespace {

int g_failed = 0;
int g_passed = 0;
const char* g_current = "";

#define RUN_TEST(fn)             \
  do {                           \
    g_current = #fn;             \
    fn();                        \
  } while (0)

#define EXPECT_TRUE(cond)                                                     \
  do {                                                                        \
    if (cond) {                                                               \
      ++g_passed;                                                             \
    } else {                                                                  \
      ++g_failed;                                                             \
      std::cerr << "FAIL " << g_current << ":" << __LINE__ << "  " #cond      \
                << "\n";                                                      \
    }                                                                         \
  } while (0)

#define EXPECT_EQ(a, b)                                                       \
  do {                                                                        \
    const auto _a = (a);                                                      \
    const auto _b = (b);                                                      \
    if (_a == _b) {                                                           \
      ++g_passed;                                                             \
    } else {                                                                  \
      ++g_failed;                                                             \
      std::cerr << "FAIL " << g_current << ":" << __LINE__                    \
                << "  expected `" << _b << "` got `" << _a << "`\n";          \
    }                                                                         \
  } while (0)

std::vector<uint8_t> FromHex(std::string_view hex) {
  std::string t(hex);
  if (t.size() >= 2 && t[0] == '0' && (t[1] == 'x' || t[1] == 'X')) t.erase(0, 2);
  std::vector<uint8_t> out(t.size() / 2);
  auto val = [](char c) -> int {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return 0;
  };
  for (size_t i = 0; i < out.size(); ++i) {
    out[i] = static_cast<uint8_t>((val(t[i * 2]) << 4) | val(t[i * 2 + 1]));
  }
  return out;
}

std::string ToHex(const std::vector<uint8_t>& v) {
  static constexpr char kDigits[] = "0123456789abcdef";
  std::string out;
  out.reserve(v.size() * 2);
  for (uint8_t b : v) {
    out.push_back(kDigits[b >> 4]);
    out.push_back(kDigits[b & 0x0f]);
  }
  return out;
}

std::string ToHex(const std::array<uint8_t, 32>& v) {
  return ToHex(std::vector<uint8_t>(v.begin(), v.end()));
}

void TestNormalize() {
  EXPECT_EQ(*NormalizeAddress("0x1"),
            "0x0000000000000000000000000000000000000000000000000000000000000001");
  EXPECT_EQ(*NormalizeAddress("0xABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABAB"),
            "0xabababababababababababababababababababababababababababababababab");
  EXPECT_TRUE(!NormalizeAddress("").has_value());
  EXPECT_TRUE(!NormalizeAddress("0x").has_value());
  EXPECT_TRUE(!NormalizeAddress("0xzz").has_value());
  EXPECT_TRUE(!NormalizeAddress(std::string("0x") + std::string(66, 'a')).has_value());

  // Direct C ABI buffer-too-small and null checks.
  char tiny[8];
  EXPECT_EQ(sui_normalize_address("0x1", tiny, sizeof(tiny)), SUI_FFI_BUFFER_TOO_SMALL);
  EXPECT_EQ(sui_normalize_address(nullptr, tiny, sizeof(tiny)), SUI_FFI_INVALID_ARGUMENT);
}

void TestGaslessIntent() {
  EXPECT_TRUE(!BuildGaslessUsdcSendIntent("0x1", "0x2", kMinUsdcBaseUnits - 1).has_value());
  const auto intent = BuildGaslessUsdcSendIntent("0x1", "0x2", kMinUsdcBaseUnits);
  EXPECT_TRUE(intent.has_value());
  EXPECT_EQ(ToHex(intent->digest),
            "bbdcacd3c593d7aab7d3c9f42c4394a2f7b3e5e32a4d3a8dd5dfb2f706b2e145");
  EXPECT_EQ(ToHex(intent->bcs),
            "183078323a3a62616c616e63653a3a73656e645f66756e64734e3078646261333436"
            "373265333063623036356231663933653361623535333138373638666436666566"
            "363663313539343263396637636238343665326639303065373a3a757364633a3a"
            "555344430000000000000000000000000000000000000000000000000000000000"
            "000001000000000000000000000000000000000000000000000000000000000000"
            "00021027000000000000");
  const auto again = BuildGaslessUsdcSendIntent("0x1", "0x2", kMinUsdcBaseUnits);
  EXPECT_EQ(ToHex(again->digest), ToHex(intent->digest));
  EXPECT_TRUE(BuildGaslessUsdcSendIntent("not-an-address", "0x2", kMinUsdcBaseUnits)
                  == std::nullopt);

  EXPECT_TRUE(VerifyGaslessUsdcTransferBounds(intent->bcs));
  EXPECT_EQ(sui_verify_gasless_usdc_transfer_bounds(intent->bcs.data(),
                                                    intent->bcs.size()),
            SUI_FFI_OK);
}

void TestNautilus() {
  const auto payload = FromHex("0d53616e204672616e636973636f0d00000000000000");
  const auto pk = FromHex(
      "ea4a6c63e29c520abef5507b132ec5f9954776aebebe7b92421eea691446d22c");
  const auto sig = FromHex(
      "fc1583d7db7a7a5d91f475ade340f02e7ec0a09e6f3a4b2786d99bca32bab9ffd6750f48"
      "db7b534e00c4d0d49ef0a3c8371c8f411ce80fae2041fe76d5754403");
  EXPECT_TRUE(VerifyNautilusEnvelope(0, 1744038900000ULL, payload, pk, sig));

  auto bad_sig = sig;
  bad_sig[0] ^= 0x01;
  EXPECT_TRUE(!VerifyNautilusEnvelope(0, 1744038900000ULL, payload, pk, bad_sig));

  auto bad_payload = payload;
  bad_payload[0] ^= 0x01;
  EXPECT_TRUE(!VerifyNautilusEnvelope(0, 1744038900000ULL, bad_payload, pk, sig));

  auto bad_pk = pk;
  bad_pk[0] ^= 0x01;
  EXPECT_TRUE(!VerifyNautilusEnvelope(0, 1744038900000ULL, payload, bad_pk, sig));

  EXPECT_EQ(sui_verify_nautilus_envelope(0, 1744038900000ULL, payload.data(),
                                         payload.size(), nullptr, 32, sig.data(),
                                         sig.size()),
            SUI_FFI_INVALID_ARGUMENT);

  const auto weather = FromHex(
      "0020b1d110960100000d53616e204672616e636973636f0d00000000000000");
  const auto scope = DecodeNautilusIntentScope(weather);
  EXPECT_TRUE(scope.has_value());
  if (scope) {
    EXPECT_EQ(static_cast<int>(scope->intent_scope), 0);
    EXPECT_EQ(scope->timestamp_ms, 1744038900000ULL);
  }
}

void TestAdversarialFfi() {
  // Null pointers, zero lengths, truncated buffers — must not crash.
  EXPECT_EQ(sui_verify_gasless_usdc_transfer_bounds(nullptr, 0),
            SUI_FFI_INVALID_ARGUMENT);
  EXPECT_EQ(sui_verify_gasless_usdc_transfer_bounds(nullptr, 16),
            SUI_FFI_INVALID_ARGUMENT);
  const uint8_t empty = 0;
  EXPECT_EQ(sui_verify_gasless_usdc_transfer_bounds(&empty, 0),
            SUI_FFI_INVALID_ARGUMENT);

  const auto intent = BuildGaslessUsdcSendIntent("0x1", "0x2", kMinUsdcBaseUnits);
  EXPECT_TRUE(intent.has_value());
  if (!intent) return;

  EXPECT_EQ(sui_verify_gasless_usdc_transfer_bounds(intent->bcs.data(),
                                                    intent->bcs.size() - 1),
            SUI_FFI_INVALID_ARGUMENT);

  auto under_min = intent->bcs;
  const uint64_t too_small = 9999;
  for (int i = 0; i < 8; ++i) {
    under_min[under_min.size() - 8 + static_cast<size_t>(i)] =
        static_cast<uint8_t>((too_small >> (8 * i)) & 0xff);
  }
  EXPECT_EQ(sui_verify_gasless_usdc_transfer_bounds(under_min.data(),
                                                    under_min.size()),
            SUI_FFI_AMOUNT_TOO_SMALL);

  ByteView view{std::span<const uint8_t>(intent->bcs)};
  EXPECT_TRUE(VerifyGaslessUsdcTransferBounds(view.span()));
  ByteView from_text{std::string_view("not-bcs")};
  EXPECT_TRUE(!VerifyGaslessUsdcTransferBounds(from_text.span()));

  uint8_t intent_out = 0xff;
  uint64_t ts_out = 1;
  EXPECT_EQ(sui_decode_nautilus_intent_scope(nullptr, 16, &intent_out, &ts_out),
            SUI_FFI_INVALID_ARGUMENT);
  EXPECT_EQ(sui_decode_nautilus_intent_scope(intent->bcs.data(), 0, &intent_out,
                                            &ts_out),
            SUI_FFI_INVALID_ARGUMENT);
  const uint8_t short_msg[8] = {0, 1, 2, 3, 4, 5, 6, 7};
  EXPECT_EQ(sui_decode_nautilus_intent_scope(short_msg, sizeof(short_msg),
                                            &intent_out, &ts_out),
            SUI_FFI_INVALID_ARGUMENT);
  EXPECT_EQ(sui_decode_nautilus_intent_scope(short_msg, sizeof(short_msg),
                                            nullptr, &ts_out),
            SUI_FFI_INVALID_ARGUMENT);

  const auto weather = FromHex(
      "0020b1d110960100000d53616e204672616e636973636f0d00000000000000");
  const auto pk = FromHex(
      "ea4a6c63e29c520abef5507b132ec5f9954776aebebe7b92421eea691446d22c");
  const auto sig = FromHex(
      "fc1583d7db7a7a5d91f475ade340f02e7ec0a09e6f3a4b2786d99bca32bab9ffd6750f48"
      "db7b534e00c4d0d49ef0a3c8371c8f411ce80fae2041fe76d5754403");
  const auto payload = FromHex("0d53616e204672616e636973636f0d00000000000000");

  auto flipped_sig = sig;
  flipped_sig[0] ^= 0x01;
  EXPECT_TRUE(!VerifyNautilusEnvelope(0, 1744038900000ULL, payload, pk,
                                      flipped_sig));
  auto wrong_key = pk;
  wrong_key[0] ^= 0x01;
  EXPECT_TRUE(!VerifyNautilusEnvelope(0, 1744038900000ULL, payload, wrong_key,
                                      sig));
  EXPECT_EQ(sui_verify_nautilus_envelope(0, 1744038900000ULL, payload.data(),
                                         payload.size(), pk.data(), 0,
                                         sig.data(), sig.size()),
            SUI_FFI_INVALID_ARGUMENT);
  EXPECT_EQ(sui_verify_nautilus_envelope(0, 1744038900000ULL, nullptr, 4,
                                         pk.data(), pk.size(), sig.data(),
                                         sig.size()),
            SUI_FFI_INVALID_ARGUMENT);
}

void TestInspect() {
  const auto ok = InspectGaslessUsdcTx(
      "0x1", "0x2", "", 1000000, "", "", 0, 0,
      SUI_FFI_FLAG_REJECT_SELF_TRANSFER);
  EXPECT_EQ(ok.status, SUI_FFI_OK);
  EXPECT_TRUE(ok.summary.find("Send 1.00 USDC") == 0);
  EXPECT_TRUE(ok.summary.find("0x2::balance::send_funds") != std::string::npos);
  EXPECT_TRUE(ok.summary.find("$0.00 (Gas Sponsored)") != std::string::npos);
  const auto built = BuildGaslessUsdcSendIntent("0x1", "0x2", 1000000);
  EXPECT_TRUE(built.has_value());
  if (built) EXPECT_EQ(ToHex(ok.digest), ToHex(built->digest));

  const auto small = InspectGaslessUsdcTx(
      "0x1", "0x2", "", 12500, "", "", 0, 0, SUI_FFI_FLAG_REJECT_SELF_TRANSFER);
  EXPECT_EQ(small.status, SUI_FFI_OK);
  EXPECT_TRUE(small.summary.find("Send 0.0125 USDC") == 0);

  EXPECT_EQ(InspectGaslessUsdcTx("0x0", "0x2", "", 1000000, "", "", 0, 0, 0)
                .status,
            SUI_FFI_ZERO_ADDRESS);
  EXPECT_EQ(InspectGaslessUsdcTx("0x1", "0x1", "", 1000000, "", "", 0, 0,
                                 SUI_FFI_FLAG_REJECT_SELF_TRANSFER)
                .status,
            SUI_FFI_SELF_TRANSFER);
  EXPECT_EQ(InspectGaslessUsdcTx("0x1", "0x2", "", 1000000, "0xevil::usdc::USDC",
                                 "", 0, 0, 0)
                .status,
            SUI_FFI_UNKNOWN_COIN_TYPE);
  EXPECT_EQ(InspectGaslessUsdcTx("0x1", "0x2", "", 1000000, "",
                                 "0x2::coin::approve", 0, 0, 0)
                .status,
            SUI_FFI_INVALID_TARGET);
  EXPECT_EQ(InspectGaslessUsdcTx("0x1", "0x2", "", 1000000, "", "", 50000001,
                                 50000000, 0)
                .status,
            SUI_FFI_GAS_BUDGET_TOO_HIGH);
  EXPECT_EQ(InspectGaslessUsdcTx("0x1", "0x2", "0x0", 1000000, "", "", 0, 0, 0)
                .status,
            SUI_FFI_ZERO_ADDRESS);
  EXPECT_EQ(InspectGaslessUsdcTx("0x1", "0x2", "", 9999, "", "", 0, 0, 0)
                .status,
            SUI_FFI_AMOUNT_TOO_SMALL);

  // Direct C ABI: null pointers and a too-small buffer must not crash.
  size_t needed = 8;
  char tiny[8];
  uint8_t digest[32];
  EXPECT_EQ(sui_inspect_gasless_usdc_tx("0x1", "0x2", nullptr, 1000000, nullptr,
                                        nullptr, 0, 0, 0, tiny, &needed,
                                        digest),
            SUI_FFI_BUFFER_TOO_SMALL);
  EXPECT_TRUE(needed > 8u);
  EXPECT_EQ(sui_inspect_gasless_usdc_tx(nullptr, "0x2", nullptr, 1000000,
                                        nullptr, nullptr, 0, 0, 0, tiny,
                                        &needed, digest),
            SUI_FFI_INVALID_ARGUMENT);
}

}  // namespace

void TestFirewall() {
  const auto ok = EvaluateWalletFirewall(
      1000000, 50000000, 200000000, 0, 0, "0x2", "0x2",
      SUI_FFI_SEND_FUNDS_TARGET);
  EXPECT_EQ(ok.status, SUI_FFI_OK);
  EXPECT_EQ(ok.decision, SUI_FFI_FW_ALLOW);
  EXPECT_EQ(ok.reasons, 0u);

  const auto drain = EvaluateWalletFirewall(
      1000000, 50000000, 200000000, 0, 0, "0x2", "", "0x2::coin::approve");
  EXPECT_EQ(drain.status, SUI_FFI_OK);
  EXPECT_EQ(drain.decision, SUI_FFI_FW_BLOCK);
  EXPECT_TRUE((drain.reasons & SUI_FFI_FW_REASON_INVALID_TARGET) != 0);

  const auto step = EvaluateWalletFirewall(
      60000000, 50000000, 200000000, 0, SUI_FFI_FLAG_FIRST_TIME_RECIPIENT, "0x2",
      "", SUI_FFI_SEND_FUNDS_TARGET);
  EXPECT_EQ(step.decision, SUI_FFI_FW_REQUIRE_STEP_UP);
  EXPECT_TRUE((step.reasons & SUI_FFI_FW_REASON_FIRST_TIME) != 0);
  EXPECT_TRUE((step.reasons & SUI_FFI_FW_REASON_PER_TX_CAP) != 0);

  int decision = -1;
  uint32_t reasons = 0;
  EXPECT_EQ(sui_evaluate_wallet_firewall(1000000, 0, 0, 0, 0, "0x2", "",
                                         SUI_FFI_SEND_FUNDS_TARGET, nullptr,
                                         &reasons),
            SUI_FFI_INVALID_ARGUMENT);
  EXPECT_EQ(sui_evaluate_wallet_firewall(1000000, 0, 0, 0, 0, "0x2", "",
                                         SUI_FFI_SEND_FUNDS_TARGET, &decision,
                                         nullptr),
            SUI_FFI_INVALID_ARGUMENT);
}

int main() {
  RUN_TEST(TestNormalize);
  RUN_TEST(TestGaslessIntent);
  RUN_TEST(TestNautilus);
  RUN_TEST(TestAdversarialFfi);
  RUN_TEST(TestInspect);
  RUN_TEST(TestFirewall);
  std::cout << g_passed << " assertions passed, " << g_failed << " failed, "
            << "6 test cases.\n";
  return g_failed == 0 ? 0 : 1;
}
