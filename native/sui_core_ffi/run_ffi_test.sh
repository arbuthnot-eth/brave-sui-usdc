#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
CRATE="$ROOT/native/sui_core_ffi"
TARGET="$ROOT/.tmp-native-build/sui_core_ffi"
OUT="$ROOT/.tmp-native-build/sui_core_ffi_unittest"
mkdir -p "$TARGET"
export CARGO_TARGET_DIR="$TARGET"
(cd "$CRATE" && cargo build --release)
CXX="${CXX:-c++}"
# ASan is not mixed with the unsanitized Rust staticlib here; the Rust
# suite and the C++ ENS suite already run under sanitizers.
"$CXX" -std=c++20 -Wall -Wextra -Werror \
  -I "$CRATE/include" \
  "$CRATE/tests/sui_core_ffi_unittest.cc" \
  "$TARGET/release/libsui_core_ffi.a" \
  -lpthread -ldl -lm \
  -o "$OUT"
"$OUT"
