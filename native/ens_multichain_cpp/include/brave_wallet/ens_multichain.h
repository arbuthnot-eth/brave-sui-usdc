// Copyright 2026 The Brave Authors. All rights reserved.
// A standalone, brave-core-idiomatic ENSIP-9 / ENSIP-19 helper.
// Modeled on components/brave_wallet/browser/ conventions.

#ifndef BRAVE_WALLET_ENS_MULTICHAIN_H_
#define BRAVE_WALLET_ENS_MULTICHAIN_H_

#include <array>
#include <cstdint>
#include <optional>
#include <span>
#include <string>
#include <string_view>
#include <vector>

namespace brave_wallet {

using Hash256 = std::array<uint8_t, 32>;

// Keccak-256 with the original Ethereum/Keccak domain padding (dsbyte 0x01),
// matching `eth_hash` / `brave_wallet::KeccakHash`. This is NOT NIST SHA3-256
// (dsbyte 0x06).
Hash256 KeccakHash(std::span<const uint8_t> data);

namespace ens {

// SLIP-44 coin types used as ENSIP-9 `addr(bytes32,uint256)` ids, plus
// ENSIP-11 EVM L2 coin types (`0x80000000 | chain_id`). Ethereum mainnet
// stays 60 — it is not `0x80000001`.
inline constexpr uint32_t kEnsip11CoinTypeFlag = 0x80000000u;

enum class CoinType : uint32_t {
  kBitcoin = 0,
  kEthereum = 60,
  kSolana = 501,
  kSui = 784,
  kOptimism = kEnsip11CoinTypeFlag | 10u,
  kPolygon = kEnsip11CoinTypeFlag | 137u,
  kArbitrum = kEnsip11CoinTypeFlag | 42161u,
  kBase = kEnsip11CoinTypeFlag | 8453u,
};

// ENSIP-11: Base 8453, Arbitrum 42161, Optimism 10, Polygon 137, and any
// other EVM chain id map to `0x80000000 | chain_id`. Chain id 1 stays 60.
CoinType EvmChainIdToCoinType(uint32_t chain_id);
std::optional<uint32_t> CoinTypeToEvmChainId(CoinType coin_type);
bool IsEvmCoinType(CoinType coin_type);

struct OffchainLookup {
  std::string sender;              // 0x-prefixed 20-byte address
  std::vector<std::string> urls;   // HTTPS only
  std::vector<uint8_t> call_data;
  std::string callback_function;   // 0x-prefixed 4-byte selector
  std::vector<uint8_t> extra_data;
};

struct ReverseNode {
  std::string name;  // ENSIP-19 reverse name
  Hash256 node;      // EIP-137 namehash of `name`
};

// EIP-137 namehash. The empty name is the 32-byte zero node. Names are
// UTS-46-lite normalized (trim, lowercase, ASCII label validation). Returns
// nullopt on invalid input. Labels longer than 63 bytes are rejected except
// via `NamehashAllowLongLabels` (used for 64-hex ENSIP-19 reverse names).
std::optional<Hash256> Namehash(std::string_view name);
std::optional<Hash256> NamehashAllowLongLabels(std::string_view name);

// RFC-1035 DNS wire encoding, including the root zero terminator.
// Rejects labels longer than 63 bytes and encodings longer than 255 bytes.
std::optional<std::vector<uint8_t>> DnsEncode(std::string_view name);

// ENSIP-9 / ENSIP-11 coin-type address encode/decode.
// Sui (784): 32 raw bytes. EVM (60 and every ENSIP-11 L2): 20 bytes.
// Solana (501): 32-byte Base58. BTC (0): P2WPKH `0x0014` + 20-byte witness.
std::optional<std::vector<uint8_t>> EncodeCoinAddress(CoinType coin_type,
                                                    std::string_view address);
std::optional<std::string> DecodeCoinAddress(CoinType coin_type,
                                             std::span<const uint8_t> data);

// Public Resolver calldata.
//   addr(bytes32,uint256)              selector 0xf1cb7e06
//   setAddr(bytes32,uint256,bytes)     selector 0x8b95dd71
//   multicall(bytes[])                 selector 0xac9650d8
//   text(bytes32,string)               selector 0x59d1d43c
//   setText(bytes32,string,string)     selector 0x10f13a8c
std::optional<std::vector<uint8_t>> EncodeAddrCalldata(const Hash256& node,
                                                       CoinType coin_type);
std::optional<std::vector<uint8_t>> EncodeSetAddrCalldata(
    const Hash256& node,
    CoinType coin_type,
    std::span<const uint8_t> address_bytes);
std::optional<std::vector<uint8_t>> EncodeMulticallCalldata(
    std::span<const std::vector<uint8_t>> calls);

// MVR / ENS text records (`mvr.version`, `mvr.sui`, `mvr.abi`, `mvr.idl`,
// `mvr.walrus`). Encoders use strict 32-byte word padding. `DecodeAbiString`
// rejects overflowing offsets (e.g. 0xffffffff) and truncated payloads.
std::optional<std::vector<uint8_t>> EncodeTextCalldata(const Hash256& node,
                                                       std::string_view key);
std::optional<std::vector<uint8_t>> EncodeSetTextCalldata(
    const Hash256& node,
    std::string_view key,
    std::string_view value);
std::optional<std::string> DecodeAbiString(std::span<const uint8_t> data);

// ERC-3668 OffchainLookup (`0x556f1830`). Rejects non-HTTPS URLs and
// malformed ABI offsets.
std::optional<OffchainLookup> ParseOffchainLookup(
    std::span<const uint8_t> revert_data);

// ENSIP-19 reverse name + node:
//   EVM 60      -> <40-hex>.addr.reverse
//   Sui 784     -> <64-hex>.310.reverse
//   Solana 501  -> <64-hex>.1f5.reverse
std::optional<ReverseNode> BuildReverseNode(CoinType coin_type,
                                            std::string_view address);

// Constant-time comparison of the address that was reversed against a
// forward-resolved coin record.
bool VerifyForwardReverseMatch(CoinType coin_type,
                               std::string_view reverse_address,
                               std::string_view forward_address);

// ---- Display-name anti-spoofing (phishing / homoglyph / bidi) ----

enum class NameDisplayStatus : uint8_t {
  kValid = 0,
  kPunycodeWarning = 1,  // contains an xn-- label; never silently trusted
  kRejected = 2,
};

enum class NameRejectReason : uint8_t {
  kNone = 0,
  kEmpty = 1,
  kWhitespace = 2,
  kControlCharacter = 3,
  kBidiOverride = 4,
  kZeroWidth = 5,
  kInvalidUtf8 = 6,
  kEmptyLabel = 7,
  kNonAscii = 8,
  kMixedScript = 9,
};

struct NameDisplayResult {
  NameDisplayStatus status = NameDisplayStatus::kRejected;
  NameRejectReason reason = NameRejectReason::kEmpty;
};

// Rejects bidi overrides, zero-width / invisible characters, ASCII
// controls, leading/trailing whitespace, empty labels, invalid UTF-8
// (including overlong and truncated sequences), mixed-script labels,
// and raw non-ASCII confusable characters. Punycode (`xn--`) labels
// are accepted only with kPunycodeWarning so the UI never renders a
// homoglyph as a trusted name.
NameDisplayResult ValidateNameForDisplay(std::string_view name);

enum class PoisoningRisk : uint8_t {
  kNone = 0,
  kHigh = 1,
};

// Classic lookalike address-poisoning: the candidate shares a 4+ hex
// character prefix and a 4+ hex character suffix with `known_address`
// (after an optional `0x`) while the middle bytes differ.
PoisoningRisk DetectAddressPoisoning(std::string_view candidate,
                                     std::string_view known_address);

}  // namespace ens
}  // namespace brave_wallet

#endif  // BRAVE_WALLET_ENS_MULTICHAIN_H_
