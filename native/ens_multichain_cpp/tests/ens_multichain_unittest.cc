// Copyright (c) 2026 The Brave Authors. All rights reserved.
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this file,
// You can obtain one at https://mozilla.org/MPL/2.0/.
// Cross-checks C++ outputs against the TypeScript test vectors in
// src/tests/ens.test.ts and src/tests/ensip19-reverse.test.ts.

#include "brave_wallet/ens_multichain.h"

#include <algorithm>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <initializer_list>
#include <iostream>
#include <string>
#include <vector>

using brave_wallet::Hash256;
using brave_wallet::KeccakHash;
using brave_wallet::ens::BuildReverseNode;
using brave_wallet::ens::CoinType;
using brave_wallet::ens::CoinTypeToEvmChainId;
using brave_wallet::ens::DecodeAbiString;
using brave_wallet::ens::DecodeCoinAddress;
using brave_wallet::ens::DnsEncode;
using brave_wallet::ens::EncodeAddrCalldata;
using brave_wallet::ens::EncodeCoinAddress;
using brave_wallet::ens::EncodeMulticallCalldata;
using brave_wallet::ens::EncodeSetAddrCalldata;
using brave_wallet::ens::EncodeSetTextCalldata;
using brave_wallet::ens::EncodeTextCalldata;
using brave_wallet::ens::EvmChainIdToCoinType;
using brave_wallet::ens::IsEvmCoinType;
using brave_wallet::ens::Namehash;
using brave_wallet::ens::NamehashAllowLongLabels;
using brave_wallet::ens::ParseOffchainLookup;
using brave_wallet::ens::BuildCcipReadRequest;
using brave_wallet::ens::DetectAddressPoisoningInList;
using brave_wallet::ens::IsSafeCcipReadGatewayUrl;
using brave_wallet::ens::kMaxCcipReadUrlLength;
using brave_wallet::ens::kMaxEnsip11ChainId;
using brave_wallet::ens::OffchainLookup;
using brave_wallet::ens::ShortenAddressForDisplay;
using brave_wallet::ens::DetectAddressPoisoning;
using brave_wallet::ens::NameDisplayStatus;
using brave_wallet::ens::NameRejectReason;
using brave_wallet::ens::PoisoningRisk;
using brave_wallet::ens::ValidateNameForDisplay;
using brave_wallet::ens::VerifyForwardReverseMatch;
using brave_wallet::ens::kEnsip11CoinTypeFlag;

