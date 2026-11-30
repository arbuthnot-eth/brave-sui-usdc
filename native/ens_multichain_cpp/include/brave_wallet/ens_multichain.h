// Copyright (c) 2026 The Brave Authors. All rights reserved.
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this file,
// You can obtain one at https://mozilla.org/MPL/2.0/.

// Standalone ENSIP-9 / ENSIP-11 / ENSIP-19 / ERC-3668 helpers written to drop
// into brave-core as components/brave_wallet/browser/ens_multichain.{h,cc}
// next to ens_resolver_task.{h,cc} and ens_address_utils.{h,cc}
// (brave/brave-core#41748). Pure functions: no network I/O, no //base, no
// globals, so the same code builds standalone (CMake, -Werror, ASan/UBSan)
// and under GN. In brave-core, swap the local Keccak for
// //brave/components/brave_wallet/common/hash_utils.h and the URL checks for
// GURL (see docs/brave-wallet-core-architecture.md).

#ifndef BRAVE_COMPONENTS_BRAVE_WALLET_BROWSER_ENS_MULTICHAIN_H_
#define BRAVE_COMPONENTS_BRAVE_WALLET_BROWSER_ENS_MULTICHAIN_H_

#include <array>
#include <cstddef>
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
// ENSIP-11 only defines `0x80000000 | chain_id` for chain ids below 2^31.
// Mirrors the bound in GetEnsCoinType (brave/brave-core#41748).
inline constexpr uint64_t kMaxEnsip11ChainId = 0x7fffffffu;

enum class CoinType : uint32_t {
  kBitcoin = 0,
  kEthereum = 60,
  kSolana = 501,
  kSui = 784,
  kOptimism = kEnsip11CoinTypeFlag | 10u,
  kPolygon = kEnsip11CoinTypeFlag | 137u,
  kArbitrum = kEnsip11CoinTypeFlag | 42161u,
  kBase = kEnsip11CoinTypeFlag | 8453u,
  // ENSIP-19 "default" EVM coin type (chain id 0). Reverse records under
  // `<addr>.default.reverse` apply to every EVM chain without its own record.
  kDefaultEvm = kEnsip11CoinTypeFlag,
};

// ENSIP-11: Base 8453, Arbitrum 42161, Optimism 10, Polygon 137, and any
// other EVM chain id map to `0x80000000 | chain_id`. Chain id 1 stays 60.
// Returns nullopt for chain id 0 (use CoinType::kDefaultEvm explicitly) and
// for chain ids above kMaxEnsip11ChainId, which would otherwise alias another
// coin type once OR-ed with the flag.
std::optional<CoinType> EvmChainIdToCoinType(uint64_t chain_id);
// Inverse of EvmChainIdToCoinType. Returns nullopt for non-EVM coin types and
// for kDefaultEvm (which names no single chain).
std::optional<uint32_t> CoinTypeToEvmChainId(CoinType coin_type);
bool IsEvmCoinType(CoinType coin_type);

struct OffchainLookup {
  OffchainLookup();
  OffchainLookup(const OffchainLookup&);
  OffchainLookup(OffchainLookup&&) noexcept;
  OffchainLookup& operator=(const OffchainLookup&);
  OffchainLookup& operator=(OffchainLookup&&) noexcept;
  ~OffchainLookup();

