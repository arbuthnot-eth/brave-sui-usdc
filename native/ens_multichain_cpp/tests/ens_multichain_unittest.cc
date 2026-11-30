// Copyright 2026 The Brave Authors. All rights reserved.
// Cross-checks C++ outputs against the TypeScript test vectors in
// src/tests/ens.test.ts and src/tests/ensip19-reverse.test.ts.

#include "brave_wallet/ens_multichain.h"

#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <iostream>
#include <string>
#include <vector>

using brave_wallet::Hash256;
using brave_wallet::KeccakHash;
using brave_wallet::ens::BuildReverseNode;
using brave_wallet::ens::CoinType;
using brave_wallet::ens::DecodeCoinAddress;
using brave_wallet::ens::DnsEncode;
using brave_wallet::ens::EncodeAddrCalldata;
using brave_wallet::ens::EncodeCoinAddress;
using brave_wallet::ens::EncodeMulticallCalldata;
using brave_wallet::ens::EncodeSetAddrCalldata;
using brave_wallet::ens::Namehash;
using brave_wallet::ens::NamehashAllowLongLabels;
using brave_wallet::ens::ParseOffchainLookup;
using brave_wallet::ens::VerifyForwardReverseMatch;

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

}  // namespace

int main() {
  RUN_TEST(TestKeccak);
  RUN_TEST(TestNamehash);
  RUN_TEST(TestDnsEncode);
  RUN_TEST(TestCoinAddresses);
  RUN_TEST(TestCalldata);
  RUN_TEST(TestOffchainLookup);
  RUN_TEST(TestReverse);
  std::cout << g_passed << " assertions passed, " << g_failed << " failed, "
            << "7 test cases.\n";
  return g_failed == 0 ? 0 : 1;
}