namespace {

int g_failed = 0;
int g_passed = 0;
const char* g_current = "";

int g_test_cases = 0;

#define RUN_TEST(fn)                                                        \
  do {                                                                      \
    g_current = #fn;                                                        \
    ++g_test_cases;                                                         \
    fn();                                                                   \
  } while (0)

#define EXPECT_TRUE(cond)                                                   \
  do {                                                                      \
    if (cond) {                                                             \
      ++g_passed;                                                           \
    } else {                                                                \
      ++g_failed;                                                           \
      std::cerr << "FAIL " << g_current << ":" << __LINE__ << "  " #cond    \
                << "\n";                                                    \
    }                                                                       \
  } while (0)

#define EXPECT_FALSE(cond) EXPECT_TRUE(!(cond))

#define EXPECT_EQ(a, b)                                                     \
  do {                                                                      \
    const auto _a = (a);                                                    \
    const auto _b = (b);                                                    \
    if (_a == _b) {                                                         \
      ++g_passed;                                                           \
    } else {                                                                \
      ++g_failed;                                                           \
      std::cerr << "FAIL " << g_current << ":" << __LINE__                  \
                << "  expected `" << _b << "` got `" << _a << "`\n";        \
    }                                                                       \
  } while (0)

std::string ToHex(const uint8_t* data, size_t len) {
  static constexpr char kDigits[] = "0123456789abcdef";
  std::string out = "0x";
  out.reserve(2 + len * 2);
  for (size_t i = 0; i < len; ++i) {
    out.push_back(kDigits[data[i] >> 4]);
    out.push_back(kDigits[data[i] & 0x0f]);
  }
  return out;
}

std::string ToHex(const Hash256& h) { return ToHex(h.data(), h.size()); }

std::string ToHex(const std::vector<uint8_t>& v) {
  return ToHex(v.data(), v.size());
}

std::vector<uint8_t> FromHex(std::string_view hex) {
  std::string t(hex);
  if (t.size() >= 2 && t[0] == '0' && t[1] == 'x') t.erase(0, 2);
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

void TestKeccak() {
  const Hash256 empty = KeccakHash({});
  EXPECT_EQ(ToHex(empty),
            "0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470");
  const char abc[] = "abc";
  const Hash256 h =
      KeccakHash(std::span<const uint8_t>(
          reinterpret_cast<const uint8_t*>(abc), 3));
  EXPECT_EQ(ToHex(h),
            "0x4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45");
}

void TestNamehash() {
  EXPECT_EQ(ToHex(*Namehash("")),
            "0x0000000000000000000000000000000000000000000000000000000000000000");
  EXPECT_EQ(ToHex(*Namehash("eth")),
            "0x93cdeb708b7545dc668eb9280176169d1c33cfd8ed6f04690a0bcc88a93fc4ae");
  EXPECT_EQ(ToHex(*Namehash("foo.eth")),
            "0xde9b09fd7c5f901e23a3f19fecc54828e9c848539801e86591bd9801b019f84f");
  EXPECT_EQ(ToHex(*Namehash("vitalik.eth")),
            "0xee6c4522aab0003e8d14cd40a6af439055fd2577951148c14b6cea9a53475835");
  EXPECT_TRUE(Namehash("Foo.ETH").has_value());
  EXPECT_EQ(ToHex(*Namehash("Foo.ETH")), ToHex(*Namehash("foo.eth")));
  EXPECT_TRUE(Namehash("  vitalik.eth ").has_value());
  EXPECT_FALSE(Namehash("bad_label.eth").has_value());
  EXPECT_FALSE(Namehash("-dash.eth").has_value());
  EXPECT_FALSE(Namehash("dash-.eth").has_value());
  EXPECT_FALSE(Namehash(std::string(64, 'a') + ".eth").has_value());
  // 64-hex ENSIP-19 labels are rejected by the strict hasher, accepted by the
  // long-label variant.
  const std::string long_label = std::string(64, 'a') + ".310.reverse";
  EXPECT_FALSE(Namehash(long_label).has_value());
  EXPECT_TRUE(NamehashAllowLongLabels(long_label).has_value());
}

void TestDnsEncode() {
  EXPECT_EQ(ToHex(*DnsEncode("foo.eth")), "0x03666f6f0365746800");
  EXPECT_EQ(ToHex(*DnsEncode("my.name.eth")), "0x026d79046e616d650365746800");
  EXPECT_EQ(ToHex(*DnsEncode("")), "0x00");
  EXPECT_FALSE(DnsEncode("bad_label.eth").has_value());
  EXPECT_FALSE(DnsEncode(std::string(64, 'a') + ".eth").has_value());
  // 63-byte label is accepted; total wire size stays under 255.
  EXPECT_TRUE(DnsEncode(std::string(63, 'a') + ".eth").has_value());
  // Too many 63-byte labels exceed the 255-byte RFC-1035 cap.
  std::string huge;
  for (int i = 0; i < 5; ++i) {
    if (i) huge.push_back('.');
    huge.append(63, 'a');
  }
  EXPECT_FALSE(DnsEncode(huge).has_value());
}

void TestCoinAddresses() {
  const auto sui = EncodeCoinAddress(CoinType::kSui, "0x1");
  EXPECT_TRUE(sui.has_value());
  EXPECT_EQ(sui->size(), 32u);
  EXPECT_EQ(ToHex(*sui),
            "0x0000000000000000000000000000000000000000000000000000000000000001");
  EXPECT_EQ(*DecodeCoinAddress(CoinType::kSui, *sui),
            "0x0000000000000000000000000000000000000000000000000000000000000001");

  const std::string evm = "0x1111111111111111111111111111111111111111";
  const auto evm_bytes = EncodeCoinAddress(CoinType::kEthereum, evm);
  EXPECT_TRUE(evm_bytes.has_value());
  EXPECT_EQ(ToHex(*evm_bytes), "0x1111111111111111111111111111111111111111");
  EXPECT_EQ(*DecodeCoinAddress(CoinType::kEthereum, *evm_bytes), evm);

  const std::string sol = "4wBqpZM9xaSheZzJSMawUKKwhdpChKbZ5eu5ky4Vigw";
  const auto sol_bytes = EncodeCoinAddress(CoinType::kSolana, sol);
  EXPECT_TRUE(sol_bytes.has_value());
  EXPECT_EQ(ToHex(*sol_bytes),
            "0x0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20");
  EXPECT_EQ(*DecodeCoinAddress(CoinType::kSolana, *sol_bytes), sol);

  // 0x-prefixed 32-byte Solana hex (ENSIP-19 helper path).
  const auto sol_from_hex = EncodeCoinAddress(
      CoinType::kSolana,
      "0x0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20");
  EXPECT_TRUE(sol_from_hex.has_value());
  EXPECT_EQ(ToHex(*sol_from_hex), ToHex(*sol_bytes));

  const std::string btc = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";
  const auto btc_bytes = EncodeCoinAddress(CoinType::kBitcoin, btc);
  EXPECT_TRUE(btc_bytes.has_value());
  EXPECT_EQ(ToHex(*btc_bytes), "0x0014751e76e8199196d454941c45d1b3a323f1433bd6");
  EXPECT_EQ(*DecodeCoinAddress(CoinType::kBitcoin, *btc_bytes), btc);

  EXPECT_FALSE(EncodeCoinAddress(CoinType::kEthereum, "0x1").has_value());
  EXPECT_FALSE(EncodeCoinAddress(CoinType::kSui, "zz").has_value());
  EXPECT_FALSE(EncodeCoinAddress(CoinType::kSolana, "0OIl").has_value());
  EXPECT_FALSE(EncodeCoinAddress(CoinType::kBitcoin, "http://evil").has_value());
  EXPECT_FALSE(DecodeCoinAddress(CoinType::kSui, std::vector<uint8_t>(32, 0))
                   .has_value());
  EXPECT_FALSE(DecodeCoinAddress(CoinType::kEthereum, {}).has_value());
}

void TestCalldata() {
  const Hash256 node = *Namehash("foo.eth");
  EXPECT_EQ(ToHex(node),
            "0xde9b09fd7c5f901e23a3f19fecc54828e9c848539801e86591bd9801b019f84f");

  EXPECT_EQ(ToHex(*EncodeAddrCalldata(node, CoinType::kEthereum)),
            "0xf1cb7e06de9b09fd7c5f901e23a3f19fecc54828e9c848539801e86591bd9801b0"
            "19f84f000000000000000000000000000000000000000000000000000000000000"
            "003c");
  EXPECT_EQ(ToHex(*EncodeAddrCalldata(node, CoinType::kSui)),
            "0xf1cb7e06de9b09fd7c5f901e23a3f19fecc54828e9c848539801e86591bd9801b0"
            "19f84f000000000000000000000000000000000000000000000000000000000000"
            "0310");
  EXPECT_EQ(ToHex(*EncodeAddrCalldata(node, CoinType::kSolana)),
            "0xf1cb7e06de9b09fd7c5f901e23a3f19fecc54828e9c848539801e86591bd9801b0"
            "19f84f000000000000000000000000000000000000000000000000000000000000"
            "01f5");

  const auto sui_ab = *EncodeCoinAddress(
      CoinType::kSui,
      "0xabababababababababababababababababababababababababababababababab");
  EXPECT_EQ(
      ToHex(*EncodeSetAddrCalldata(node, CoinType::kSui, sui_ab)),
            "0x8b95dd71de9b09fd7c5f901e23a3f19fecc54828e9c848539801e86591bd9801b019f84f000000000000000000000000000000000000000000000000000000000000031000000000000000000000000000000000000000000000000000000000000000600000000000000000000000000000000000000000000000000000000000000020abababababababababababababababababababababababababababababababab");

  const auto evm = *EncodeCoinAddress(CoinType::kEthereum,
                                      "0x1111111111111111111111111111111111111111");
  EXPECT_EQ(
      ToHex(*EncodeSetAddrCalldata(node, CoinType::kEthereum, evm)),
            "0x8b95dd71de9b09fd7c5f901e23a3f19fecc54828e9c848539801e86591bd9801b019f84f000000000000000000000000000000000000000000000000000000000000003c000000000000000000000000000000000000000000000000000000000000006000000000000000000000000000000000000000000000000000000000000000141111111111111111111111111111111111111111000000000000000000000000");

  const auto call60 = *EncodeAddrCalldata(node, CoinType::kEthereum);
  const auto call784 = *EncodeAddrCalldata(node, CoinType::kSui);
  std::vector<std::vector<uint8_t>> calls{call60, call784};
  EXPECT_EQ(
      ToHex(*EncodeMulticallCalldata(calls)),
            "0xac9650d800000000000000000000000000000000000000000000000000000000000000200000000000000000000000000000000000000000000000000000000000000002000000000000000000000000000000000000000000000000000000000000006000000000000000000000000000000000000000000000000000000000000000e00000000000000000000000000000000000000000000000000000000000000044f1cb7e06de9b09fd7c5f901e23a3f19fecc54828e9c848539801e86591bd9801b019f84f000000000000000000000000000000000000000000000000000000000000003c000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000044f1cb7e06de9b09fd7c5f901e23a3f19fecc54828e9c848539801e86591bd9801b019f84f000000000000000000000000000000000000000000000000000000000000031000000000000000000000000000000000000000000000000000000000");
}

std::vector<uint8_t> BuildOffchainLookupRevert(std::string_view url);

void TestOffchainLookup() {
  // Golden vector from viem `encodeErrorResult(OffchainLookup, ...)`. The
  // urls[0] head offset is 0x20 (relative to the word after the array
  // length), as in every real ENS gateway revert.
  const auto encoded = FromHex(
            "0x556f1830000000000000000000000000111111111111111111111111111111111111111100000000000000000000000000000000000000000000000000000000000000a00000000000000000000000000000000000000000000000000000000000000140b4a8580100000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000018000000000000000000000000000000000000000000000000000000000000000010000000000000000000000000000000000000000000000000000000000000020000000000000000000000000000000000000000000000000000000000000002868747470733a2f2f636369702e6578616d706c652e636f6d2f7b73656e6465727d2f7b646174617d0000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000002aabb0000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000001cc00000000000000000000000000000000000000000000000000000000000000");
  const auto parsed = ParseOffchainLookup(encoded);
  EXPECT_TRUE(parsed.has_value());
  if (parsed) {
    EXPECT_EQ(parsed->sender, "0x1111111111111111111111111111111111111111");
    EXPECT_EQ(parsed->urls.size(), 1u);
    if (!parsed->urls.empty()) {
      EXPECT_EQ(parsed->urls[0], "https://ccip.example.com/{sender}/{data}");
    }
    EXPECT_EQ(ToHex(parsed->call_data), "0xaabb");
    EXPECT_EQ(parsed->callback_function, "0xb4a85801");
    EXPECT_EQ(ToHex(parsed->extra_data), "0xcc");
  }

  // Two-URL golden vector from viem (offsets 0x40, 0x80).
  const auto two = ParseOffchainLookup(FromHex(
      "0x556f1830000000000000000000000000111111111111111111111111111111111111111100000000000000000000000000000000000000000000000000000000000000a00000000000000000000000000000000000000000000000000000000000000180b4a858010000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000001c0000000000000000000000000000000000000000000000000000000000000000200000000000000000000000000000000000000000000000000000000000000400000000000000000000000000000000000000000000000000000000000000080000000000000000000000000000000000000000000000000000000000000001e68747470733a2f2f612e6578616d706c652e636f6d2f7b73656e6465727d0000000000000000000000000000000000000000000000000000000000000000001a68747470733a2f2f622e6578616d706c652e636f6d2f706f73740000000000000000000000000000000000000000000000000000000000000000000000000002aabb0000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000001cc00000000000000000000000000000000000000000000000000000000000000"));
  EXPECT_TRUE(two.has_value());
  if (two) {
    EXPECT_EQ(two->urls.size(), 2u);
    if (two->urls.size() == 2) {
      EXPECT_EQ(two->urls[0], "https://a.example.com/{sender}");
      EXPECT_EQ(two->urls[1], "https://b.example.com/post");
    }
    EXPECT_EQ(ToHex(two->call_data), "0xaabb");
    EXPECT_EQ(ToHex(two->extra_data), "0xcc");
  }
  // The builder used by the adversarial tests must match viem byte-for-byte.
  EXPECT_EQ(ToHex(BuildOffchainLookupRevert(
                "https://ccip.example.com/{sender}/{data}")),
            ToHex(encoded));

  EXPECT_FALSE(ParseOffchainLookup({}).has_value());
  EXPECT_FALSE(ParseOffchainLookup(std::vector<uint8_t>{0x00, 0x01, 0x02, 0x03})
                   .has_value());
  // Truncated body.
  EXPECT_FALSE(ParseOffchainLookup(FromHex("0x556f183000000000")).has_value());

  // HTTP (not HTTPS) URL must be rejected. Patch the scheme in a copy.
  auto http = encoded;
  // The URL starts at the string payload: find "https://" and flip to "http://".
  // Easier: build a minimal malformed offset (urls offset past the buffer).
  auto bad_offset = encoded;
  // Overwrite the urls offset word (body[32..64], which is bytes 36..68 of the
  // full buffer including the selector) to an out-of-range value.
  for (size_t i = 36; i < 68; ++i) bad_offset[i] = 0xff;
  EXPECT_FALSE(ParseOffchainLookup(bad_offset).has_value());
}

void TestReverse() {
  const std::string evm = "0x1111111111111111111111111111111111111111";
  const auto evm_rev = BuildReverseNode(CoinType::kEthereum, evm);
  EXPECT_TRUE(evm_rev.has_value());
  EXPECT_EQ(evm_rev->name, "1111111111111111111111111111111111111111.addr.reverse");
  EXPECT_EQ(ToHex(evm_rev->node),
            "0x19e798729483c8dd1c93223c8c568fac7f64fc6d6ed33b20f51cae2fbbb65f4d");

  const std::string sui =
      "0xabababababababababababababababababababababababababababababababab";
  const auto sui_rev = BuildReverseNode(CoinType::kSui, sui);
  EXPECT_TRUE(sui_rev.has_value());
  EXPECT_EQ(sui_rev->name,
            "abababababababababababababababababababababababababababababababab."
            "310.reverse");
  EXPECT_EQ(ToHex(sui_rev->node),
            "0x631cb560d4fb6b53732c42c9d24eb4f89f631ca917e2743caf4b703595c5be57");

  const std::string sol = "4wBqpZM9xaSheZzJSMawUKKwhdpChKbZ5eu5ky4Vigw";
  const auto sol_rev = BuildReverseNode(CoinType::kSolana, sol);
  EXPECT_TRUE(sol_rev.has_value());
  EXPECT_EQ(sol_rev->name,
            "0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20."
            "1f5.reverse");
  EXPECT_EQ(ToHex(sol_rev->node),
            "0xc0a600ae246e663b54b1f560abf66874241257b6d2a1e93f2801febb6f9ba91f");

  EXPECT_TRUE(VerifyForwardReverseMatch(CoinType::kEthereum, evm, evm));
  EXPECT_FALSE(VerifyForwardReverseMatch(
      CoinType::kEthereum, evm, "0x2222222222222222222222222222222222222222"));
  EXPECT_TRUE(VerifyForwardReverseMatch(CoinType::kSui, sui, sui));
  EXPECT_FALSE(VerifyForwardReverseMatch(
      CoinType::kSui, sui,
      "0xcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd"));
  EXPECT_TRUE(VerifyForwardReverseMatch(CoinType::kSolana, sol, sol));
  EXPECT_FALSE(VerifyForwardReverseMatch(CoinType::kSolana, sol,
                                         "11111111111111111111111111111111"));
  EXPECT_FALSE(BuildReverseNode(CoinType::kEthereum, "not-an-address").has_value());
}


std::vector<uint8_t> EncodeU256ForTest(uint64_t value) {
  std::vector<uint8_t> out(32, 0);
  for (int i = 0; i < 8; ++i) {
    out[31 - i] = static_cast<uint8_t>(value >> (8 * i));
  }
  return out;
}

std::vector<uint8_t> PadRight32ForTest(std::span<const uint8_t> data) {
  const size_t padded = data.empty() ? 0 : ((data.size() + 31) / 32) * 32;
  std::vector<uint8_t> out(padded, 0);
  if (!data.empty()) std::copy(data.begin(), data.end(), out.begin());
  return out;
}

// Minimal ERC-3668 OffchainLookup encoding for adversarial URL / offset tests.
std::vector<uint8_t> BuildOffchainLookupRevertUrls(
    const std::vector<std::string_view>& url_list) {
  const uint8_t sel[4] = {0x55, 0x6f, 0x18, 0x30};
  const uint8_t sender[20] = {0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x11,
                              0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x11,
                              0x11, 0x11, 0x11, 0x11};
  const uint8_t calldata_b[2] = {0xaa, 0xbb};
  const uint8_t extra_b[1] = {0xcc};
  const uint8_t callback[4] = {0xb4, 0xa8, 0x58, 0x01};

  auto dyn = [](std::span<const uint8_t> d) {
    auto body = EncodeU256ForTest(d.size());
    auto pad = PadRight32ForTest(d);
    body.insert(body.end(), pad.begin(), pad.end());
    return body;
  };
  const auto call_bytes = dyn(std::span<const uint8_t>(calldata_b, 2));
  const auto extra_bytes = dyn(std::span<const uint8_t>(extra_b, 1));

  // urls[] is one dynamic string. Head at body offset 160 (0xa0):
  //   count=1, offset=64, then the string body.
  // string[] head: count, then one relative offset per item (relative to the
  // first offset word), then each dynamic string body.
  std::vector<uint8_t> urls;
  const auto count = EncodeU256ForTest(url_list.size());
  urls.insert(urls.end(), count.begin(), count.end());
  std::vector<std::vector<uint8_t>> bodies;
  for (std::string_view url : url_list) {
    bodies.push_back(dyn(std::span<const uint8_t>(
        reinterpret_cast<const uint8_t*>(url.data()), url.size())));
  }
  size_t rel = 32 * url_list.size();
  for (const auto& b : bodies) {
    const auto off = EncodeU256ForTest(rel);
    urls.insert(urls.end(), off.begin(), off.end());
    rel += b.size();
  }
  for (const auto& b : bodies) urls.insert(urls.end(), b.begin(), b.end());

  const size_t urls_off = 160;
  const size_t call_off = urls_off + urls.size();
  const size_t extra_off = call_off + call_bytes.size();

  std::vector<uint8_t> body;
  // sender word
  body.insert(body.end(), 12, 0);
  body.insert(body.end(), sender, sender + 20);
  const auto uoff = EncodeU256ForTest(urls_off);
  const auto coff = EncodeU256ForTest(call_off);
  body.insert(body.end(), uoff.begin(), uoff.end());
  body.insert(body.end(), coff.begin(), coff.end());
  // callback word
  body.insert(body.end(), callback, callback + 4);
  body.insert(body.end(), 28, 0);
  const auto eoff = EncodeU256ForTest(extra_off);
  body.insert(body.end(), eoff.begin(), eoff.end());
  body.insert(body.end(), urls.begin(), urls.end());
  body.insert(body.end(), call_bytes.begin(), call_bytes.end());
  body.insert(body.end(), extra_bytes.begin(), extra_bytes.end());

  std::vector<uint8_t> out(sel, sel + 4);
  out.insert(out.end(), body.begin(), body.end());
  return out;
}

std::vector<uint8_t> BuildOffchainLookupRevert(std::string_view url) {
  return BuildOffchainLookupRevertUrls({url});
}

void TestEnsip11() {
  EXPECT_EQ(static_cast<uint32_t>(*EvmChainIdToCoinType(1)), 60u);
  EXPECT_EQ(static_cast<uint32_t>(*EvmChainIdToCoinType(8453)), 0x80002105u);
  EXPECT_EQ(static_cast<uint32_t>(*EvmChainIdToCoinType(42161)), 0x8000a4b1u);
  EXPECT_EQ(static_cast<uint32_t>(*EvmChainIdToCoinType(10)), 0x8000000au);
  EXPECT_EQ(static_cast<uint32_t>(*EvmChainIdToCoinType(137)), 0x80000089u);
  EXPECT_EQ(static_cast<uint32_t>(CoinType::kBase), 0x80002105u);
  EXPECT_EQ(static_cast<uint32_t>(CoinType::kArbitrum), 0x8000a4b1u);
  EXPECT_EQ(static_cast<uint32_t>(CoinType::kOptimism), 0x8000000au);
  EXPECT_EQ(static_cast<uint32_t>(CoinType::kPolygon), 0x80000089u);
  EXPECT_EQ(*CoinTypeToEvmChainId(CoinType::kEthereum), 1u);
  EXPECT_EQ(*CoinTypeToEvmChainId(CoinType::kBase), 8453u);
  EXPECT_EQ(*CoinTypeToEvmChainId(CoinType::kArbitrum), 42161u);
  EXPECT_EQ(*CoinTypeToEvmChainId(CoinType::kOptimism), 10u);
  EXPECT_EQ(*CoinTypeToEvmChainId(CoinType::kPolygon), 137u);
  EXPECT_FALSE(CoinTypeToEvmChainId(CoinType::kSui).has_value());
  EXPECT_FALSE(CoinTypeToEvmChainId(CoinType::kSolana).has_value());
  EXPECT_FALSE(CoinTypeToEvmChainId(CoinType::kBitcoin).has_value());
  EXPECT_TRUE(IsEvmCoinType(CoinType::kEthereum));
  EXPECT_TRUE(IsEvmCoinType(CoinType::kBase));
  EXPECT_TRUE(IsEvmCoinType(*EvmChainIdToCoinType(11155111)));
  EXPECT_FALSE(IsEvmCoinType(CoinType::kSui));
  EXPECT_EQ(kEnsip11CoinTypeFlag, 0x80000000u);

  const std::string evm = "0x1111111111111111111111111111111111111111";
  const CoinType l2s[] = {CoinType::kBase, CoinType::kArbitrum,
                          CoinType::kOptimism, CoinType::kPolygon,
                          *EvmChainIdToCoinType(11155111)};
  for (CoinType ct : l2s) {
    const auto enc = EncodeCoinAddress(ct, evm);
    EXPECT_TRUE(enc.has_value());
    if (!enc) continue;
    EXPECT_EQ(enc->size(), 20u);
    EXPECT_EQ(*DecodeCoinAddress(ct, *enc), evm);
    std::vector<uint8_t> padded(32, 0);
    std::copy(enc->begin(), enc->end(), padded.begin() + 12);
    EXPECT_EQ(*DecodeCoinAddress(ct, padded), evm);
  }

  const Hash256 node = *Namehash("foo.eth");
  EXPECT_EQ(ToHex(*EncodeAddrCalldata(node, CoinType::kBase)),
            "0xf1cb7e06de9b09fd7c5f901e23a3f19fecc54828e9c848539801e86591bd9801b0"
            "19f84f000000000000000000000000000000000000000000000000000000008000"
            "2105");
}

void TestTextAbi() {
  const Hash256 node = *Namehash("foo.eth");
  EXPECT_EQ(
      ToHex(*EncodeTextCalldata(node, "mvr.sui")),
      "0x59d1d43cde9b09fd7c5f901e23a3f19fecc54828e9c848539801e86591bd9801b019"
      "f84f0000000000000000000000000000000000000000000000000000000000000040"
      "00000000000000000000000000000000000000000000000000000000000000076d76"
      "722e73756900000000000000000000000000000000000000000000000000");
  EXPECT_EQ(
      ToHex(*EncodeSetTextCalldata(node, "mvr.sui", "0xabc")),
      "0x10f13a8cde9b09fd7c5f901e23a3f19fecc54828e9c848539801e86591bd9801b019f84f"
      "0000000000000000000000000000000000000000000000000000000000000060"
      "00000000000000000000000000000000000000000000000000000000000000a0"
      "0000000000000000000000000000000000000000000000000000000000000007"
      "6d76722e73756900000000000000000000000000000000000000000000000000"
      "0000000000000000000000000000000000000000000000000000000000000005"
      "3078616263000000000000000000000000000000000000000000000000000000");

  auto make_abi_string = [](std::string_view s, bool with_offset) {
    const auto payload = std::span<const uint8_t>(
        reinterpret_cast<const uint8_t*>(s.data()), s.size());
    auto body = EncodeU256ForTest(s.size());
    const auto pad = PadRight32ForTest(payload);
    body.insert(body.end(), pad.begin(), pad.end());
    if (!with_offset) return body;
    auto out = EncodeU256ForTest(32);
    out.insert(out.end(), body.begin(), body.end());
    return out;
  };
  EXPECT_EQ(*DecodeAbiString(make_abi_string("hello", true)), "hello");
  EXPECT_EQ(*DecodeAbiString(make_abi_string("hello", false)), "hello");
  EXPECT_EQ(*DecodeAbiString(make_abi_string("mvr.version", true)), "mvr.version");

  EXPECT_FALSE(DecodeAbiString({}).has_value());
  EXPECT_FALSE(DecodeAbiString(std::vector<uint8_t>(31, 0)).has_value());
  // Offset 0xffffffff overflows the buffer.
  auto overflow_off = std::vector<uint8_t>(64, 0);
  overflow_off[28] = 0xff;
  overflow_off[29] = 0xff;
  overflow_off[30] = 0xff;
  overflow_off[31] = 0xff;
  EXPECT_FALSE(DecodeAbiString(overflow_off).has_value());
  // Length 0xffffffff at word 0 (treated as a length, rejected as > 4096).
  auto overflow_len = std::vector<uint8_t>(64, 0);
  overflow_len[28] = 0xff;
  overflow_len[29] = 0xff;
  overflow_len[30] = 0xff;
  overflow_len[31] = 0xff;
  EXPECT_FALSE(DecodeAbiString(overflow_len).has_value());
  // Offset 32 but the payload is truncated before the string body.
  auto truncated = FromHex(
      "0x0000000000000000000000000000000000000000000000000000000000000020");
  EXPECT_FALSE(DecodeAbiString(truncated).has_value());
  // Offset 32, length 5, but only 4 data bytes follow the length word.
  auto short_body = EncodeU256ForTest(32);
  const auto slen = EncodeU256ForTest(5);
  short_body.insert(short_body.end(), slen.begin(), slen.end());
  short_body.insert(short_body.end(), {'h', 'e', 'l', 'l'});
  EXPECT_FALSE(DecodeAbiString(short_body).has_value());
}

void TestAdversarial() {
  // Truncated OffchainLookup (selector only, then short body).
  EXPECT_FALSE(ParseOffchainLookup(FromHex("0x556f1830")).has_value());
  EXPECT_FALSE(ParseOffchainLookup(FromHex("0x556f1830" + std::string(80, '0')))
                   .has_value());

  const auto good = BuildOffchainLookupRevert(
      "https://ccip.example.com/{sender}/{data}");
  const auto parsed = ParseOffchainLookup(good);
  EXPECT_TRUE(parsed.has_value());
  if (parsed) {
    EXPECT_EQ(parsed->urls.size(), 1u);
    EXPECT_EQ(parsed->urls[0], "https://ccip.example.com/{sender}/{data}");
  }

  EXPECT_FALSE(ParseOffchainLookup(
                   BuildOffchainLookupRevert("http://ccip.example.com/x"))
                   .has_value());
  EXPECT_FALSE(ParseOffchainLookup(
                   BuildOffchainLookupRevert("file:///etc/passwd"))
                   .has_value());
  EXPECT_FALSE(ParseOffchainLookup(
                   BuildOffchainLookupRevert("http://127.0.0.1/ccip"))
                   .has_value());
  EXPECT_FALSE(ParseOffchainLookup(
                   BuildOffchainLookupRevert("https://127.0.0.1/ccip"))
                   .has_value());
  EXPECT_FALSE(ParseOffchainLookup(
                   BuildOffchainLookupRevert("https://localhost/ccip"))
                   .has_value());

  // Integer-overflow URLs offset (0xffffffff).
  auto overflow = good;
  for (size_t i = 36; i < 68; ++i) overflow[i] = 0xff;
  EXPECT_FALSE(ParseOffchainLookup(overflow).has_value());

  // 64-byte labels are rejected by the strict hasher and by DnsEncode.
  const std::string sixty_four(64, 'a');
  EXPECT_FALSE(Namehash(sixty_four + ".eth").has_value());
  EXPECT_FALSE(DnsEncode(sixty_four + ".eth").has_value());
  EXPECT_TRUE(NamehashAllowLongLabels(sixty_four + ".310.reverse").has_value());

  // Invalid Bech32 checksum (last character flipped vs the well-known P2WPKH).
  EXPECT_FALSE(EncodeCoinAddress(
                   CoinType::kBitcoin,
                   "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t5")
                   .has_value());
  EXPECT_FALSE(EncodeCoinAddress(CoinType::kBitcoin, "bc1qinvalidchecksum")
                   .has_value());

  // Invalid Base58 alphabet and wrong length.
  EXPECT_FALSE(EncodeCoinAddress(CoinType::kSolana, "0OIl").has_value());
  EXPECT_FALSE(EncodeCoinAddress(CoinType::kSolana, "1").has_value());
  EXPECT_FALSE(EncodeCoinAddress(CoinType::kSolana, "zzzz").has_value());
}

void TestBenchmark() {
  using clock = std::chrono::steady_clock;
  const Hash256 node = *Namehash("foo.eth");
  const auto call60 = *EncodeAddrCalldata(node, CoinType::kEthereum);
  const auto call784 = *EncodeAddrCalldata(node, CoinType::kSui);
  const std::vector<std::vector<uint8_t>> calls{call60, call784};
  constexpr int kIters = 20000;

  auto run = [&](const char* name, const auto& fn) {
    for (int i = 0; i < 64; ++i) fn();
    const auto t0 = clock::now();
    for (int i = 0; i < kIters; ++i) fn();
    const auto us =
        std::chrono::duration<double, std::micro>(clock::now() - t0).count();
    const double ops = (us > 0.0) ? (static_cast<double>(kIters) * 1e6 / us) : 0.0;
    std::cout << "benchmark " << name << ": " << static_cast<long long>(ops)
              << " ops/sec (N=" << kIters << ", " << static_cast<long long>(us)
              << " us)\n";
    EXPECT_TRUE(ops > 0.0);
  };
  run("Namehash", [] { (void)Namehash("vitalik.eth"); });
  run("DnsEncode", [] { (void)DnsEncode("vitalik.eth"); });
  run("EncodeMulticallCalldata",
      [&] { (void)EncodeMulticallCalldata(calls); });
}

std::string Utf8(std::initializer_list<char32_t> cps) {
  std::string out;
  for (char32_t cp : cps) {
    if (cp < 0x80) {
      out.push_back(static_cast<char>(cp));
    } else if (cp < 0x800) {
      out.push_back(static_cast<char>(0xC0 | (cp >> 6)));
      out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
    } else if (cp < 0x10000) {
      out.push_back(static_cast<char>(0xE0 | (cp >> 12)));
      out.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
      out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
    } else {
      out.push_back(static_cast<char>(0xF0 | (cp >> 18)));
      out.push_back(static_cast<char>(0x80 | ((cp >> 12) & 0x3F)));
      out.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
      out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
    }
  }
  return out;
}

void ExpectName(std::string_view name, NameDisplayStatus status,
                NameRejectReason reason) {
  const auto r = ValidateNameForDisplay(name);
  EXPECT_EQ(static_cast<int>(r.status), static_cast<int>(status));
  EXPECT_EQ(static_cast<int>(r.reason), static_cast<int>(reason));
}

void TestNameGuard() {
  ExpectName("vitalik.eth", NameDisplayStatus::kValid, NameRejectReason::kNone);
  ExpectName("alice.sui", NameDisplayStatus::kValid, NameRejectReason::kNone);
  ExpectName("@deepbook/core", NameDisplayStatus::kValid,
             NameRejectReason::kNone);
  ExpectName("Alice-2.sui", NameDisplayStatus::kValid, NameRejectReason::kNone);

  ExpectName("", NameDisplayStatus::kRejected, NameRejectReason::kEmpty);
  ExpectName(" vitalik.eth", NameDisplayStatus::kRejected,
             NameRejectReason::kWhitespace);
  ExpectName("vitalik.eth ", NameDisplayStatus::kRejected,
             NameRejectReason::kWhitespace);
  ExpectName("vitalik .eth", NameDisplayStatus::kRejected,
             NameRejectReason::kWhitespace);
  ExpectName("foo..eth", NameDisplayStatus::kRejected,
             NameRejectReason::kEmptyLabel);
  ExpectName(".eth", NameDisplayStatus::kRejected, NameRejectReason::kEmptyLabel);
  ExpectName("vitalik.", NameDisplayStatus::kRejected,
             NameRejectReason::kEmptyLabel);
  ExpectName("org/", NameDisplayStatus::kRejected, NameRejectReason::kEmptyLabel);

  // ASCII controls must never be silently accepted.
  ExpectName(std::string("vita") + '\x01' + "lik.eth",
             NameDisplayStatus::kRejected, NameRejectReason::kControlCharacter);
  ExpectName(std::string("vitalik.eth") + '\x7f', NameDisplayStatus::kRejected,
             NameRejectReason::kControlCharacter);

  // Bidi overrides U+202A..U+202E, U+2066..U+2069, U+200E, U+200F.
  ExpectName("vitalik" + Utf8({0x202E}) + ".eth", NameDisplayStatus::kRejected,
             NameRejectReason::kBidiOverride);
  ExpectName(Utf8({0x202A}) + "vitalik.eth", NameDisplayStatus::kRejected,
             NameRejectReason::kBidiOverride);
  ExpectName("pay" + Utf8({0x2066}) + ".eth", NameDisplayStatus::kRejected,
             NameRejectReason::kBidiOverride);
  ExpectName("pay" + Utf8({0x200E}) + ".eth", NameDisplayStatus::kRejected,
             NameRejectReason::kBidiOverride);
  ExpectName("pay" + Utf8({0x200F}) + ".eth", NameDisplayStatus::kRejected,
             NameRejectReason::kBidiOverride);
  ExpectName("pay" + Utf8({0x2069}) + ".eth", NameDisplayStatus::kRejected,
             NameRejectReason::kBidiOverride);

  // Zero-width / invisible: U+200B..U+200D, U+FEFF.
  ExpectName("vita" + Utf8({0x200B}) + "lik.eth", NameDisplayStatus::kRejected,
             NameRejectReason::kZeroWidth);
  ExpectName("vita" + Utf8({0x200C}) + "lik.eth", NameDisplayStatus::kRejected,
             NameRejectReason::kZeroWidth);
  ExpectName("vita" + Utf8({0x200D}) + "lik.eth", NameDisplayStatus::kRejected,
             NameRejectReason::kZeroWidth);
  ExpectName(Utf8({0xFEFF}) + "vitalik.eth", NameDisplayStatus::kRejected,
             NameRejectReason::kZeroWidth);

  // Invalid UTF-8: overlong, truncated, surrogates, bare continuation.
  const std::string overlong_slash("\xC0\xAF""foo.eth", 3 + 7);
  // The string above is wrong because I mixed. Build explicitly:
  std::string overlong;
  overlong.push_back(static_cast<char>(0xC0));
  overlong.push_back(static_cast<char>(0xAF));  // overlong '/'
  overlong += "foo.eth";
  ExpectName(overlong, NameDisplayStatus::kRejected,
             NameRejectReason::kInvalidUtf8);

  std::string overlong_a;
  overlong_a.push_back(static_cast<char>(0xE0));
  overlong_a.push_back(static_cast<char>(0x80));
  overlong_a.push_back(static_cast<char>(0x81));  // overlong U+0001
  overlong_a += ".eth";
  ExpectName(overlong_a, NameDisplayStatus::kRejected,
             NameRejectReason::kInvalidUtf8);

  std::string truncated;
  truncated.push_back(static_cast<char>(0xE2));
  truncated.push_back(static_cast<char>(0x80));  // missing last byte of U+200B
  truncated += "vitalik.eth";
  ExpectName(truncated, NameDisplayStatus::kRejected,
             NameRejectReason::kInvalidUtf8);

  std::string surrogate;
  surrogate.push_back(static_cast<char>(0xED));
  surrogate.push_back(static_cast<char>(0xA0));
  surrogate.push_back(static_cast<char>(0x80));  // U+D800
  surrogate += ".eth";
  ExpectName(surrogate, NameDisplayStatus::kRejected,
             NameRejectReason::kInvalidUtf8);

  std::string continuation;
  continuation.push_back(static_cast<char>(0x80));
  continuation += "vitalik.eth";
  ExpectName(continuation, NameDisplayStatus::kRejected,
             NameRejectReason::kInvalidUtf8);

  // Punycode is never silently trusted.
  ExpectName("xn--fiqs8s.eth", NameDisplayStatus::kPunycodeWarning,
             NameRejectReason::kNone);
  ExpectName("XN--nxasmq6b.eth", NameDisplayStatus::kPunycodeWarning,
             NameRejectReason::kNone);

  // Raw non-ASCII and mixed-script confusables.
  // Cyrillic 'а' (U+0430) + Latin "lice.eth"
  ExpectName(Utf8({0x0430}) + "lice.eth", NameDisplayStatus::kRejected,
             NameRejectReason::kMixedScript);
  // All-Cyrillic label.
  ExpectName(Utf8({0x0432, 0x0438, 0x0442}) + ".eth",
             NameDisplayStatus::kRejected, NameRejectReason::kNonAscii);

  // ---- Address poisoning -----------------------------------------------
  const char* evm_known = "0x1234567890abcdef1234567890abcdef12345678";
  const char* evm_poison =
      "0x1234567800000000000000000000000012345678";  // first 4 + last 4 hex
  EXPECT_EQ(static_cast<int>(DetectAddressPoisoning(evm_poison, evm_known)),
            static_cast<int>(PoisoningRisk::kHigh));
  EXPECT_EQ(static_cast<int>(DetectAddressPoisoning(evm_known, evm_known)),
            static_cast<int>(PoisoningRisk::kNone));
  EXPECT_EQ(static_cast<int>(DetectAddressPoisoning(
                "0x9994567890abcdef1234567890abcdef12345678", evm_known)),
            static_cast<int>(PoisoningRisk::kNone));
  EXPECT_EQ(static_cast<int>(DetectAddressPoisoning("not-an-address", evm_known)),
            static_cast<int>(PoisoningRisk::kNone));

  // Sui 32-byte addresses: first 4 + last 4 hex after 0x.
  const char* sui_known =
      "0xabcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";
  const char* sui_poison =
      "0xabcdef01ffffffffffffffffffffffffffffffffffffffffffffffff23456789";
  EXPECT_EQ(static_cast<int>(DetectAddressPoisoning(sui_poison, sui_known)),
            static_cast<int>(PoisoningRisk::kHigh));
  EXPECT_EQ(static_cast<int>(DetectAddressPoisoning(
                "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
                sui_known)),
            static_cast<int>(PoisoningRisk::kNone));  // identical, no 0x
  // Different lengths (EVM vs Sui) are not compared.
  EXPECT_EQ(static_cast<int>(DetectAddressPoisoning(evm_known, sui_known)),
            static_cast<int>(PoisoningRisk::kNone));
}


// ---- ERC-3668 gateway policy (mirrors passki#204 isSafeCcipGatewayUrl) ----
void TestCcipReadGatewayPolicy() {
  const char* kSafe[] = {
      "https://ccip.example.com/{sender}/{data}.json",
      "https://ccip.passki.xyz/r/{sender}?data={data}",
      "HTTPS://CCIP.Example.COM/lookup",
      "https://gateway.example.com:8443/{sender}",
      "https://ccip.example.com./x",  // FQDN trailing dot
      "https://ccip.example.com",
      "https://a-b.example.com/u@{sender}",  // '@' in the path is fine
  };
  for (const char* url : kSafe) {
    if (!IsSafeCcipReadGatewayUrl(url)) std::cerr << "  unsafe? " << url << "\n";
    EXPECT_TRUE(IsSafeCcipReadGatewayUrl(url));
  }
  const char* kUnsafe[] = {
      "",
      "http://ccip.example.com/x",          // not HTTPS
      "file:///etc/passwd",
      "javascript:alert(1)",
      "data:text/plain,hi",
      "wss://ccip.example.com/",
      "https://",                           // no authority
      "https:///path",
      "https://localhost/x",
      "https://LOCALHOST./x",
      "https://foo.localhost/x",
      "https://printer.local/x",
      "https://metadata.google.internal/computeMetadata/v1/",
      "https://router.lan/",
      "https://box.localdomain/",
      "https://nas.home.arpa/",
      "https://127.0.0.1/ccip",
      "https://10.0.0.1/ccip",
      "https://169.254.169.254/latest/meta-data/",
      "https://2130706433/",                // decimal IPv4
      "https://0x7f000001/",                // hex IPv4
      "https://0x7f.1/",                    // WHATWG short hex IPv4
      "https://example.0x10/",              // ends in a hex number
      "https://017700000001/",              // octal IPv4
      "https://1.2.3/",
      "https://[::1]/",
      "https://[::ffff:127.0.0.1]/",
      "https://[fd00::1]:443/",
      "https://user:pass@ccip.example.com/",  // credentials
      "https://ccip.example.com@127.0.0.1/",  // userinfo confusion
      "https://ccip.example.com\\@127.0.0.1/",
      "https://ccip.example.com\\x",          // backslash
      "https://%6c%6fcalhost/",               // percent-encoded host
      "https://ccip.ex ample.com/",           // space
      "https://ccip.example.com/\t",          // control char
      "https://xn--e1afmkfd.xn--p1ai\xd0\xb0/",  // raw non-ASCII byte
      "https://intranet/",                    // single label
      "https://ccip..example.com/",           // empty label
      "https://-bad.example.com/",
      "https://bad-.example.com/",
      "https://ccip.example.com:0/",
      "https://ccip.example.com:65536/",
      "https://ccip.example.com:/",
      "https://ccip.example.com:44a/",
      "https://ccip.example_1.com/",          // non-LDH
  };
  for (const char* url : kUnsafe) {
    if (IsSafeCcipReadGatewayUrl(url)) std::cerr << "  safe? " << url << "\n";
    EXPECT_FALSE(IsSafeCcipReadGatewayUrl(url));
  }
  // 64-byte label and oversize URL.
  EXPECT_FALSE(IsSafeCcipReadGatewayUrl("https://" + std::string(64, 'a') +
                                        ".example.com/"));
  EXPECT_TRUE(IsSafeCcipReadGatewayUrl("https://" + std::string(63, 'a') +
                                       ".example.com/"));
  EXPECT_FALSE(IsSafeCcipReadGatewayUrl(
      "https://ccip.example.com/" + std::string(kMaxCcipReadUrlLength, 'a')));
}

// EIP-3668 step 5 (sender) + step 9 (failover) + template substitution.
void TestCcipReadRequest() {
  const std::string sender = "0x1111111111111111111111111111111111111111";

  // A hostile first URL no longer poisons the whole lookup: it is dropped
  // and the safe gateway is kept in order.
  const auto mixed = ParseOffchainLookup(BuildOffchainLookupRevertUrls(
      {"https://127.0.0.1/{sender}", "https://ccip-a.example.com/{sender}/{data}",
       "http://ccip-b.example.com/", "https://ccip-c.example.com/post"}));
  EXPECT_TRUE(mixed.has_value());
  if (!mixed) return;
  EXPECT_EQ(mixed->urls.size(), 2u);
  EXPECT_EQ(mixed->urls[0], "https://ccip-a.example.com/{sender}/{data}");
  EXPECT_EQ(mixed->urls[1], "https://ccip-c.example.com/post");

  // All URLs unsafe -> whole lookup rejected.
  EXPECT_FALSE(ParseOffchainLookup(BuildOffchainLookupRevertUrls(
                   {"http://a.example.com/", "https://localhost/"}))
                   .has_value());
  // Zero URLs -> rejected.
  EXPECT_FALSE(ParseOffchainLookup(BuildOffchainLookupRevertUrls({})).has_value());
  // 17 URLs (> kMaxCcipReadUrls) -> rejected.
  std::vector<std::string_view> many(17, "https://ccip.example.com/");
  EXPECT_FALSE(ParseOffchainLookup(BuildOffchainLookupRevertUrls(many)).has_value());

  // GET with {data}: both placeholders substituted, lowercase hex.
  const auto get = BuildCcipReadRequest(*mixed, sender, 0);
  EXPECT_TRUE(get.has_value());
  if (get) {
    EXPECT_EQ(get->url, "https://ccip-a.example.com/" + sender + "/0xaabb");
    EXPECT_FALSE(get->use_post);
    EXPECT_TRUE(get->json_body.empty());
  }
  // POST without {data}: JSON body carries sender + data.
  const auto post = BuildCcipReadRequest(*mixed, sender, 1);
  EXPECT_TRUE(post.has_value());
  if (post) {
    EXPECT_EQ(post->url, "https://ccip-c.example.com/post");
    EXPECT_TRUE(post->use_post);
    EXPECT_EQ(post->json_body,
              R"({"data":"0xaabb","sender":")" + sender + R"("})");
  }
  // Checksummed / uppercase expected sender still matches (case-insensitive).
  EXPECT_TRUE(BuildCcipReadRequest(*mixed,
                                   "0X1111111111111111111111111111111111111111",
                                   0)
                  .has_value());
  // Sender mismatch (EIP-3668 step 5) and out-of-range index.
  EXPECT_FALSE(BuildCcipReadRequest(
                   *mixed, "0x2222222222222222222222222222222222222222", 0)
                   .has_value());
  EXPECT_FALSE(BuildCcipReadRequest(*mixed, "not-an-address", 0).has_value());
  EXPECT_FALSE(BuildCcipReadRequest(*mixed, sender, 2).has_value());

  // Substitution must not be able to move the authority.
  OffchainLookup crafted = *mixed;
  crafted.urls = {"https://{sender}.example.com/x"};
  // 0x... is a valid LDH label, so this stays on example.com: allowed.
  EXPECT_TRUE(BuildCcipReadRequest(crafted, sender, 0).has_value());
  crafted.urls = {"https://{data}/x"};  // host becomes "0xaabb" -> IPv4-ish
  EXPECT_FALSE(BuildCcipReadRequest(crafted, sender, 0).has_value());
  // Oversized callData in a GET template is bounded.
  crafted.urls = {"https://ccip.example.com/{data}"};
  crafted.call_data.assign(kMaxCcipReadUrlLength, 0xab);
  EXPECT_FALSE(BuildCcipReadRequest(crafted, sender, 0).has_value());
  // ...but the same payload over POST is fine (body, not URL).
  crafted.urls = {"https://ccip.example.com/post"};
  EXPECT_TRUE(BuildCcipReadRequest(crafted, sender, 0).has_value());
}

// ENSIP-11 chain-id bounds and the ENSIP-19 default EVM coin type.
void TestEnsip11Bounds() {
  EXPECT_FALSE(EvmChainIdToCoinType(0).has_value());
  EXPECT_EQ(static_cast<uint32_t>(*EvmChainIdToCoinType(kMaxEnsip11ChainId)),
            0xffffffffu);
  EXPECT_FALSE(EvmChainIdToCoinType(kMaxEnsip11ChainId + 1).has_value());
  EXPECT_FALSE(EvmChainIdToCoinType(0xffffffffu).has_value());
  EXPECT_FALSE(EvmChainIdToCoinType(0x100000001ull).has_value());  // > u32
  EXPECT_EQ(static_cast<uint32_t>(*EvmChainIdToCoinType(11155111)),
            0x80aa36a7u);  // Sepolia

  // Round-trip every boundary chain id.
  for (uint64_t id : std::initializer_list<uint64_t>{2, 10, 8453, 42161, 0x7ffffffe,
                      kMaxEnsip11ChainId}) {
    const auto ct = EvmChainIdToCoinType(id);
    EXPECT_TRUE(ct.has_value());
    if (ct) EXPECT_EQ(static_cast<uint64_t>(*CoinTypeToEvmChainId(*ct)), id);
  }

  // kDefaultEvm (0x80000000) is EVM but names no single chain.
  EXPECT_EQ(static_cast<uint32_t>(CoinType::kDefaultEvm), 0x80000000u);
  EXPECT_TRUE(IsEvmCoinType(CoinType::kDefaultEvm));
  EXPECT_FALSE(CoinTypeToEvmChainId(CoinType::kDefaultEvm).has_value());
  const std::string evm = "0x1111111111111111111111111111111111111111";
  const auto enc = EncodeCoinAddress(CoinType::kDefaultEvm, evm);
  EXPECT_TRUE(enc.has_value());
  if (enc) EXPECT_EQ(*DecodeCoinAddress(CoinType::kDefaultEvm, *enc), evm);

  // ENSIP-19 reverse names: default and an L2.
  const auto def = BuildReverseNode(CoinType::kDefaultEvm, evm);
  EXPECT_TRUE(def.has_value());
  if (def) {
    EXPECT_EQ(def->name,
              "1111111111111111111111111111111111111111.default.reverse");
    EXPECT_EQ(ToHex(def->node), ToHex(*NamehashAllowLongLabels(def->name)));
  }
  const auto base = BuildReverseNode(CoinType::kBase, evm);
  EXPECT_TRUE(base.has_value());
  if (base) {
    EXPECT_EQ(base->name,
              "1111111111111111111111111111111111111111.80002105.reverse");
  }

  // addr(bytes32,uint256) encodes the full 32-bit coin type for the max id.
  const Hash256 node = *Namehash("foo.eth");
  const auto call = EncodeAddrCalldata(node, *EvmChainIdToCoinType(kMaxEnsip11ChainId));
  EXPECT_TRUE(call.has_value());
  if (call) {
    EXPECT_EQ(call->size(), 4u + 32u + 32u);
    EXPECT_EQ(ToHex(std::vector<uint8_t>(call->end() - 4, call->end())),
              "0xffffffff");
  }
}

// Invisible / default-ignorable padding and UTS-46 alternate dots.
void TestNameGuardInvisible() {
  struct Case {
    char32_t cp;
    NameRejectReason reason;
  };
  const Case cases[] = {
      {0x00AD, NameRejectReason::kInvisibleCharacter},   // soft hyphen
      {0x034F, NameRejectReason::kInvisibleCharacter},   // CGJ
      {0x115F, NameRejectReason::kInvisibleCharacter},   // Hangul filler
      {0x180E, NameRejectReason::kInvisibleCharacter},   // Mongolian VS
      {0x2062, NameRejectReason::kInvisibleCharacter},   // invisible times
      {0x3164, NameRejectReason::kInvisibleCharacter},   // Hangul filler
      {0xFE0F, NameRejectReason::kInvisibleCharacter},   // VS16
      {0xFFA0, NameRejectReason::kInvisibleCharacter},   // halfwidth filler
      {0x1D173, NameRejectReason::kInvisibleCharacter},  // musical format
      {0xE0041, NameRejectReason::kInvisibleCharacter},  // TAG LATIN A
      {0xE0100, NameRejectReason::kInvisibleCharacter},  // VS17
      {0x2060, NameRejectReason::kZeroWidth},            // word joiner
      {0x061C, NameRejectReason::kBidiOverride},         // Arabic letter mark
      {0x3002, NameRejectReason::kAlternateDot},         // ideographic stop
      {0xFF0E, NameRejectReason::kAlternateDot},         // fullwidth stop
      {0xFF61, NameRejectReason::kAlternateDot},         // halfwidth stop
  };
  for (const Case& c : cases) {
    // Middle of a label, and replacing the dot.
    ExpectName("vita" + Utf8({c.cp}) + "lik.eth", NameDisplayStatus::kRejected,
               c.reason);
    ExpectName("vitalik" + Utf8({c.cp}) + "eth", NameDisplayStatus::kRejected,
               c.reason);
  }
  // Fullwidth Latin letters render like ASCII but are non-ASCII.
  ExpectName(Utf8({0xFF56, 0xFF49}) + "talik.eth", NameDisplayStatus::kRejected,
             NameRejectReason::kMixedScript);
  // Greek omicron in a Latin label.
  ExpectName("g" + Utf8({0x03BF}) + "ogle.eth", NameDisplayStatus::kRejected,
             NameRejectReason::kMixedScript);
  // Surrogate code point encoded as UTF-8 (CESU-8) is invalid.
  ExpectName(std::string("a\xed\xa0\x80.eth"), NameDisplayStatus::kRejected,
             NameRejectReason::kInvalidUtf8);
  // Above U+10FFFF.
  ExpectName(std::string("a\xf4\x90\x80\x80.eth"), NameDisplayStatus::kRejected,
             NameRejectReason::kInvalidUtf8);
}

// Address poisoning across hex / bech32 / base58 and display shortening.
void TestPoisoningMultichain() {
  auto risk = [](std::string_view a, std::string_view b) {
    return static_cast<int>(DetectAddressPoisoning(a, b));
  };
  const int kHigh = static_cast<int>(PoisoningRisk::kHigh);
  const int kNone = static_cast<int>(PoisoningRisk::kNone);

  // EIP-55 checksum casing is not entropy.
  const char* evm_known = "0x52908400098527886E0F7030069857D2E4169EE7";
  EXPECT_EQ(risk("0x5290840009852788000000000000000000009ee7", evm_known), kHigh);
  EXPECT_EQ(risk("0x52908400098527886e0f7030069857d2e4169ee7", evm_known), kNone);
  // Missing 0x on the candidate still compares.
  EXPECT_EQ(risk("5290000000000000000000000000000000009ee7", evm_known), kHigh);
  // Surrounding whitespace (copy/paste) is ignored.
  EXPECT_EQ(risk("  0x5290000000000000000000000000000000009EE7\n", evm_known),
            kHigh);
  // Only prefix, or only suffix, matching is not flagged.
  EXPECT_EQ(risk("0x5290ffffffffffffffffffffffffffffffffffff", evm_known), kNone);
  EXPECT_EQ(risk("0xffffffffffffffffffffffffffffffffffff9ee7", evm_known), kNone);
  // 3+4 is below the threshold; "0x" must never count as a matched prefix.
  EXPECT_EQ(risk("0x529f000000000000000000000000000000009ee7", evm_known), kNone);
  // Odd-length / non-hex garbage never matches.
  EXPECT_EQ(risk("0x5290840009852788000000000000000000009ee", evm_known), kNone);

  // Bitcoin bech32: `bc1q` is stripped so it cannot satisfy the prefix.
  const char* btc_known = "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq";
  EXPECT_EQ(risk("bc1qar0sqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq5mdq", btc_known), kHigh);
  EXPECT_EQ(risk("BC1QAR0SQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQ5MDQ", btc_known), kHigh);
  EXPECT_EQ(risk("bc1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq5mdq", btc_known), kNone);
  // Mixed-case bech32 is invalid (BIP-173) and never compared.
  EXPECT_EQ(risk("bc1qAR0sqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq5mdq", btc_known), kNone);
  // Different witness version / network never match.
  EXPECT_EQ(risk("bc1par0sqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq5mdq", btc_known), kNone);
  EXPECT_EQ(risk("tb1qar0sqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq5mdq", btc_known), kNone);

  // Solana base58 is case-sensitive.
  const char* sol_known = "7EcDhSYGxXyscszYEp35KHN8vvw3svAuLKTzXwCFLtV";
  EXPECT_EQ(risk("7EcDzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzLtV", sol_known), kNone);
  EXPECT_EQ(risk("7EcDzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzFLtV", sol_known), kHigh);
  EXPECT_EQ(risk("7ecdzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzFLtV", sol_known), kNone);
  // Kinds never cross-match.
  EXPECT_EQ(risk(sol_known, evm_known), kNone);
  EXPECT_EQ(risk(btc_known, evm_known), kNone);

  // Address-book scan.
  const std::string_view book[] = {sol_known, btc_known, evm_known};
  EXPECT_EQ(static_cast<int>(DetectAddressPoisoningInList(
                "0x5290000000000000000000000000000000009ee7", book)),
            kHigh);
  EXPECT_EQ(static_cast<int>(DetectAddressPoisoningInList(evm_known, book)),
            kNone);
  EXPECT_EQ(static_cast<int>(DetectAddressPoisoningInList(
                evm_known, std::span<const std::string_view>())),
            kNone);

  // Display shortening keeps the chain prefix out of the entropy budget
  // (brave/brave-browser#47416 test plan).
  EXPECT_EQ(ShortenAddressForDisplay(btc_known), "bc1qar0s***5mdq");
  EXPECT_EQ(ShortenAddressForDisplay(
                "0x1111222233334444555566667777888899990000"),
            "0x1111***0000");
  EXPECT_EQ(ShortenAddressForDisplay(sol_known), "7EcD***FLtV");
  EXPECT_EQ(ShortenAddressForDisplay(sol_known, 6), "7EcDhS***wCFLtV");
  EXPECT_EQ(ShortenAddressForDisplay("0xabc"), "0xabc");
  EXPECT_EQ(ShortenAddressForDisplay(""), "");
  EXPECT_EQ(ShortenAddressForDisplay(evm_known, 0), evm_known);
}

// Deterministic structure-aware fuzz smoke test. Under ASan/UBSan this
// catches out-of-bounds reads and overflow in the ABI / UTF-8 parsers; in
// brave-core the same entry points belong in a libFuzzer target.
void TestFuzzSmoke() {
  uint64_t state = 0x9e3779b97f4a7c15ull;
  auto next = [&state]() {
    state ^= state << 13;
    state ^= state >> 7;
    state ^= state << 17;
    return state;
  };
  const auto seed = BuildOffchainLookupRevertUrls(
      {"https://a.example.com/{sender}/{data}", "https://b.example.com/"});
  size_t parsed_ok = 0;
  for (int iter = 0; iter < 20000; ++iter) {
    std::vector<uint8_t> buf = seed;
    const size_t mutations = 1 + next() % 8;
    for (size_t m = 0; m < mutations; ++m) {
      const size_t pos = next() % buf.size();
      switch (next() % 4) {
        case 0:
          buf[pos] = static_cast<uint8_t>(next());
          break;
        case 1:
          buf[pos] = 0xff;
          break;
        case 2:
          buf.resize(pos + 1);
          break;
        default:
          buf.insert(buf.begin() + static_cast<std::ptrdiff_t>(pos), 32, 0);
          break;
      }
    }
    if (const auto lookup = ParseOffchainLookup(buf)) {
      ++parsed_ok;
      for (const auto& url : lookup->urls) {
        if (!IsSafeCcipReadGatewayUrl(url)) ++g_failed;
      }
      for (size_t i = 0; i < lookup->urls.size(); ++i) {
        (void)BuildCcipReadRequest(*lookup, lookup->sender, i);
      }
    }
    (void)DecodeAbiString(buf);
    const std::string_view as_text(reinterpret_cast<const char*>(buf.data()),
                                   buf.size());
    (void)ValidateNameForDisplay(as_text);
    (void)IsSafeCcipReadGatewayUrl(as_text);
    (void)DetectAddressPoisoning(as_text, "0x1111111111111111111111111111111111111111");
    (void)ShortenAddressForDisplay(as_text);
  }
  // Some mutations leave the payload valid; all of them must stay in-bounds.
  EXPECT_TRUE(parsed_ok > 0);
}
}  // namespace

int main() {
  RUN_TEST(TestKeccak);
  RUN_TEST(TestNamehash);
  RUN_TEST(TestDnsEncode);
  RUN_TEST(TestCoinAddresses);
  RUN_TEST(TestCalldata);
  RUN_TEST(TestOffchainLookup);
  RUN_TEST(TestReverse);
  RUN_TEST(TestEnsip11);
  RUN_TEST(TestTextAbi);
  RUN_TEST(TestAdversarial);
  RUN_TEST(TestBenchmark);
  RUN_TEST(TestNameGuard);
  RUN_TEST(TestCcipReadGatewayPolicy);
  RUN_TEST(TestCcipReadRequest);
  RUN_TEST(TestEnsip11Bounds);
  RUN_TEST(TestNameGuardInvisible);
  RUN_TEST(TestPoisoningMultichain);
  RUN_TEST(TestFuzzSmoke);
  std::cout << g_passed << " assertions passed, " << g_failed << " failed, "
            << g_test_cases << " test cases.\n";
  return g_failed == 0 ? 0 : 1;
}
