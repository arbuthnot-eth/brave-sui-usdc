// Copyright 2026 The Brave Authors. All rights reserved.

#include "brave_wallet/ens_multichain.h"

#include <algorithm>
#include <cctype>
#include <limits>
#include <utility>

namespace brave_wallet {
namespace ens {
namespace {

constexpr char kBase58Alphabet[] =
    "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
constexpr char kBech32Charset[] = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";

std::string ToLowerTrim(std::string_view in) {
  size_t start = 0;
  size_t end = in.size();
  while (start < end &&
         std::isspace(static_cast<unsigned char>(in[start]))) {
    ++start;
  }
  while (end > start &&
         std::isspace(static_cast<unsigned char>(in[end - 1]))) {
    --end;
  }
  std::string out(in.substr(start, end - start));
  for (char& c : out) {
    c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
  }
  return out;
}

std::string StripDots(std::string name) {
  while (!name.empty() && name.front() == '.') {
    name.erase(name.begin());
  }
  while (!name.empty() && name.back() == '.') {
    name.pop_back();
  }
  return name;
}

bool IsHexChar(char c) {
  return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') ||
         (c >= 'A' && c <= 'F');
}

int HexValue(char c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'a' && c <= 'f') return c - 'a' + 10;
  if (c >= 'A' && c <= 'F') return c - 'A' + 10;
  return -1;
}

std::optional<std::vector<uint8_t>> ParseHexBytes(std::string_view hex,
                                                  bool allow_0x) {
  std::string t = ToLowerTrim(hex);
  if (allow_0x && t.size() >= 2 && t[0] == '0' && t[1] == 'x') {
    t.erase(0, 2);
  }
  if (t.size() % 2 != 0) return std::nullopt;
  for (char c : t) {
    if (!IsHexChar(c)) return std::nullopt;
  }
  std::vector<uint8_t> out(t.size() / 2);
  for (size_t i = 0; i < out.size(); ++i) {
    out[i] = static_cast<uint8_t>((HexValue(t[i * 2]) << 4) |
                                  HexValue(t[i * 2 + 1]));
  }
  return out;
}

std::string ToHex(std::span<const uint8_t> data, bool prefix = true) {
  static constexpr char kDigits[] = "0123456789abcdef";
  std::string out;
  out.reserve((prefix ? 2 : 0) + data.size() * 2);
  if (prefix) out += "0x";
  for (uint8_t b : data) {
    out.push_back(kDigits[b >> 4]);
    out.push_back(kDigits[b & 0x0f]);
  }
  return out;
}

bool ValidLabel(std::string_view label, size_t max_len) {
  if (label.empty() || label.size() > max_len) return false;
  if (label.front() == '-' || label.back() == '-') return false;
  for (char c : label) {
    const bool ok = (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-';
    if (!ok) return false;
  }
  return true;
}

std::optional<std::string> NormalizeName(std::string_view name, size_t max_label) {
  if (name.empty() || ToLowerTrim(name).empty()) {
    return std::string();
  }
  std::string normalized = StripDots(ToLowerTrim(name));
  if (normalized.empty()) return std::nullopt;
  size_t start = 0;
  while (start <= normalized.size()) {
    const size_t dot = normalized.find('.', start);
    const size_t end = (dot == std::string::npos) ? normalized.size() : dot;
    if (!ValidLabel(std::string_view(normalized).substr(start, end - start),
                    max_label)) {
      return std::nullopt;
    }
    if (dot == std::string::npos) break;
    start = dot + 1;
  }
  return normalized;
}

Hash256 HashName(std::string_view normalized) {
  Hash256 node{};
  if (normalized.empty()) return node;
  // Walk labels from right to left without allocating a split vector of
  // owned strings.
  size_t end = normalized.size();
  while (true) {
    const size_t dot = normalized.rfind('.', end == 0 ? 0 : end - 1);
    const size_t start = (dot == std::string::npos || end == 0) ? 0 : dot + 1;
    const std::string_view label = normalized.substr(start, end - start);
    const Hash256 label_hash =
        KeccakHash(std::span<const uint8_t>(
            reinterpret_cast<const uint8_t*>(label.data()), label.size()));
    uint8_t buf[64];
    std::copy(node.begin(), node.end(), buf);
    std::copy(label_hash.begin(), label_hash.end(), buf + 32);
    node = KeccakHash(std::span<const uint8_t>(buf, 64));
    if (start == 0) break;
    end = dot;
  }
  return node;
}

std::vector<uint8_t> EncodeUint256(uint64_t value) {
  std::vector<uint8_t> out(32, 0);
  for (int i = 0; i < 8; ++i) {
    out[31 - i] = static_cast<uint8_t>(value >> (8 * i));
  }
  return out;
}

std::vector<uint8_t> PadRight32(std::span<const uint8_t> data) {
  const size_t padded = data.empty() ? 0 : ((data.size() + 31) / 32) * 32;
  std::vector<uint8_t> out(padded, 0);
  if (!data.empty()) {
    std::copy(data.begin(), data.end(), out.begin());
  }
  return out;
}

std::vector<uint8_t> EncodeDynamicBytes(std::span<const uint8_t> data) {
  std::vector<uint8_t> out = EncodeUint256(data.size());
  const auto padded = PadRight32(data);
  out.insert(out.end(), padded.begin(), padded.end());
  return out;
}

bool AllZero(std::span<const uint8_t> data) {
  return std::all_of(data.begin(), data.end(), [](uint8_t b) { return b == 0; });
}

bool IsLeadingZeros(std::span<const uint8_t> data, size_t count) {
  if (data.size() < count) return false;
  return AllZero(data.subspan(0, count));
}

// ---- Base58 ----

std::string Base58Encode(std::span<const uint8_t> data) {
  size_t zeroes = 0;
  while (zeroes < data.size() && data[zeroes] == 0) {
    ++zeroes;
  }
  std::vector<uint8_t> b58((data.size() * 138 / 100) + 1, 0);
  size_t length = 0;
  for (size_t n = zeroes; n < data.size(); ++n) {
    int carry = data[n];
    size_t i = 0;
    for (auto it = b58.rbegin(); (carry != 0 || i < length) && it != b58.rend();
         ++it, ++i) {
      carry += 256 * (*it);
      *it = static_cast<uint8_t>(carry % 58);
      carry /= 58;
    }
    length = i;
  }
  auto it = b58.begin() + static_cast<std::ptrdiff_t>(b58.size() - length);
  while (it != b58.end() && *it == 0) {
    ++it;
  }
  std::string out;
  out.assign(zeroes, '1');
  while (it != b58.end()) {
    out.push_back(kBase58Alphabet[*it]);
    ++it;
  }
  if (out.empty()) out.push_back('1');
  return out;
}

std::optional<std::vector<uint8_t>> Base58Decode(std::string_view value) {
  if (value.empty()) return std::nullopt;
  size_t leading = 0;
  while (leading < value.size() && value[leading] == '1') ++leading;
  std::vector<uint8_t> digits((value.size() * 733 / 1000) + 1, 0);
  size_t digits_len = 1;
  for (char c : value) {
    const char* pos = std::find(std::begin(kBase58Alphabet),
                                std::end(kBase58Alphabet) - 1, c);
    if (pos == std::end(kBase58Alphabet) - 1) return std::nullopt;
    uint32_t carry = static_cast<uint32_t>(pos - kBase58Alphabet);
    for (size_t i = 0; i < digits_len; ++i) {
      carry += static_cast<uint32_t>(digits[i]) * 58;
      digits[i] = static_cast<uint8_t>(carry & 0xff);
      carry >>= 8;
    }
    while (carry > 0) {
      digits[digits_len++] = static_cast<uint8_t>(carry & 0xff);
      carry >>= 8;
    }
  }
  // digits are little-endian; skip high-order zeros then prepend leading zeros.
  size_t end = digits_len;
  while (end > 0 && digits[end - 1] == 0) --end;
  std::vector<uint8_t> out(leading + end, 0);
  for (size_t i = 0; i < end; ++i) {
    out[leading + end - 1 - i] = digits[i];
  }
  return out;
}

// ---- Bech32 (BIP-173) ----

uint32_t Bech32Polymod(std::span<const uint8_t> values) {
  static constexpr uint32_t kGen[5] = {0x3b6a57b2, 0x26508e6d, 0x1ea119fa,
                                       0x3d4233dd, 0x2a1462b3};
  uint32_t chk = 1;
  for (uint8_t v : values) {
    const uint8_t top = static_cast<uint8_t>(chk >> 25);
    chk = ((chk & 0x1ffffffu) << 5) ^ v;
    for (int i = 0; i < 5; ++i) {
      if ((top >> i) & 1) chk ^= kGen[i];
    }
  }
  return chk;
}

std::vector<uint8_t> HrpExpand(std::string_view hrp) {
  std::vector<uint8_t> out;
  out.reserve(hrp.size() * 2 + 1);
  for (char c : hrp) out.push_back(static_cast<uint8_t>(c) >> 5);
  out.push_back(0);
  for (char c : hrp) out.push_back(static_cast<uint8_t>(c) & 31);
  return out;
}

std::optional<std::vector<uint8_t>> ConvertBits(std::span<const uint8_t> in,
                                                int from, int to, bool pad) {
  int acc = 0;
  int bits = 0;
  const int maxv = (1 << to) - 1;
  const int max_acc = (1 << (from + to - 1)) - 1;
  std::vector<uint8_t> out;
  out.reserve((in.size() * static_cast<size_t>(from) + static_cast<size_t>(to) -
               1) /
              static_cast<size_t>(to));
  for (uint8_t value : in) {
    if (value >> from) return std::nullopt;
    acc = ((acc << from) | value) & max_acc;
    bits += from;
    while (bits >= to) {
      bits -= to;
      out.push_back(static_cast<uint8_t>((acc >> bits) & maxv));
    }
  }
  if (pad) {
    if (bits) out.push_back(static_cast<uint8_t>((acc << (to - bits)) & maxv));
  } else if (bits >= from || ((acc << (to - bits)) & maxv)) {
    return std::nullopt;
  }
  return out;
}

std::optional<std::string> EncodeBech32(std::string_view hrp, int version,
                                        std::span<const uint8_t> program) {
  if (version < 0 || version > 16) return std::nullopt;
  auto data5 = ConvertBits(program, 8, 5, true);
  if (!data5) return std::nullopt;
  std::vector<uint8_t> values;
  values.push_back(static_cast<uint8_t>(version));
  values.insert(values.end(), data5->begin(), data5->end());
  auto checksum_input = HrpExpand(hrp);
  checksum_input.insert(checksum_input.end(), values.begin(), values.end());
  checksum_input.insert(checksum_input.end(), 6, 0);
  const uint32_t mod = Bech32Polymod(checksum_input) ^ 1u;  // bech32, not m
  std::string out;
  out.append(hrp);
  out.push_back('1');
  for (uint8_t v : values) out.push_back(kBech32Charset[v]);
  for (int i = 0; i < 6; ++i) {
    out.push_back(kBech32Charset[(mod >> (5 * (5 - i))) & 31]);
  }
  return out;
}

std::optional<std::pair<int, std::vector<uint8_t>>> DecodeBech32(
    std::string_view expected_hrp, std::string_view address) {
  const std::string addr = ToLowerTrim(address);
  if (addr.size() < 8 || addr.size() > 90) return std::nullopt;
  const size_t pos = addr.rfind('1');
  if (pos == std::string::npos || pos == 0 || pos + 7 > addr.size()) {
    return std::nullopt;
  }
  const std::string hrp = addr.substr(0, pos);
  if (hrp != expected_hrp) return std::nullopt;
  std::vector<uint8_t> values;
  values.reserve(addr.size() - pos - 1);
  for (size_t i = pos + 1; i < addr.size(); ++i) {
    const char* found =
        std::find(kBech32Charset, kBech32Charset + 32, addr[i]);
    if (found == kBech32Charset + 32) return std::nullopt;
    values.push_back(static_cast<uint8_t>(found - kBech32Charset));
  }
  if (values.size() < 7) return std::nullopt;
  auto checksum_input = HrpExpand(hrp);
  checksum_input.insert(checksum_input.end(), values.begin(), values.end());
  if (Bech32Polymod(checksum_input) != 1u) return std::nullopt;  // bech32
  const int version = values[0];
  auto program = ConvertBits(std::span<const uint8_t>(values.data() + 1,
                                                      values.size() - 1 - 6),
                             5, 8, false);
  if (!program) return std::nullopt;
  if (version == 0 && program->size() != 20 && program->size() != 32) {
    return std::nullopt;
  }
  return std::make_pair(version, std::move(*program));
}

std::optional<std::vector<uint8_t>> EncodeSui(std::string_view address) {
  std::string t = ToLowerTrim(address);
  if (t.size() >= 2 && t[0] == '0' && t[1] == 'x') t.erase(0, 2);
  if (t.empty() || t.size() > 64) return std::nullopt;
  for (char c : t) {
    if (!IsHexChar(c)) return std::nullopt;
  }
  t.insert(t.begin(), 64 - t.size(), '0');
  return ParseHexBytes(t, false);
}

std::optional<std::vector<uint8_t>> EncodeEvm(std::string_view address) {
  auto bytes = ParseHexBytes(address, true);
  if (!bytes || bytes->size() != 20) return std::nullopt;
  return bytes;
}

std::optional<std::vector<uint8_t>> EncodeSol(std::string_view address) {
  // Solana addresses are case-sensitive Base58; only trim whitespace.
  size_t start = 0;
  size_t end = address.size();
  while (start < end &&
         std::isspace(static_cast<unsigned char>(address[start])))
    ++start;
  while (end > start &&
         std::isspace(static_cast<unsigned char>(address[end - 1])))
    --end;
  const std::string_view trimmed = address.substr(start, end - start);
  // Also accept 0x-prefixed 32-byte hex (used in ENSIP-19 tests).
  if (trimmed.size() >= 2 && (trimmed[0] == '0') &&
      (trimmed[1] == 'x' || trimmed[1] == 'X')) {
    auto hex = ParseHexBytes(trimmed, true);
    if (hex && hex->size() == 32) return hex;
    return std::nullopt;
  }
  auto decoded = Base58Decode(trimmed);
  if (!decoded || decoded->size() != 32) return std::nullopt;
  return decoded;
}

std::optional<std::vector<uint8_t>> EncodeBtc(std::string_view address) {
  size_t start = 0;
  size_t end = address.size();
  while (start < end &&
         std::isspace(static_cast<unsigned char>(address[start])))
    ++start;
  while (end > start &&
         std::isspace(static_cast<unsigned char>(address[end - 1])))
    --end;
  const std::string trimmed(address.substr(start, end - start));
  std::string lower = trimmed;
  for (char& c : lower) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
  if (lower.size() >= 3 && lower.substr(0, 3) == "bc1") {
    auto decoded = DecodeBech32("bc", trimmed);
    if (!decoded) return std::nullopt;
    const int version = decoded->first;
    const auto& program = decoded->second;
    std::vector<uint8_t> out;
    if (version == 0 && program.size() == 20) {
      out = {0x00, 0x14};
      out.insert(out.end(), program.begin(), program.end());
      return out;
    }
    if (version == 0 && program.size() == 32) {
      out = {0x00, 0x20};
      out.insert(out.end(), program.begin(), program.end());
      return out;
    }
    if (version == 1 && program.size() == 32) {
      out = {0x51, 0x20};
      out.insert(out.end(), program.begin(), program.end());
      return out;
    }
    return std::nullopt;
  }
  return std::nullopt;
}

bool ReadU256(std::span<const uint8_t> data, size_t offset, uint64_t* value) {
  if (value == nullptr) return false;
  if (offset > data.size() || data.size() - offset < 32) return false;
  // High 24 bytes must fit into uint64 when we only need lengths/offsets.
  for (size_t i = 0; i < 24; ++i) {
    if (data[offset + i] != 0) return false;
  }
  uint64_t v = 0;
  for (size_t i = 24; i < 32; ++i) {
    v = (v << 8) | data[offset + i];
  }
  *value = v;
  return true;
}

bool ReadAddrWord(std::span<const uint8_t> data, size_t offset, std::string* out) {
  if (out == nullptr) return false;
  if (offset > data.size() || data.size() - offset < 32) return false;
  for (size_t i = 0; i < 12; ++i) {
    if (data[offset + i] != 0) return false;
  }
  *out = ToHex(data.subspan(offset + 12, 20), true);
  return true;
}

bool ReadBytes4Word(std::span<const uint8_t> data, size_t offset, std::string* out) {
  if (out == nullptr) return false;
  if (offset > data.size() || data.size() - offset < 32) return false;
  *out = ToHex(data.subspan(offset, 4), true);
  return true;
}

bool ReadDynBytes(std::span<const uint8_t> data, size_t offset_word,
                  std::vector<uint8_t>* out) {
  if (out == nullptr) return false;
  uint64_t rel = 0;
  if (!ReadU256(data, offset_word, &rel)) return false;
  if (rel > data.size() || data.size() - rel < 32) return false;
  uint64_t length = 0;
  if (!ReadU256(data, static_cast<size_t>(rel), &length)) return false;
  const size_t start = static_cast<size_t>(rel) + 32;
  if (length > data.size() || start > data.size() - length) return false;
  out->assign(data.begin() + static_cast<std::ptrdiff_t>(start),
              data.begin() + static_cast<std::ptrdiff_t>(start + length));
  return true;
}

constexpr uint8_t kAddrCoinSelector[4] = {0xf1, 0xcb, 0x7e, 0x06};
constexpr uint8_t kSetAddrSelector[4] = {0x8b, 0x95, 0xdd, 0x71};
constexpr uint8_t kMulticallSelector[4] = {0xac, 0x96, 0x50, 0xd8};
constexpr uint8_t kOffchainLookupSelector[4] = {0x55, 0x6f, 0x18, 0x30};
constexpr uint8_t kTextSelector[4] = {0x59, 0xd1, 0xd4, 0x3c};
constexpr uint8_t kSetTextSelector[4] = {0x10, 0xf1, 0x3a, 0x8c};

bool StartsWithIgnoreCase(std::string_view value, std::string_view prefix) {
  if (value.size() < prefix.size()) return false;
  for (size_t i = 0; i < prefix.size(); ++i) {
    const char a =
        static_cast<char>(std::tolower(static_cast<unsigned char>(value[i])));
    if (a != prefix[i]) return false;
  }
  return true;
}

// ERC-3668 gateways must be public HTTPS. Rejects file://, http://,
// loopback, credentials, and bare/IP hosts (SSRF hardening).
bool IsSafeCcipReadUrl(std::string_view url) {
  if (!StartsWithIgnoreCase(url, "https://")) return false;
  const std::string_view rest = url.substr(8);
  if (rest.empty() || rest.find('@') != std::string_view::npos) return false;
  const size_t host_end = rest.find_first_of("/:?#");
  const std::string_view host =
      rest.substr(0, host_end == std::string_view::npos ? rest.size() : host_end);
  if (host.empty() || host.size() > 253) return false;
  std::string h(host);
  for (char& c : h) {
    c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
  }
  if (h == "localhost" || h == "127.0.0.1" || h == "0.0.0.0" || h == "[::1]" ||
      h == "::1" || h == "metadata.google.internal") {
    return false;
  }
  if (h.ends_with(".localhost") || h.ends_with(".local") ||
      h.ends_with(".internal") || h.ends_with(".lan") ||
      h.ends_with(".localdomain")) {
    return false;
  }
  // Reject dotted IPv4 and any IPv6 literal.
  if (h.find(':') != std::string::npos) return false;
  bool all_digits_or_dot = !h.empty();
  for (char c : h) {
    if (c == '.') {
      continue;
    }
    if (c < '0' || c > '9') {
      all_digits_or_dot = false;
      break;
    }
  }
  if (all_digits_or_dot) return false;
  if (h.find('.') == std::string::npos) return false;
  return true;
}

std::vector<uint8_t> EncodeDynamicString(std::string_view value) {
  return EncodeDynamicBytes(std::span<const uint8_t>(
      reinterpret_cast<const uint8_t*>(value.data()), value.size()));
}

std::string CoinTypeAsHex(CoinType coin_type) {
  // ENSIP-19: hex form of the coin type with no 0x and no leading zeros.
  uint32_t v = static_cast<uint32_t>(coin_type);
  if (v == 0) return "0";
  std::string hex;
  static constexpr char kDigits[] = "0123456789abcdef";
  while (v > 0) {
    hex.push_back(kDigits[v & 0xf]);
    v >>= 4;
  }
  std::reverse(hex.begin(), hex.end());
  return hex;
}

}  // namespace

std::optional<Hash256> Namehash(std::string_view name) {
  if (name.empty() || ToLowerTrim(name).empty()) {
    return Hash256{};
  }
  auto normalized = NormalizeName(name, 63);
  if (!normalized) return std::nullopt;
  if (normalized->empty()) return Hash256{};
  return HashName(*normalized);
}

std::optional<Hash256> NamehashAllowLongLabels(std::string_view name) {
  if (name.empty() || ToLowerTrim(name).empty()) {
    return Hash256{};
  }
  auto normalized = NormalizeName(name, 255);
  if (!normalized) return std::nullopt;
  if (normalized->empty()) return Hash256{};
  return HashName(*normalized);
}

std::optional<std::vector<uint8_t>> DnsEncode(std::string_view name) {
  if (name.empty() || ToLowerTrim(name).empty()) {
    return std::vector<uint8_t>{0};
  }
  auto normalized = NormalizeName(name, 63);
  if (!normalized) return std::nullopt;
  if (normalized->empty()) return std::vector<uint8_t>{0};
  std::vector<uint8_t> out;
  size_t start = 0;
  const std::string& n = *normalized;
  while (start <= n.size()) {
    const size_t dot = n.find('.', start);
    const size_t end = (dot == std::string::npos) ? n.size() : dot;
    const size_t lab_len = end - start;
    if (lab_len == 0 || lab_len > 63) return std::nullopt;
    if (out.size() + 1 + lab_len + 1 > 255) return std::nullopt;
    out.push_back(static_cast<uint8_t>(lab_len));
    out.insert(out.end(), n.begin() + static_cast<std::ptrdiff_t>(start),
               n.begin() + static_cast<std::ptrdiff_t>(end));
    if (dot == std::string::npos) break;
    start = dot + 1;
  }
  out.push_back(0);
  if (out.size() > 255) return std::nullopt;
  return out;
}

bool IsEvmCoinType(CoinType coin_type) {
  const uint32_t v = static_cast<uint32_t>(coin_type);
  return v == static_cast<uint32_t>(CoinType::kEthereum) ||
         (v & kEnsip11CoinTypeFlag) != 0u;
}

CoinType EvmChainIdToCoinType(uint32_t chain_id) {
  if (chain_id == 1u) return CoinType::kEthereum;
  return static_cast<CoinType>(kEnsip11CoinTypeFlag | chain_id);
}

std::optional<uint32_t> CoinTypeToEvmChainId(CoinType coin_type) {
  const uint32_t v = static_cast<uint32_t>(coin_type);
  if (v == static_cast<uint32_t>(CoinType::kEthereum)) return 1u;
  if ((v & kEnsip11CoinTypeFlag) != 0u) return v & ~kEnsip11CoinTypeFlag;
  return std::nullopt;
}

std::optional<std::vector<uint8_t>> EncodeCoinAddress(CoinType coin_type,
                                                    std::string_view address) {
  if (IsEvmCoinType(coin_type)) return EncodeEvm(address);
  switch (coin_type) {
    case CoinType::kSui:
      return EncodeSui(address);
    case CoinType::kSolana:
      return EncodeSol(address);
    case CoinType::kBitcoin:
      return EncodeBtc(address);
    case CoinType::kEthereum:
    case CoinType::kOptimism:
    case CoinType::kPolygon:
    case CoinType::kArbitrum:
    case CoinType::kBase:
      return EncodeEvm(address);
  }
  return std::nullopt;
}

std::optional<std::string> DecodeEvmCoinBytes(std::span<const uint8_t> data) {
  std::span<const uint8_t> bytes = data;
  if (data.size() == 32 && IsLeadingZeros(data, 12)) {
    bytes = data.subspan(12);
  }
  if (bytes.size() != 20) return std::nullopt;
  if (AllZero(bytes)) return std::nullopt;
  return ToHex(bytes, true);
}

std::optional<std::string> DecodeCoinAddress(CoinType coin_type,
                                             std::span<const uint8_t> data) {
  if (data.empty() || AllZero(data)) return std::nullopt;
  if (IsEvmCoinType(coin_type)) return DecodeEvmCoinBytes(data);
  switch (coin_type) {
    case CoinType::kSui: {
      std::span<const uint8_t> bytes = data;
      if (data.size() == 64 && IsLeadingZeros(data, 32)) {
        bytes = data.subspan(32);
      }
      if (bytes.size() != 32) return std::nullopt;
      if (AllZero(bytes)) return std::nullopt;
      return ToHex(bytes, true);
    }
    case CoinType::kEthereum:
    case CoinType::kOptimism:
    case CoinType::kPolygon:
    case CoinType::kArbitrum:
    case CoinType::kBase:
      return DecodeEvmCoinBytes(data);
    case CoinType::kSolana: {
      if (data.size() != 32) return std::nullopt;
      if (AllZero(data)) return std::nullopt;
      return Base58Encode(data);
    }
    case CoinType::kBitcoin: {
      if (data.size() == 22 && data[0] == 0x00 && data[1] == 0x14) {
        return EncodeBech32("bc", 0, data.subspan(2));
      }
      if (data.size() == 34 && data[0] == 0x00 && data[1] == 0x20) {
        return EncodeBech32("bc", 0, data.subspan(2));
      }
      if (data.size() == 34 && data[0] == 0x51 && data[1] == 0x20) {
        return EncodeBech32("bc", 1, data.subspan(2));
      }
      if (data.size() == 20) {
        return EncodeBech32("bc", 0, data);
      }
      return std::nullopt;
    }
  }
  return std::nullopt;
}

std::optional<std::vector<uint8_t>> EncodeAddrCalldata(const Hash256& node,
                                                       CoinType coin_type) {
  std::vector<uint8_t> out;
  out.insert(out.end(), kAddrCoinSelector, kAddrCoinSelector + 4);
  out.insert(out.end(), node.begin(), node.end());
  const auto coin = EncodeUint256(static_cast<uint64_t>(coin_type));
  out.insert(out.end(), coin.begin(), coin.end());
  return out;
}

std::optional<std::vector<uint8_t>> EncodeSetAddrCalldata(
    const Hash256& node,
    CoinType coin_type,
    std::span<const uint8_t> address_bytes) {
  std::vector<uint8_t> out;
  out.insert(out.end(), kSetAddrSelector, kSetAddrSelector + 4);
  out.insert(out.end(), node.begin(), node.end());
  const auto coin = EncodeUint256(static_cast<uint64_t>(coin_type));
  out.insert(out.end(), coin.begin(), coin.end());
  const auto offset = EncodeUint256(96);
  out.insert(out.end(), offset.begin(), offset.end());
  const auto body = EncodeDynamicBytes(address_bytes);
  out.insert(out.end(), body.begin(), body.end());
  return out;
}

std::optional<std::vector<uint8_t>> EncodeMulticallCalldata(
    std::span<const std::vector<uint8_t>> calls) {
  if (calls.size() > 32) return std::nullopt;
  std::vector<std::vector<uint8_t>> items;
  items.reserve(calls.size());
  for (const auto& call : calls) {
    items.push_back(EncodeDynamicBytes(call));
  }
  const size_t head_size = 32 + calls.size() * 32;
  std::vector<std::vector<uint8_t>> offsets;
  size_t cursor = head_size;
  for (const auto& item : items) {
    offsets.push_back(EncodeUint256(cursor));
    cursor += item.size();
  }
  std::vector<uint8_t> out;
  out.insert(out.end(), kMulticallSelector, kMulticallSelector + 4);
  const auto arr_off = EncodeUint256(32);
  out.insert(out.end(), arr_off.begin(), arr_off.end());
  const auto count = EncodeUint256(calls.size());
  out.insert(out.end(), count.begin(), count.end());
  for (const auto& off : offsets) {
    out.insert(out.end(), off.begin(), off.end());
  }
  for (const auto& item : items) {
    out.insert(out.end(), item.begin(), item.end());
  }
  return out;
}

std::optional<std::vector<uint8_t>> EncodeTextCalldata(const Hash256& node,
                                                       std::string_view key) {
  if (key.size() > 256) return std::nullopt;
  std::vector<uint8_t> out;
  out.insert(out.end(), kTextSelector, kTextSelector + 4);
  out.insert(out.end(), node.begin(), node.end());
  const auto offset = EncodeUint256(64);
  out.insert(out.end(), offset.begin(), offset.end());
  const auto body = EncodeDynamicString(key);
  out.insert(out.end(), body.begin(), body.end());
  return out;
}

std::optional<std::vector<uint8_t>> EncodeSetTextCalldata(
    const Hash256& node,
    std::string_view key,
    std::string_view value) {
  if (key.size() > 256 || value.size() > 4096) return std::nullopt;
  const auto key_body = EncodeDynamicString(key);
  const auto value_body = EncodeDynamicString(value);
  std::vector<uint8_t> out;
  out.insert(out.end(), kSetTextSelector, kSetTextSelector + 4);
  out.insert(out.end(), node.begin(), node.end());
  const auto key_off = EncodeUint256(96);
  out.insert(out.end(), key_off.begin(), key_off.end());
  const auto value_off = EncodeUint256(96 + key_body.size());
  out.insert(out.end(), value_off.begin(), value_off.end());
  out.insert(out.end(), key_body.begin(), key_body.end());
  out.insert(out.end(), value_body.begin(), value_body.end());
  return out;
}

std::optional<std::string> DecodeAbiString(std::span<const uint8_t> data) {
  if (data.size() < 32) return std::nullopt;
  uint64_t first = 0;
  if (!ReadU256(data, 0, &first)) return std::nullopt;
  size_t length_word = 0;
  if (first == 32) {
    if (data.size() < 64) return std::nullopt;
    length_word = 32;
  } else if (first <= 4096) {
    // Already-dereferenced dynamic string: [length][bytes...].
    length_word = 0;
  } else {
    return std::nullopt;
  }
  uint64_t length = 0;
  if (!ReadU256(data, length_word, &length)) return std::nullopt;
  if (length > 4096) return std::nullopt;
  const size_t start = length_word + 32;
  if (start < length_word) return std::nullopt;  // overflow
  if (length > data.size() || start > data.size() - static_cast<size_t>(length)) {
    return std::nullopt;
  }
  return std::string(reinterpret_cast<const char*>(data.data() + start),
                     static_cast<size_t>(length));
}

std::optional<OffchainLookup> ParseOffchainLookup(
    std::span<const uint8_t> revert_data) {
  if (revert_data.size() < 4) return std::nullopt;
  if (!std::equal(kOffchainLookupSelector, kOffchainLookupSelector + 4,
                  revert_data.begin())) {
    return std::nullopt;
  }
  const std::span<const uint8_t> body = revert_data.subspan(4);
  if (body.size() < 160) return std::nullopt;

  OffchainLookup lookup;
  if (!ReadAddrWord(body, 0, &lookup.sender)) return std::nullopt;

  uint64_t urls_rel = 0;
  if (!ReadU256(body, 32, &urls_rel)) return std::nullopt;
  if (urls_rel > body.size() || body.size() - static_cast<size_t>(urls_rel) < 32) {
    return std::nullopt;
  }
  uint64_t url_count = 0;
  if (!ReadU256(body, static_cast<size_t>(urls_rel), &url_count)) {
    return std::nullopt;
  }
  if (url_count > 16) return std::nullopt;
  const size_t urls_start = static_cast<size_t>(urls_rel);
  for (uint64_t i = 0; i < url_count; ++i) {
    const size_t item_offset = urls_start + 32 + static_cast<size_t>(i) * 32;
    uint64_t item_rel = 0;
    if (!ReadU256(body, item_offset, &item_rel)) return std::nullopt;
    if (item_rel > body.size()) return std::nullopt;
    const size_t item_start = urls_start + static_cast<size_t>(item_rel);
    if (item_start > body.size() || body.size() - item_start < 32) {
      return std::nullopt;
    }
    uint64_t length = 0;
    if (!ReadU256(body, item_start, &length)) return std::nullopt;
    const size_t str_start = item_start + 32;
    if (length > body.size() || str_start > body.size() - length) {
      return std::nullopt;
    }
    std::string url(reinterpret_cast<const char*>(body.data() + str_start),
                    static_cast<size_t>(length));
    if (!IsSafeCcipReadUrl(url)) return std::nullopt;
    lookup.urls.push_back(std::move(url));
  }

  if (!ReadDynBytes(body, 64, &lookup.call_data)) return std::nullopt;
  if (!ReadBytes4Word(body, 96, &lookup.callback_function)) return std::nullopt;
  if (!ReadDynBytes(body, 128, &lookup.extra_data)) return std::nullopt;
  return lookup;
}

std::optional<ReverseNode> BuildReverseNode(CoinType coin_type,
                                            std::string_view address) {
  auto bytes = EncodeCoinAddress(coin_type, address);
  if (!bytes) return std::nullopt;
  const std::string addr_hex = ToHex(*bytes, false);
  std::string name;
  if (coin_type == CoinType::kEthereum) {
    name = addr_hex + ".addr.reverse";
  } else {
    name = addr_hex + "." + CoinTypeAsHex(coin_type) + ".reverse";
  }
  auto node = NamehashAllowLongLabels(name);
  if (!node) return std::nullopt;
  return ReverseNode{std::move(name), *node};
}

bool VerifyForwardReverseMatch(CoinType coin_type,
                               std::string_view reverse_address,
                               std::string_view forward_address) {
  auto expected = EncodeCoinAddress(coin_type, reverse_address);
  auto actual = EncodeCoinAddress(coin_type, forward_address);
  if (!expected || !actual || expected->size() != actual->size()) return false;
  uint8_t diff = 0;
  for (size_t i = 0; i < expected->size(); ++i) {
    diff |= (*expected)[i] ^ (*actual)[i];
  }
  return diff == 0;
}

namespace {

// ---- UTF-8 + anti-spoofing ------------------------------------------------

std::optional<char32_t> DecodeOneUtf8(std::string_view& s) {
  if (s.empty()) return std::nullopt;
  const auto b0 = static_cast<unsigned char>(s[0]);
  size_t need = 0;
  char32_t cp = 0;
  char32_t min_cp = 0;
  if (b0 < 0x80) {
    need = 1;
    cp = b0;
    min_cp = 0;
  } else if ((b0 & 0xE0) == 0xC0) {
    need = 2;
    cp = b0 & 0x1F;
    min_cp = 0x80;
  } else if ((b0 & 0xF0) == 0xE0) {
    need = 3;
    cp = b0 & 0x0F;
    min_cp = 0x800;
  } else if ((b0 & 0xF8) == 0xF0) {
    need = 4;
    cp = b0 & 0x07;
    min_cp = 0x10000;
  } else {
    return std::nullopt;
  }
  if (s.size() < need) return std::nullopt;
  for (size_t i = 1; i < need; ++i) {
    const auto b = static_cast<unsigned char>(s[i]);
    if ((b & 0xC0) != 0x80) return std::nullopt;
    cp = (cp << 6) | (b & 0x3F);
  }
  if (cp < min_cp) return std::nullopt;  // overlong
  if (cp > 0x10FFFF) return std::nullopt;
  if (cp >= 0xD800 && cp <= 0xDFFF) return std::nullopt;  // UTF-16 surrogates
  s.remove_prefix(need);
  return cp;
}

bool IsAsciiSpace(char32_t cp) {
  return cp == ' ' || cp == '\t' || cp == '\n' || cp == '\r' || cp == '\f' ||
         cp == '\v';
}

bool IsAsciiControl(char32_t cp) {
  return cp <= 0x1F || cp == 0x7F;
}

bool IsBidiOverride(char32_t cp) {
  return (cp >= 0x202A && cp <= 0x202E) || (cp >= 0x2066 && cp <= 0x2069) ||
         cp == 0x200E || cp == 0x200F;
}

bool IsZeroWidth(char32_t cp) {
  return (cp >= 0x200B && cp <= 0x200D) || cp == 0xFEFF;
}

// Very small script classifier for mixed-script detection.
enum class LetterScript { kNone, kLatin, kCyrillic, kGreek, kOther };

LetterScript ScriptOf(char32_t cp) {
  if ((cp >= 'A' && cp <= 'Z') || (cp >= 'a' && cp <= 'z')) {
    return LetterScript::kLatin;
  }
  if (cp >= 0x0400 && cp <= 0x04FF) return LetterScript::kCyrillic;
  if (cp >= 0x0370 && cp <= 0x03FF) return LetterScript::kGreek;
  // Other alphabetic ranges we treat as a single "other" script bucket.
  if (cp > 0x7F && ((cp >= 0x00C0 && cp <= 0x024F) || cp >= 0x0500)) {
    return LetterScript::kOther;
  }
  return LetterScript::kNone;
}

bool IsPunycodeLabel(std::string_view label) {
  if (label.size() < 4) return false;
  auto lower = [](char c) {
    return (c >= 'A' && c <= 'Z') ? static_cast<char>(c - 'A' + 'a') : c;
  };
  return lower(label[0]) == 'x' && lower(label[1]) == 'n' && label[2] == '-' &&
         label[3] == '-';
}

}  // namespace

NameDisplayResult ValidateNameForDisplay(std::string_view name) {
  NameDisplayResult out;
  if (name.empty()) {
    out.status = NameDisplayStatus::kRejected;
    out.reason = NameRejectReason::kEmpty;
    return out;
  }
  if (IsAsciiSpace(static_cast<unsigned char>(name.front())) ||
      IsAsciiSpace(static_cast<unsigned char>(name.back()))) {
    out.status = NameDisplayStatus::kRejected;
    out.reason = NameRejectReason::kWhitespace;
    return out;
  }

  std::string_view cursor = name;
  std::u32string cps;
  cps.reserve(name.size());
  while (!cursor.empty()) {
    auto cp = DecodeOneUtf8(cursor);
    if (!cp) {
      out.status = NameDisplayStatus::kRejected;
      out.reason = NameRejectReason::kInvalidUtf8;
      return out;
    }
    if (IsBidiOverride(*cp)) {
      out.status = NameDisplayStatus::kRejected;
      out.reason = NameRejectReason::kBidiOverride;
      return out;
    }
    if (IsZeroWidth(*cp)) {
      out.status = NameDisplayStatus::kRejected;
      out.reason = NameRejectReason::kZeroWidth;
      return out;
    }
    if (IsAsciiControl(*cp)) {
      out.status = NameDisplayStatus::kRejected;
      out.reason = NameRejectReason::kControlCharacter;
      return out;
    }
    if (IsAsciiSpace(*cp)) {
      out.status = NameDisplayStatus::kRejected;
      out.reason = NameRejectReason::kWhitespace;
      return out;
    }
    cps.push_back(*cp);
  }

  bool punycode = false;
  LetterScript script = LetterScript::kNone;
  bool in_label = false;
  bool label_non_ascii = false;
  std::string current_label;
  auto finish_label = [&]() -> std::optional<NameRejectReason> {
    if (!in_label || (current_label.empty() && !label_non_ascii)) {
      return NameRejectReason::kEmptyLabel;
    }
    if (label_non_ascii) return NameRejectReason::kNonAscii;
    if (IsPunycodeLabel(current_label)) punycode = true;
    return std::nullopt;
  };

  for (char32_t cp : cps) {
    if (cp == '.' || cp == '/') {
      if (auto err = finish_label()) {
        out.status = NameDisplayStatus::kRejected;
        out.reason = *err;
        return out;
      }
      current_label.clear();
      in_label = false;
      label_non_ascii = false;
      script = LetterScript::kNone;
      continue;
    }
    in_label = true;
    const auto sc = ScriptOf(cp);
    if (sc != LetterScript::kNone) {
      if (script != LetterScript::kNone && script != sc) {
        out.status = NameDisplayStatus::kRejected;
        out.reason = NameRejectReason::kMixedScript;
        return out;
      }
      script = sc;
    }
    if (cp > 0x7F) {
      label_non_ascii = true;
    } else {
      current_label.push_back(static_cast<char>(cp));
    }
  }
  if (auto err = finish_label()) {
    out.status = NameDisplayStatus::kRejected;
    out.reason = *err;
    return out;
  }
  out.status =
      punycode ? NameDisplayStatus::kPunycodeWarning : NameDisplayStatus::kValid;
  out.reason = NameRejectReason::kNone;
  return out;
}

std::optional<std::string> HexBody(std::string_view address) {
  size_t start = 0;
  size_t end = address.size();
  while (start < end &&
         std::isspace(static_cast<unsigned char>(address[start])))
    ++start;
  while (end > start &&
         std::isspace(static_cast<unsigned char>(address[end - 1])))
    --end;
  std::string body(address.substr(start, end - start));
  if (body.size() >= 2 && body[0] == '0' &&
      (body[1] == 'x' || body[1] == 'X')) {
    body.erase(0, 2);
  }
  if (body.size() < 8 || body.size() % 2 != 0) return std::nullopt;
  for (char& c : body) {
    if (c >= 'A' && c <= 'F') c = static_cast<char>(c - 'A' + 'a');
    if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) {
      return std::nullopt;
    }
  }
  return body;
}

PoisoningRisk DetectAddressPoisoning(std::string_view candidate,
                                     std::string_view known_address) {
  auto a = HexBody(candidate);
  auto b = HexBody(known_address);
  if (!a || !b) return PoisoningRisk::kNone;
  if (a->size() != b->size()) return PoisoningRisk::kNone;
  if (*a == *b) return PoisoningRisk::kNone;
  constexpr size_t kAffix = 4;
  if (a->size() < 2 * kAffix) return PoisoningRisk::kNone;
  if (a->compare(0, kAffix, *b, 0, kAffix) == 0 &&
      a->compare(a->size() - kAffix, kAffix, *b, b->size() - kAffix, kAffix) ==
          0) {
    return PoisoningRisk::kHigh;
  }
  return PoisoningRisk::kNone;
}

}  // namespace ens
}  // namespace brave_wallet
