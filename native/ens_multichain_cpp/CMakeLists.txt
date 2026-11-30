cmake_minimum_required(VERSION 3.16)
project(ens_multichain LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

add_library(ens_multichain STATIC
  src/keccak256.cc
  src/ens_multichain.cc
)
target_include_directories(ens_multichain PUBLIC
  ${CMAKE_CURRENT_SOURCE_DIR}/include
)
# Warning set modeled on Chromium's `chromium_code` config: everything is an
# error, including implicit sign/width conversions in the library itself.
set(_ens_warnings
  -Wall -Wextra -Werror -Wpedantic -Wshadow -Wimplicit-fallthrough
  -Wextra-semi -Wnon-virtual-dtor -Wold-style-cast -Wundef)
if(CMAKE_CXX_COMPILER_ID MATCHES "Clang")
  list(APPEND _ens_warnings -Wshorten-64-to-32 -Wunreachable-code
       -Wstring-conversion -Wloop-analysis)
endif()

target_compile_options(ens_multichain PRIVATE -O2 ${_ens_warnings}
  -Wconversion -Wsign-conversion)

add_executable(ens_multichain_unittest tests/ens_multichain_unittest.cc)
target_link_libraries(ens_multichain_unittest PRIVATE ens_multichain)
target_compile_options(ens_multichain_unittest PRIVATE -O2 ${_ens_warnings})

option(ENS_ENABLE_SANITIZERS "Enable ASan and UBSan" ON)
if(ENS_ENABLE_SANITIZERS)
  set(_san_flags -fsanitize=address,undefined -fno-omit-frame-pointer)
  target_compile_options(ens_multichain PRIVATE ${_san_flags})
  target_link_options(ens_multichain PRIVATE ${_san_flags})
  target_compile_options(ens_multichain_unittest PRIVATE ${_san_flags})
  target_link_options(ens_multichain_unittest PRIVATE ${_san_flags})
endif()
