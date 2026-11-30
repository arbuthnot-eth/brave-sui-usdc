// Copyright (c) 2026 The Brave Authors. All rights reserved.
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this file,
// You can obtain one at https://mozilla.org/MPL/2.0/.
// Self-contained Keccak-256 (Ethereum/Keccak padding 0x01, not SHA3 0x06).

#include "brave_wallet/ens_multichain.h"

#include <cstring>

namespace brave_wallet {
namespace {

constexpr uint64_t kRoundConstants[24] = {
    0x0000000000000001ULL, 0x0000000000008082ULL, 0x800000000000808aULL,
    0x8000000080008000ULL, 0x000000000000808bULL, 0x0000000080000001ULL,
    0x8000000080008081ULL, 0x8000000000008009ULL, 0x000000000000008aULL,
    0x0000000000000088ULL, 0x0000000080008009ULL, 0x000000008000000aULL,
    0x000000008000808bULL, 0x800000000000008bULL, 0x8000000000008089ULL,
    0x8000000000008003ULL, 0x8000000000008002ULL, 0x8000000000000080ULL,
    0x000000000000800aULL, 0x800000008000000aULL, 0x8000000080008081ULL,
    0x8000000000008080ULL, 0x0000000080000001ULL, 0x8000000080008008ULL,
};

constexpr int kRotations[24] = {1,  3,  6,  10, 15, 21, 28, 36,
                                45, 55, 2,  14, 27, 41, 56, 8,
                                25, 43, 62, 18, 39, 61, 20, 44};

constexpr int kPi[24] = {10, 7,  11, 17, 18, 3, 5,  16, 8,  21, 24, 4,
                         15, 23, 19, 13, 12, 2, 20, 14, 22, 9,  6,  1};

uint64_t Rotl64(uint64_t x, int n) {
  return (x << n) | (x >> (64 - n));
}

void KeccakF1600(uint64_t state[25]) {
  for (int round = 0; round < 24; ++round) {
    uint64_t c[5];
    for (int i = 0; i < 5; ++i) {
      c[i] = state[i] ^ state[i + 5] ^ state[i + 10] ^ state[i + 15] ^
             state[i + 20];
    }
    for (int i = 0; i < 5; ++i) {
      const uint64_t d = c[(i + 4) % 5] ^ Rotl64(c[(i + 1) % 5], 1);
      for (int j = 0; j < 5; ++j) {
        state[i + 5 * j] ^= d;
      }
    }

    uint64_t last = state[1];
    for (int i = 0; i < 24; ++i) {
      const int j = kPi[i];
      const uint64_t next = state[j];
      state[j] = Rotl64(last, kRotations[i]);
      last = next;
    }

    for (int j = 0; j < 5; ++j) {
      uint64_t row[5];
      for (int i = 0; i < 5; ++i) {
        row[i] = state[i + 5 * j];
      }
      for (int i = 0; i < 5; ++i) {
        state[i + 5 * j] = row[i] ^ ((~row[(i + 1) % 5]) & row[(i + 2) % 5]);
      }
    }

    state[0] ^= kRoundConstants[round];
  }
}

uint64_t Load64LE(const uint8_t* p) {
  uint64_t v = 0;
  for (int i = 0; i < 8; ++i) {
    v |= static_cast<uint64_t>(p[i]) << (8 * i);
  }
  return v;
}

void Store64LE(uint8_t* p, uint64_t v) {
  for (int i = 0; i < 8; ++i) {
    p[i] = static_cast<uint8_t>(v >> (8 * i));
  }
}

}  // namespace

Hash256 KeccakHash(std::span<const uint8_t> data) {
  // Keccak-256: rate = 1088 bits = 136 bytes, domain suffix 0x01.
  constexpr size_t kRate = 136;
  uint64_t state[25] = {};
  uint8_t block[kRate];
  std::memset(block, 0, sizeof(block));

  size_t offset = 0;
  const uint8_t* input = data.data();
  size_t remaining = data.size();
  while (remaining >= kRate - offset) {
    const size_t take = kRate - offset;
    std::memcpy(block + offset, input, take);
    for (size_t i = 0; i < kRate / 8; ++i) {
      state[i] ^= Load64LE(block + i * 8);
    }
    KeccakF1600(state);
    std::memset(block, 0, sizeof(block));
    input += take;
    remaining -= take;
    offset = 0;
  }
  if (remaining > 0) {
    std::memcpy(block + offset, input, remaining);
    offset += remaining;
  }

  // Ethereum Keccak padding: dsbyte 0x01, then 10*1 (0x80 in the last byte).
  block[offset] ^= 0x01;
  block[kRate - 1] ^= 0x80;
  for (size_t i = 0; i < kRate / 8; ++i) {
    state[i] ^= Load64LE(block + i * 8);
  }
  KeccakF1600(state);

  Hash256 out{};
  for (size_t i = 0; i < 4; ++i) {
    Store64LE(out.data() + i * 8, state[i]);
  }
  return out;
}

}  // namespace brave_wallet
