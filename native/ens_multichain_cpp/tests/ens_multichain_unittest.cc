// Copyright 2026 The Brave Authors. All rights reserved.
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

#define RUN_TEST(fn)                                                        \
  do {                                                                      \
    g_current = #fn;                                                        \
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

void TestOffchainLookup() {
  const auto encoded = FromHex(
            "0x556f1830000000000000000000000000111111111111111111111111111111111111111100000000000000000000000000000000000000000000000000000000000000a00000000000000000000000000000000000000000000000000000000000000140b4a8580100000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000018000000000000000000000000000000000000000000000000000000000000000010000000000000000000000000000000000000000000000000000000000000040000000000000000000000000000000000000000000000000000000000000002868747470733a2f2f636369702e6578616d706c652e636f6d2f7b73656e6465727d2f7b646174617d0000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000002aabb0000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000001cc00000000000000000000000000000000000000000000000000000000000000");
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
std::vector<uint8_t> BuildOffchainLookupRevert(std::string_view url) {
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
  const auto url_bytes = dyn(std::span<const uint8_t>(
      reinterpret_cast<const uint8_t*>(url.data()), url.size()));
  const auto call_bytes = dyn(std::span<const uint8_t>(calldata_b, 2));
  const auto extra_bytes = dyn(std::span<const uint8_t>(extra_b, 1));

  // urls[] is one dynamic string. Head at body offset 160 (0xa0):
  //   count=1, offset=64, then the string body.
  std::vector<uint8_t> urls;
  const auto count = EncodeU256ForTest(1);
  const auto item_rel = EncodeU256ForTest(64);
  urls.insert(urls.end(), count.begin(), count.end());
  urls.insert(urls.end(), item_rel.begin(), item_rel.end());
  urls.insert(urls.end(), url_bytes.begin(), url_bytes.end());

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

void TestEnsip11() {
  EXPECT_EQ(static_cast<uint32_t>(EvmChainIdToCoinType(1)), 60u);
  EXPECT_EQ(static_cast<uint32_t>(EvmChainIdToCoinType(8453)), 0x80002105u);
  EXPECT_EQ(static_cast<uint32_t>(EvmChainIdToCoinType(42161)), 0x8000a4b1u);
  EXPECT_EQ(static_cast<uint32_t>(EvmChainIdToCoinType(10)), 0x8000000au);
  EXPECT_EQ(static_cast<uint32_t>(EvmChainIdToCoinType(137)), 0x80000089u);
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
  EXPECT_TRUE(IsEvmCoinType(EvmChainIdToCoinType(11155111)));
  EXPECT_FALSE(IsEvmCoinType(CoinType::kSui));
  EXPECT_EQ(kEnsip11CoinTypeFlag, 0x80000000u);

  const std::string evm = "0x1111111111111111111111111111111111111111";
  const CoinType l2s[] = {CoinType::kBase, CoinType::kArbitrum,
                          CoinType::kOptimism, CoinType::kPolygon,
                          EvmChainIdToCoinType(11155111)};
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
  std::cout << g_passed << " assertions passed, " << g_failed << " failed, "
            << "12 test cases.\n";
  return g_failed == 0 ? 0 : 1;
}