  std::string sender;              // 0x-prefixed lowercase 20-byte address
  std::vector<std::string> urls;   // only URLs that passed
                                   // IsSafeCcipReadGatewayUrl, in order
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

// ERC-3668 gateway URL policy (SSRF hardening). Accepts only
// `https://<public DNS name>[:port]/...` and rejects:
//   - any scheme other than https (http, file, data, javascript, ...)
//   - userinfo (`user:pass@host`) and backslashes (WHATWG treats `\` as `/`)
//   - localhost, *.localhost, *.local, *.internal, *.lan, *.localdomain,
//     *.home.arpa, metadata.google.internal
//   - IPv4 in any WHATWG form (dotted, single integer, hex `0x7f.1`, octal)
//     and every IPv6 literal (`[::1]`, `[::ffff:127.0.0.1]`)
//   - single-label hosts, non-LDH host characters (percent-encoding,
//     Unicode), labels over 63 bytes, invalid or zero ports
// In brave-core this check is applied on top of GURL::SchemeIsCryptographic()
// in EnsResolverTask::FetchOffchainData().
bool IsSafeCcipReadGatewayUrl(std::string_view url);

// ERC-3668 OffchainLookup (`0x556f1830`). Rejects malformed ABI offsets and
// truncated payloads. Unsafe gateway URLs are dropped (not fatal) so the
// client can fail over to the next one, per EIP-3668 client lookup step 9;
// the whole revert is rejected only when no safe URL remains or there are
// more than kMaxCcipReadUrls entries.
inline constexpr size_t kMaxCcipReadUrls = 16;
std::optional<OffchainLookup> ParseOffchainLookup(
    std::span<const uint8_t> revert_data);

// One gateway request for ERC-3668 client lookup steps 5-9.
struct CcipReadRequest {
  std::string url;        // {sender}/{data} substituted, re-validated
  bool use_post = false;  // true when the template has no {data}
  std::string json_body;  // {"data":"0x..","sender":"0x.."} when use_post
};

// Upper bound on a substituted gateway URL. A GET with `{data}` hex-encodes
// the full callData, so oversized payloads must not produce unbounded URLs.
inline constexpr size_t kMaxCcipReadUrlLength = 8192;

// Builds the request for `lookup.urls[url_index]`. Returns nullopt when:
//   - `lookup.sender` does not equal `expected_sender` (the contract that
//     reverted; EIP-3668 step 5, compared case-insensitively),
//   - `url_index` is out of range,
//   - the substituted URL is no longer a safe gateway URL or is longer than
//     kMaxCcipReadUrlLength.
// Callers iterate url_index = 0..urls.size()-1 to fail over between gateways
// (the TODO in brave-core's EnsResolverTask::FetchOffchainData()).
std::optional<CcipReadRequest> BuildCcipReadRequest(
    const OffchainLookup& lookup,
    std::string_view expected_sender,
    size_t url_index);

// ENSIP-19 reverse name + node:
//   EVM 60      -> <40-hex>.addr.reverse
//   EVM default -> <40-hex>.default.reverse     (kDefaultEvm, 0x80000000)
//   EVM L2      -> <40-hex>.<coinTypeHex>.reverse (e.g. 80002105 for Base)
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
  kInvisibleCharacter = 10,  // soft hyphen, CGJ, variation selectors, tags...
  kAlternateDot = 11,        // U+3002 / U+FF0E / U+FF61 map to '.' in UTS-46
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

// Classic lookalike address-poisoning: the candidate shares a 4+ character
// prefix and a 4+ character suffix with `known_address` while the middle
// differs. The chain's fixed prefix is stripped before comparing, so it
// never counts as matching entropy:
//   - EVM / Sui hex: `0x` stripped, compared case-insensitively (EIP-55)
//   - Bitcoin bech32/bech32m: `bc1q` / `bc1p` / `tb1q` / `tb1p` stripped,
//     compared case-insensitively (BIP-173 forbids mixed case)
//   - Base58 (Solana): compared case-sensitively
// Addresses of different kinds or lengths never match.
PoisoningRisk DetectAddressPoisoning(std::string_view candidate,
                                     std::string_view known_address);

// Returns kHigh if `candidate` poisons any address in `known_addresses`
// (address book, recent recipients).
PoisoningRisk DetectAddressPoisoningInList(
    std::string_view candidate,
    std::span<const std::string_view> known_addresses);

// Shortens an address for display without letting the chain prefix eat the
// visible entropy (brave/brave-browser#47416): the prefix is kept, then
// `visible` body characters, `***`, and the last `visible` characters.
//   bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq -> bc1qar0s***5mdq
//   0x1111222233334444555566667777888899990000 -> 0x1111***0000
// Returns the input unchanged when it is too short to shorten.
std::string ShortenAddressForDisplay(std::string_view address,
                                     size_t visible = 4);

}  // namespace ens
}  // namespace brave_wallet

#endif  // BRAVE_COMPONENTS_BRAVE_WALLET_BROWSER_ENS_MULTICHAIN_H_
