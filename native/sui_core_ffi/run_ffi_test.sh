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
# The C ABI only writes into caller-owned buffers (no Rust heap is freed
# from C++), so the C++ test can run under ASan/UBSan against the
# unsanitized staticlib without allocator mixing.
SANITIZE="${SUI_FFI_SANITIZE:-1}"
SAN_FLAGS=()
if [[ "$SANITIZE" != "0" ]]; then
  SAN_FLAGS=(-O2 -fsanitize=address,undefined -fno-omit-frame-pointer)
fi
"$CXX" -std=c++20 -O2 -Wall -Wextra -Werror -Wpedantic -Wshadow -Wextra-semi -Wimplicit-fallthrough \
  "${SAN_FLAGS[@]}" \
  -I "$CRATE/include" \
  "$CRATE/tests/sui_core_ffi_unittest.cc" \
  "$TARGET/release/libsui_core_ffi.a" \
  -lpthread -ldl -lm \
  -o "$OUT"
ASAN_OPTIONS="${ASAN_OPTIONS:-detect_leaks=1:halt_on_error=1}" \
  UBSAN_OPTIONS="${UBSAN_OPTIONS:-halt_on_error=1,print_stacktrace=1}" \
  "$OUT"
