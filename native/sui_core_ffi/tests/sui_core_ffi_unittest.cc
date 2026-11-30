// Copyright 2026 The Brave Authors. All rights reserved.
// C++ → Rust FFI integration test, linked against libsui_core_ffi.a.

#include "brave_wallet/sui_core.h"

#include <array>
#include <iostream>
#include <optional>
#include <string>
#include <vector>

using brave_wallet::sui::BuildGaslessUsdcSendIntent;
using brave_wallet::sui::NormalizeAddress;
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
}

}  // namespace

int main() {
  RUN_TEST(TestNormalize);
  RUN_TEST(TestGaslessIntent);
  RUN_TEST(TestNautilus);
  std::cout << g_passed << " assertions passed, " << g_failed << " failed, "
            << "3 test cases.\n";
  return g_failed == 0 ? 0 : 1;
}
