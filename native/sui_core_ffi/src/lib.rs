// Copyright (c) 2026 The Brave Authors. All rights reserved.
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this file,
// You can obtain one at https://mozilla.org/MPL/2.0/.

//! Brave-core-style Rust library for Sui address normalization, a
//! deterministic gasless Circle USDC `send_funds` intent preview, and
//! official Sui Nautilus TEE envelope verification.
//!
//! FFI boundary contract (see `include/brave_wallet/sui_core_ffi.h`):
//! - Every entry point is `unsafe extern "C"` with a documented `# Safety`
//!   section; pointer validity is the caller's obligation, and every
//!   pointer/length pair is still checked for null, `isize::MAX` overflow
//!   and the empty-slice case before a slice is formed.
//! - Every entry point runs inside `catch_unwind` and maps a panic to
//!   `SUI_FFI_INTERNAL`. The code paths are written to be panic-free
//!   (checked arithmetic, no indexing past validated bounds), so this is
//!   defense in depth: Chromium builds Rust with `panic = "abort"`, where
//!   `catch_unwind` cannot help.
//! - Only caller-owned buffers are written; no Rust allocation crosses the
//!   boundary, so there is nothing for C++ to free.
//!
//! In brave-core the same API would sit behind a `#[cxx::bridge]` (as in
//! components/brave_wallet/common/lib.rs); the plain C ABI here keeps the
//! standalone C++ test free of a cxx build step.

#![deny(unsafe_op_in_unsafe_fn)]
#![deny(clippy::undocumented_unsafe_blocks)]
#![deny(clippy::arithmetic_side_effects)]

use blake2::{
    digest::{consts::U32, Digest},
    Blake2b,
};
use ed25519_dalek::{Signature, VerifyingKey};
use std::ffi::c_char;
use std::panic::{catch_unwind, AssertUnwindSafe};

type Blake2b256 = Blake2b<U32>;

pub const SUI_FFI_OK: i32 = 0;
pub const SUI_FFI_INVALID_ARGUMENT: i32 = 1;
pub const SUI_FFI_INVALID_ADDRESS: i32 = 2;
pub const SUI_FFI_AMOUNT_TOO_SMALL: i32 = 3;
pub const SUI_FFI_INVALID_SIGNATURE: i32 = 4;
pub const SUI_FFI_BUFFER_TOO_SMALL: i32 = 5;
pub const SUI_FFI_INTERNAL: i32 = 6;
pub const SUI_FFI_ZERO_ADDRESS: i32 = 7;
pub const SUI_FFI_SELF_TRANSFER: i32 = 8;
pub const SUI_FFI_UNKNOWN_COIN_TYPE: i32 = 9;
pub const SUI_FFI_INVALID_TARGET: i32 = 10;
pub const SUI_FFI_GAS_BUDGET_TOO_HIGH: i32 = 11;

pub const MAINNET_USDC_TYPE: &str =
    "0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC";
pub const TESTNET_USDC_TYPE: &str =
    "0xa1ec7fc00a6f40db9693ad1415d0c193ad3906494428cf252621037bd7117e29::usdc::USDC";
pub const SEND_FUNDS_TARGET: &str = "0x2::balance::send_funds";
pub const MIN_USDC_BASE_UNITS: u64 = 10_000;
pub const USDC_SCALE: u64 = 1_000_000;
pub const DEFAULT_MAX_GAS_BUDGET_MIST: u64 = 50_000_000;
pub const FLAG_REJECT_SELF_TRANSFER: u32 = 1;
pub const SUMMARY_BUFFER_LEN: usize = 1024;

/// Wallet-firewall decisions written to `*decision_out` (the C ABI still
/// returns `SUI_FFI_OK` or an argument error).
pub const SUI_FFI_FW_ALLOW: i32 = 0;
pub const SUI_FFI_FW_REQUIRE_STEP_UP: i32 = 1;
pub const SUI_FFI_FW_BLOCK: i32 = 2;
pub const SUI_FFI_FW_REASON_PER_TX_CAP: u32 = 1;
pub const SUI_FFI_FW_REASON_DAILY_CAP: u32 = 2;
pub const SUI_FFI_FW_REASON_FIRST_TIME: u32 = 4;
pub const SUI_FFI_FW_REASON_LOOKALIKE: u32 = 8;
pub const SUI_FFI_FW_REASON_INVALID_TARGET: u32 = 16;
pub const FLAG_FIRST_TIME_RECIPIENT: u32 = 1;

/// Official MystenLabs/nautilus weather `test_serde` / `test_verify_signature`
/// vector (intent=0, timestamp_ms=1744038900000).
pub const NAUTILUS_WEATHER_INTENT: u8 = 0;
pub const NAUTILUS_WEATHER_TIMESTAMP_MS: u64 = 1_744_038_900_000;
pub const NAUTILUS_WEATHER_SIGNING_HEX: &str =
    "0020b1d110960100000d53616e204672616e636973636f0d00000000000000";
pub const NAUTILUS_WEATHER_PK_HEX: &str =
    "ea4a6c63e29c520abef5507b132ec5f9954776aebebe7b92421eea691446d22c";
pub const NAUTILUS_WEATHER_SIG_HEX: &str =
    "fc1583d7db7a7a5d91f475ade340f02e7ec0a09e6f3a4b2786d99bca32bab9ffd6750f48db7b534e00c4d0d49ef0a3c8371c8f411ce80fae2041fe76d5754403";

fn ffi_guard(f: impl FnOnce() -> i32) -> i32 {
    catch_unwind(AssertUnwindSafe(f)).unwrap_or(SUI_FFI_INTERNAL)
}

/// Fixed-capacity byte writer: every append is bounds- and
/// overflow-checked, so formatting code never indexes past its buffer.
struct BoundedWriter<'a> {
    buf: &'a mut [u8],
    len: usize,
}

impl<'a> BoundedWriter<'a> {
    fn new(buf: &'a mut [u8]) -> Self {
        Self { buf, len: 0 }
    }

    fn put(&mut self, chunk: &[u8]) -> Result<(), i32> {
        let end = self
            .len
            .checked_add(chunk.len())
            .ok_or(SUI_FFI_BUFFER_TOO_SMALL)?;
        let dst = self
            .buf
            .get_mut(self.len..end)
            .ok_or(SUI_FFI_BUFFER_TOO_SMALL)?;
        dst.copy_from_slice(chunk);
        self.len = end;
        Ok(())
    }

    fn len(&self) -> usize {
        self.len
    }
}

/// Decimal digits of `value` (no allocation). Returns the digit buffer
/// and the number of leading bytes that are used.
fn u64_decimal(mut value: u64) -> ([u8; 20], usize) {
    // u64::MAX has 20 decimal digits.
    let mut rev = [0u8; 20];
    let mut n = 0usize;
    loop {
        let Some(slot) = rev.get_mut(n) else { break };
        // `value % 10` is always < 10, so the cast and add cannot overflow.
        *slot = b'0' | (value % 10) as u8;
        n = n.saturating_add(1);
        value /= 10;
        if value == 0 {
            break;
        }
    }
    let mut out = [0u8; 20];
    for (dst, src) in out.iter_mut().zip(rev[..n].iter().rev()) {
        *dst = *src;
    }
    (out, n)
}

fn bcs_uleb128(mut value: u64, out: &mut Vec<u8>) {
    loop {
        let mut byte = (value & 0x7f) as u8;
        value >>= 7;
        if value != 0 {
            byte |= 0x80;
        }
        out.push(byte);
        if value == 0 {
            break;
        }
    }
}

fn bcs_string(value: &str, out: &mut Vec<u8>) {
    bcs_uleb128(value.len() as u64, out);
    out.extend_from_slice(value.as_bytes());
}

fn bcs_u64(value: u64, out: &mut Vec<u8>) {
    out.extend_from_slice(&value.to_le_bytes());
}

fn bcs_address(bytes: &[u8; 32], out: &mut Vec<u8>) {
    out.extend_from_slice(bytes);
}

/// Normalize a Sui address to a 32-byte array. Accepts an optional `0x`
/// prefix and 1..=64 hex digits, left-padded.
pub fn normalize_sui_address(input: &str) -> Result<[u8; 32], i32> {
    let trimmed = input.trim();
    let hex = if let Some(rest) = trimmed.strip_prefix("0x").or_else(|| trimmed.strip_prefix("0X"))
    {
        rest
    } else {
        trimmed
    };
    if hex.is_empty() || hex.len() > 64 || !hex.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(SUI_FFI_INVALID_ADDRESS);
    }
    let mut padded = String::with_capacity(64);
    padded.extend(std::iter::repeat('0').take(64usize.saturating_sub(hex.len())));
    padded.push_str(&hex.to_ascii_lowercase());
    let mut out = [0u8; 32];
    hex::decode_to_slice(padded, &mut out).map_err(|_| SUI_FFI_INVALID_ADDRESS)?;
    Ok(out)
}

pub fn format_sui_address(bytes: &[u8; 32]) -> String {
    let mut s = String::from("0x");
    s.push_str(&hex::encode(bytes));
    s
}

/// BCS layout of the gasless send preview (documented, deterministic):
///   target: string      = "0x2::balance::send_funds"
///   coin_type: string   = mainnet Circle USDC
///   sender: address     = 32 raw bytes
///   recipient: address  = 32 raw bytes
///   amount: u64         = little-endian base units
pub fn official_usdc_type(coin_type: &str) -> Result<&'static str, i32> {
    let trimmed = coin_type.trim();
    if trimmed.is_empty() || trimmed == MAINNET_USDC_TYPE {
        return Ok(MAINNET_USDC_TYPE);
    }
    if trimmed == TESTNET_USDC_TYPE {
        return Ok(TESTNET_USDC_TYPE);
    }
    Err(SUI_FFI_UNKNOWN_COIN_TYPE)
}

pub fn official_send_funds_target(target: &str) -> Result<&'static str, i32> {
    let trimmed = target.trim();
    if trimmed.is_empty() || trimmed == SEND_FUNDS_TARGET {
        return Ok(SEND_FUNDS_TARGET);
    }
    Err(SUI_FFI_INVALID_TARGET)
}

pub fn is_zero_sui_address(bytes: &[u8; 32]) -> bool {
    bytes.iter().all(|b| *b == 0)
}

/// Format `units` as `"1.00 USDC"` / `"0.0125 USDC"` with integer math only.
/// At least two fractional digits; trailing zeros beyond that are dropped.
/// Writes UTF-8 without a trailing NUL and returns the byte count.
pub fn format_usdc_amount(units: u64, out: &mut [u8]) -> Result<usize, i32> {
    const SUFFIX: &[u8] = b" USDC";
    let (whole, whole_len) = u64_decimal(units / USDC_SCALE);
    // USDC_SCALE is 10^6, so the fraction always has exactly six digits.
    let frac = units % USDC_SCALE;
    let mut frac_digits = [b'0'; 6];
    let (frac_raw, frac_raw_len) = u64_decimal(frac);
    let pad = 6usize.saturating_sub(frac_raw_len);
    for (dst, src) in frac_digits[pad..].iter_mut().zip(frac_raw[..frac_raw_len].iter()) {
        *dst = *src;
    }
    let mut frac_len = 6usize;
    while frac_len > 2 && frac_digits.get(frac_len.saturating_sub(1)) == Some(&b'0') {
        frac_len = frac_len.saturating_sub(1);
    }
    let mut w = BoundedWriter::new(out);
    w.put(&whole[..whole_len])?;
    w.put(b".")?;
    w.put(&frac_digits[..frac_len])?;
    w.put(SUFFIX)?;
    Ok(w.len())
}

pub fn format_usdc_amount_string(units: u64) -> String {
    let mut buf = [0u8; 40];
    let n = format_usdc_amount(units, &mut buf).expect("40-byte buffer holds any u64 USDC amount");
    String::from_utf8_lossy(&buf[..n]).into_owned()
}

pub fn build_gasless_usdc_send_intent(
    sender: &str,
    recipient: &str,
    amount: u64,
) -> Result<(Vec<u8>, [u8; 32]), i32> {
    build_gasless_usdc_send_intent_with_coin(sender, recipient, amount, MAINNET_USDC_TYPE)
}

pub fn build_gasless_usdc_send_intent_with_coin(
    sender: &str,
    recipient: &str,
    amount: u64,
    coin_type: &str,
) -> Result<(Vec<u8>, [u8; 32]), i32> {
    if amount < MIN_USDC_BASE_UNITS {
        return Err(SUI_FFI_AMOUNT_TOO_SMALL);
    }
    let coin_type = official_usdc_type(coin_type)?;
    let sender = normalize_sui_address(sender)?;
    let recipient = normalize_sui_address(recipient)?;
    if is_zero_sui_address(&sender) || is_zero_sui_address(&recipient) {
        return Err(SUI_FFI_ZERO_ADDRESS);
    }
    let mut bcs = Vec::new();
    bcs_string(SEND_FUNDS_TARGET, &mut bcs);
    bcs_string(coin_type, &mut bcs);
    bcs_address(&sender, &mut bcs);
    bcs_address(&recipient, &mut bcs);
    bcs_u64(amount, &mut bcs);
    let digest_generic = Blake2b256::digest(&bcs);
    let mut digest = [0u8; 32];
    digest.copy_from_slice(&digest_generic);
    Ok((bcs, digest))
}

#[derive(Debug, Clone)]
pub struct GaslessUsdcTxInspection {
    pub summary: String,
    pub amount_display: String,
    pub digest: [u8; 32],
    pub sender: String,
    pub recipient: String,
    pub coin_type: &'static str,
    pub target: &'static str,
}

#[allow(clippy::too_many_arguments)] // mirrors the flat C ABI
pub fn inspect_gasless_usdc_tx(
    sender: &str,
    recipient: &str,
    sponsor: Option<&str>,
    amount: u64,
    coin_type: &str,
    target: &str,
    gas_budget_mist: u64,
    max_gas_budget_mist: u64,
    flags: u32,
) -> Result<GaslessUsdcTxInspection, i32> {
    let mut summary = [0u8; SUMMARY_BUFFER_LEN];
    let mut digest = [0u8; 32];
    let mut written = 0usize;
    inspect_gasless_usdc_tx_into(
        sender,
        recipient,
        sponsor,
        amount,
        coin_type,
        target,
        gas_budget_mist,
        max_gas_budget_mist,
        flags,
        &mut summary,
        &mut written,
        &mut digest,
    )?;
    let text = String::from_utf8_lossy(&summary[..written]).into_owned();
    let amount_display = format_usdc_amount_string(amount);
    let sender_n = format_sui_address(&normalize_sui_address(sender)?);
    let recipient_n = format_sui_address(&normalize_sui_address(recipient)?);
    Ok(GaslessUsdcTxInspection {
        summary: text,
        amount_display,
        digest,
        sender: sender_n,
        recipient: recipient_n,
        coin_type: official_usdc_type(coin_type)?,
        target: official_send_funds_target(target)?,
    })
}

#[allow(clippy::too_many_arguments)] // mirrors the flat C ABI
fn inspect_gasless_usdc_tx_into(
    sender: &str,
    recipient: &str,
    sponsor: Option<&str>,
    amount: u64,
    coin_type: &str,
    target: &str,
    gas_budget_mist: u64,
    max_gas_budget_mist: u64,
    flags: u32,
    summary_out: &mut [u8],
    written: &mut usize,
    digest_out: &mut [u8; 32],
) -> Result<(), i32> {
    let target = official_send_funds_target(target)?;
    let coin_type = official_usdc_type(coin_type)?;
    if amount < MIN_USDC_BASE_UNITS {
        return Err(SUI_FFI_AMOUNT_TOO_SMALL);
    }
    let cap = if max_gas_budget_mist == 0 {
        DEFAULT_MAX_GAS_BUDGET_MIST
    } else {
        max_gas_budget_mist
    };
    if gas_budget_mist > cap {
        return Err(SUI_FFI_GAS_BUDGET_TOO_HIGH);
    }
    let sender_bytes = normalize_sui_address(sender)?;
    let recipient_bytes = normalize_sui_address(recipient)?;
    if is_zero_sui_address(&sender_bytes) || is_zero_sui_address(&recipient_bytes) {
        return Err(SUI_FFI_ZERO_ADDRESS);
    }
    if (flags & FLAG_REJECT_SELF_TRANSFER) != 0 && sender_bytes == recipient_bytes {
        return Err(SUI_FFI_SELF_TRANSFER);
    }
    let sponsor_formatted = if let Some(s) = sponsor {
        let trimmed = s.trim();
        if !trimmed.is_empty() {
            let bytes = normalize_sui_address(trimmed)?;
            if is_zero_sui_address(&bytes) {
                return Err(SUI_FFI_ZERO_ADDRESS);
            }
            Some(format_sui_address(&bytes))
        } else {
            None
        }
    } else {
        None
    };

    let (_, digest) = build_gasless_usdc_send_intent_with_coin(
        sender,
        recipient,
        amount,
        coin_type,
    )?;
    digest_out.copy_from_slice(&digest);

    // Build the deterministic summary into a stack buffer, then copy.
    let mut tmp = [0u8; SUMMARY_BUFFER_LEN - 1];
    let mut w = BoundedWriter::new(&mut tmp);
    w.put(b"Send ")?;
    let mut amt = [0u8; 40];
    let amt_n = format_usdc_amount(amount, &mut amt)?;
    w.put(&amt[..amt_n])?;
    w.put(b"\nTarget: ")?;
    w.put(target.as_bytes())?;
    w.put(b"\nCoin: ")?;
    w.put(coin_type.as_bytes())?;
    w.put(b"\nFrom: ")?;
    w.put(format_sui_address(&sender_bytes).as_bytes())?;
    w.put(b"\nTo: ")?;
    w.put(format_sui_address(&recipient_bytes).as_bytes())?;
    w.put(b"\nSponsor: ")?;
    match sponsor_formatted {
        Some(ref s) => w.put(s.as_bytes())?,
        None => w.put(b"none")?,
    }
    w.put(b"\nGas budget: ")?;
    let (num, n) = u64_decimal(gas_budget_mist);
    w.put(&num[..n])?;
    w.put(b" MIST (cap ")?;
    let (num, n) = u64_decimal(cap);
    w.put(&num[..n])?;
    w.put(b" MIST)\nNetwork fee: $0.00 (Gas Sponsored)\nPermission: Transfers exact USDC amount only -- no token approvals or object drainage")?;
    let i = w.len();

    // Caller buffer must hold the summary plus a trailing NUL.
    let needed = i.checked_add(1).ok_or(SUI_FFI_INTERNAL)?;
    let Some(dst) = summary_out.get_mut(..needed) else {
        *written = needed;
        return Err(SUI_FFI_BUFFER_TOO_SMALL);
    };
    let (body, nul) = dst.split_at_mut(i);
    body.copy_from_slice(&tmp[..i]);
    nul.fill(0);
    *written = i;
    Ok(())
}

/// Encode official Nautilus `IntentMessage { intent, timestamp_ms, data: T }`
/// where `payload` is the already-BCS-encoded `T`.
pub fn encode_nautilus_intent_message(intent: u8, timestamp_ms: u64, payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(payload.len().saturating_add(9));
    out.push(intent);
    out.extend_from_slice(&timestamp_ms.to_le_bytes());
    out.extend_from_slice(payload);
    out
}

pub fn official_weather_payload() -> Vec<u8> {
    // T = { location: String, temperature: u64 }
    let mut payload = Vec::new();
    bcs_string("San Francisco", &mut payload);
    bcs_u64(13, &mut payload);
    payload
}

pub fn verify_nautilus_envelope(
    intent: u8,
    timestamp_ms: u64,
    payload: &[u8],
    public_key: &[u8],
    signature: &[u8],
) -> Result<(), i32> {
    if public_key.len() != 32 || signature.len() != 64 {
        return Err(SUI_FFI_INVALID_ARGUMENT);
    }
    let pk_bytes: [u8; 32] = public_key.try_into().map_err(|_| SUI_FFI_INVALID_ARGUMENT)?;
    let verifying_key =
        VerifyingKey::from_bytes(&pk_bytes).map_err(|_| SUI_FFI_INVALID_ARGUMENT)?;
    let sig = Signature::from_slice(signature).map_err(|_| SUI_FFI_INVALID_ARGUMENT)?;
    let message = encode_nautilus_intent_message(intent, timestamp_ms, payload);
    verifying_key
        .verify_strict(&message, &sig)
        .map_err(|_| SUI_FFI_INVALID_SIGNATURE)
}


/// Largest BCS string length accepted when re-parsing an intent.
const MAX_BCS_STRING_LEN: u64 = 1024;

/// Reads a canonical BCS ULEB128 length. BCS requires the minimal encoding
/// and a value that fits in u32; a non-minimal encoding (e.g. `0x80 0x00`
/// for 0) would let two different byte strings describe the same intent
/// and therefore produce two different digests for one transfer.
fn read_uleb128(data: &[u8], cursor: &mut usize) -> Result<usize, i32> {
    let mut result: u64 = 0;
    for shift in [0u32, 7, 14, 21, 28] {
        let byte = *data.get(*cursor).ok_or(SUI_FFI_INVALID_ARGUMENT)?;
        *cursor = cursor.checked_add(1).ok_or(SUI_FFI_INVALID_ARGUMENT)?;
        let digit = u64::from(byte & 0x7f);
        result |= digit.checked_shl(shift).ok_or(SUI_FFI_INVALID_ARGUMENT)?;
        if byte & 0x80 == 0 {
            // A zero final byte after at least one continuation byte is a
            // non-minimal encoding.
            if byte == 0 && shift != 0 {
                return Err(SUI_FFI_INVALID_ARGUMENT);
            }
            if result > u64::from(u32::MAX) || result > MAX_BCS_STRING_LEN {
                return Err(SUI_FFI_INVALID_ARGUMENT);
            }
            return usize::try_from(result).map_err(|_| SUI_FFI_INVALID_ARGUMENT);
        }
    }
    // More than five bytes cannot encode a u32.
    Err(SUI_FFI_INVALID_ARGUMENT)
}

fn take<'a>(data: &'a [u8], cursor: &mut usize, len: usize) -> Result<&'a [u8], i32> {
    let end = cursor.checked_add(len).ok_or(SUI_FFI_INVALID_ARGUMENT)?;
    let bytes = data.get(*cursor..end).ok_or(SUI_FFI_INVALID_ARGUMENT)?;
    *cursor = end;
    Ok(bytes)
}

fn read_bcs_string<'a>(data: &'a [u8], cursor: &mut usize) -> Result<&'a str, i32> {
    let len = read_uleb128(data, cursor)?;
    let bytes = take(data, cursor, len)?;
    std::str::from_utf8(bytes).map_err(|_| SUI_FFI_INVALID_ARGUMENT)
}

/// Strict BCS check of a gasless `0x2::balance::send_funds` USDC intent:
/// target, mainnet Circle USDC type, 32-byte addresses, amount >= 10_000,
/// and no trailing bytes.
pub fn verify_gasless_usdc_transfer_bounds(bcs: &[u8]) -> Result<(), i32> {
    if bcs.is_empty() {
        return Err(SUI_FFI_INVALID_ARGUMENT);
    }
    let mut cursor = 0usize;
    let target = read_bcs_string(bcs, &mut cursor)?;
    if target != SEND_FUNDS_TARGET {
        return Err(SUI_FFI_INVALID_ARGUMENT);
    }
    let coin_type = read_bcs_string(bcs, &mut cursor)?;
    if coin_type != MAINNET_USDC_TYPE {
        return Err(SUI_FFI_INVALID_ARGUMENT);
    }
    if bcs.len().saturating_sub(cursor) != 32 + 32 + 8 {
        return Err(SUI_FFI_INVALID_ARGUMENT);
    }
    let sender = take(bcs, &mut cursor, 32)?;
    let recipient = take(bcs, &mut cursor, 32)?;
    // The builder never emits the zero address; a preview that names it is
    // either corrupt or crafted (funds sent to 0x0 are unrecoverable).
    if sender.iter().all(|b| *b == 0) || recipient.iter().all(|b| *b == 0) {
        return Err(SUI_FFI_ZERO_ADDRESS);
    }
    let amount_bytes: [u8; 8] = take(bcs, &mut cursor, 8)?
        .try_into()
        .map_err(|_| SUI_FFI_INVALID_ARGUMENT)?;
    let amount = u64::from_le_bytes(amount_bytes);
    if amount < MIN_USDC_BASE_UNITS {
        return Err(SUI_FFI_AMOUNT_TOO_SMALL);
    }
    if cursor != bcs.len() {
        return Err(SUI_FFI_INVALID_ARGUMENT);
    }
    Ok(())
}

/// Extract `intent_scope` and `timestamp_ms` from a Nautilus IntentMessage
/// without allocating. The remainder is the already-BCS-encoded payload.
pub fn decode_nautilus_intent_scope(message: &[u8]) -> Result<(u8, u64), i32> {
    if message.len() < 9 {
        return Err(SUI_FFI_INVALID_ARGUMENT);
    }
    let intent = message[0];
    let ts_bytes: [u8; 8] = message[1..9]
        .try_into()
        .map_err(|_| SUI_FFI_INVALID_ARGUMENT)?;
    Ok((intent, u64::from_le_bytes(ts_bytes)))
}

fn cstr<'a>(ptr: *const c_char) -> Result<&'a str, i32> {
    if ptr.is_null() {
        return Err(SUI_FFI_INVALID_ARGUMENT);
    }
    // SAFETY: `ptr` is non-null and, per every caller's `# Safety` contract,
    // points to a NUL-terminated string that outlives this call.
    let bytes = unsafe { std::ffi::CStr::from_ptr(ptr) };
    bytes.to_str().map_err(|_| SUI_FFI_INVALID_ARGUMENT)
}

/// Builds a byte slice from a C pointer/length pair without UB:
/// `len == 0` yields `&[]` even for a null pointer (`slice::from_raw_parts`
/// requires a non-null pointer even for empty slices), a null pointer with
/// a non-zero length is rejected, and lengths above `isize::MAX` are
/// rejected as required by `slice::from_raw_parts`.
///
/// # Safety
/// If `ptr` is non-null and `len > 0`, `ptr` must be valid for reads of
/// `len` bytes for the lifetime `'a`.
unsafe fn byte_slice<'a>(ptr: *const u8, len: usize) -> Result<&'a [u8], i32> {
    if len == 0 {
        return Ok(&[]);
    }
    if ptr.is_null() || len > isize::MAX as usize {
        return Err(SUI_FFI_INVALID_ARGUMENT);
    }
    // SAFETY: non-null, `len <= isize::MAX`, `u8` has alignment 1, and the
    // caller guarantees `len` readable bytes for `'a`.
    Ok(unsafe { std::slice::from_raw_parts(ptr, len) })
}

/// Normalizes `input` (optional `0x`, 1..=64 hex digits) into the canonical
/// 66-byte `0x` + 64 lowercase hex form plus a trailing NUL.
///
/// # Safety
/// `input` must be null or a valid NUL-terminated string. `out` must be null
/// or valid for writes of `out_len` bytes.
#[no_mangle]
pub unsafe extern "C" fn sui_normalize_address(
    input: *const c_char,
    out: *mut c_char,
    out_len: usize,
) -> i32 {
    ffi_guard(|| {
        let input = match cstr(input) {
            Ok(s) => s,
            Err(e) => return e,
        };
        const NEEDED: usize = 67; // "0x" + 64 hex + NUL
        if out.is_null() || out_len < NEEDED {
            return SUI_FFI_BUFFER_TOO_SMALL;
        }
        let bytes = match normalize_sui_address(input) {
            Ok(b) => b,
            Err(e) => return e,
        };
        let formatted = format_sui_address(&bytes);
        let src = formatted.as_bytes();
        if src.len() != NEEDED - 1 {
            return SUI_FFI_INTERNAL;
        }
        // SAFETY: `out` is non-null and valid for `out_len >= NEEDED` bytes
        // (caller contract); `src` is a distinct Rust allocation.
        let dst = unsafe { std::slice::from_raw_parts_mut(out.cast::<u8>(), NEEDED) };
        dst[..src.len()].copy_from_slice(src);
        dst[src.len()] = 0;
        SUI_FFI_OK
    })
}

/// Builds the deterministic BCS preview of a gasless USDC `send_funds`
/// intent and its Blake2b-256 digest.
///
/// On `SUI_FFI_BUFFER_TOO_SMALL`, `*bcs_len` holds the required size.
///
/// # Safety
/// `sender`/`recipient` must be null or valid NUL-terminated strings.
/// `bcs_len` must be null or valid for reads and writes of one `usize`.
/// `bcs_out` must be null or valid for writes of `*bcs_len` bytes.
/// `digest_out` must be null or valid for writes of 32 bytes.
#[no_mangle]
pub unsafe extern "C" fn sui_build_gasless_usdc_send_intent(
    sender: *const c_char,
    recipient: *const c_char,
    amount_base_units: u64,
    bcs_out: *mut u8,
    bcs_len: *mut usize,
    digest_out: *mut u8,
) -> i32 {
    ffi_guard(|| {
        let sender = match cstr(sender) {
            Ok(s) => s,
            Err(e) => return e,
        };
        let recipient = match cstr(recipient) {
            Ok(s) => s,
            Err(e) => return e,
        };
        if bcs_len.is_null() {
            return SUI_FFI_INVALID_ARGUMENT;
        }
        let (bcs, digest) =
            match build_gasless_usdc_send_intent(sender, recipient, amount_base_units) {
                Ok(v) => v,
                Err(e) => return e,
            };
        let needed = bcs.len();
        // SAFETY: `bcs_len` is non-null and valid for read/write (contract).
        let available = unsafe { *bcs_len };
        // SAFETY: as above.
        unsafe { *bcs_len = needed };
        if bcs_out.is_null() || available < needed {
            return SUI_FFI_BUFFER_TOO_SMALL;
        }
        // SAFETY: `bcs_out` is non-null and valid for `available >= needed`
        // bytes; it cannot overlap the Rust-owned `bcs` vector.
        unsafe { std::ptr::copy_nonoverlapping(bcs.as_ptr(), bcs_out, needed) };
        if !digest_out.is_null() {
            // SAFETY: non-null and valid for 32 bytes (contract).
            unsafe { std::ptr::copy_nonoverlapping(digest.as_ptr(), digest_out, 32) };
        }
        SUI_FFI_OK
    })
}

/// Verifies an official Sui Nautilus enclave signature over
/// `IntentMessage { intent_scope, timestamp_ms, payload }`.
///
/// # Safety
/// Each pointer must be null or valid for reads of its paired length.
/// A null pointer is accepted only with a zero length (empty payload).
#[no_mangle]
#[allow(clippy::too_many_arguments)] // flat C ABI
pub unsafe extern "C" fn sui_verify_nautilus_envelope(
    intent_scope: u8,
    timestamp_ms: u64,
    payload: *const u8,
    payload_len: usize,
    enclave_public_key: *const u8,
    enclave_public_key_len: usize,
    signature: *const u8,
    signature_len: usize,
) -> i32 {
    ffi_guard(|| {
        // SAFETY: each pair follows this function's `# Safety` contract;
        // `byte_slice` handles null, empty and oversize lengths.
        let slices = unsafe {
            (
                byte_slice(payload, payload_len),
                byte_slice(enclave_public_key, enclave_public_key_len),
                byte_slice(signature, signature_len),
            )
        };
        let (payload, pk, sig) = match slices {
            (Ok(p), Ok(k), Ok(s)) => (p, k, s),
            _ => return SUI_FFI_INVALID_ARGUMENT,
        };
        match verify_nautilus_envelope(intent_scope, timestamp_ms, payload, pk, sig) {
            Ok(()) => SUI_FFI_OK,
            Err(e) => e,
        }
    })
}

/// Strictly re-parses a gasless USDC intent produced by
/// `sui_build_gasless_usdc_send_intent` (canonical ULEB128, official
/// target and coin type, non-zero addresses, no trailing bytes).
///
/// # Safety
/// `bcs` must be null or valid for reads of `bcs_len` bytes.
#[no_mangle]
pub unsafe extern "C" fn sui_verify_gasless_usdc_transfer_bounds(
    bcs: *const u8,
    bcs_len: usize,
) -> i32 {
    ffi_guard(|| {
        // SAFETY: caller contract above; `byte_slice` validates the pair.
        let slice = match unsafe { byte_slice(bcs, bcs_len) } {
            Ok(s) if !s.is_empty() => s,
            _ => return SUI_FFI_INVALID_ARGUMENT,
        };
        match verify_gasless_usdc_transfer_bounds(slice) {
            Ok(()) => SUI_FFI_OK,
            Err(e) => e,
        }
    })
}

/// Reads `intent_scope` and `timestamp_ms` from a Nautilus IntentMessage.
///
/// # Safety
/// `message` must be null or valid for reads of `message_len` bytes.
/// `intent_scope_out` / `timestamp_ms_out` must be null or valid for one
/// write of their type (`timestamp_ms_out` need not be 8-byte aligned).
#[no_mangle]
pub unsafe extern "C" fn sui_decode_nautilus_intent_scope(
    message: *const u8,
    message_len: usize,
    intent_scope_out: *mut u8,
    timestamp_ms_out: *mut u64,
) -> i32 {
    ffi_guard(|| {
        if intent_scope_out.is_null() || timestamp_ms_out.is_null() {
            return SUI_FFI_INVALID_ARGUMENT;
        }
        // SAFETY: caller contract above; `byte_slice` validates the pair.
        let slice = match unsafe { byte_slice(message, message_len) } {
            Ok(s) if !s.is_empty() => s,
            _ => return SUI_FFI_INVALID_ARGUMENT,
        };
        match decode_nautilus_intent_scope(slice) {
            Ok((intent, ts)) => {
                // SAFETY: both outs are non-null and writable (contract);
                // `write_unaligned` tolerates a packed `u64` destination.
                unsafe {
                    intent_scope_out.write(intent);
                    timestamp_ms_out.write_unaligned(ts);
                }
                SUI_FFI_OK
            }
            Err(e) => e,
        }
    })
}

fn cstr_opt<'a>(ptr: *const c_char) -> Result<Option<&'a str>, i32> {
    if ptr.is_null() {
        return Ok(None);
    }
    cstr(ptr).map(Some)
}

/// Inspects a gasless USDC transfer and writes a human-readable,
/// NUL-terminated summary plus the intent digest. Never signs.
///
/// On success and on `SUI_FFI_BUFFER_TOO_SMALL`, `*summary_len` holds the
/// required size including the NUL.
///
/// # Safety
/// String arguments must be null or valid NUL-terminated strings
/// (`sender`/`recipient` must be non-null). `summary_len` must be null or
/// valid for reads and writes of one `usize`. `summary_out` must be null or
/// valid for writes of `*summary_len` bytes. `digest_out` must be null or
/// valid for writes of 32 bytes.
#[no_mangle]
#[allow(clippy::too_many_arguments)] // flat C ABI
pub unsafe extern "C" fn sui_inspect_gasless_usdc_tx(
    sender: *const c_char,
    recipient: *const c_char,
    sponsor: *const c_char,
    amount_base_units: u64,
    coin_type: *const c_char,
    target: *const c_char,
    gas_budget_mist: u64,
    max_gas_budget_mist: u64,
    flags: u32,
    summary_out: *mut c_char,
    summary_len: *mut usize,
    digest_out: *mut u8,
) -> i32 {
    ffi_guard(|| {
        let sender = match cstr(sender) {
            Ok(s) => s,
            Err(e) => return e,
        };
        let recipient = match cstr(recipient) {
            Ok(s) => s,
            Err(e) => return e,
        };
        let sponsor = match cstr_opt(sponsor) {
            Ok(s) => s,
            Err(e) => return e,
        };
        let coin_type = match cstr_opt(coin_type) {
            Ok(s) => s.unwrap_or(""),
            Err(e) => return e,
        };
        let target = match cstr_opt(target) {
            Ok(s) => s.unwrap_or(""),
            Err(e) => return e,
        };
        if summary_len.is_null() {
            return SUI_FFI_INVALID_ARGUMENT;
        }
        let available = if summary_out.is_null() {
            0
        } else {
            // SAFETY: `summary_len` is non-null and readable (contract).
            unsafe { *summary_len }
        };
        // Use a stack scratch buffer so a too-small or null caller buffer can
        // still report the required size after a successful inspection.
        let mut scratch = [0u8; SUMMARY_BUFFER_LEN];
        let mut written = 0usize;
        let mut digest = [0u8; 32];
        if let Err(e) = inspect_gasless_usdc_tx_into(
            sender,
            recipient,
            sponsor,
            amount_base_units,
            coin_type,
            target,
            gas_budget_mist,
            max_gas_budget_mist,
            flags,
            &mut scratch,
            &mut written,
            &mut digest,
        ) {
            return e;
        }
        let Some(needed) = written.checked_add(1) else {
            return SUI_FFI_INTERNAL;
        }; // trailing NUL
        if needed > scratch.len() {
            return SUI_FFI_INTERNAL;
        }
        // SAFETY: `summary_len` is non-null and writable (contract).
        unsafe { *summary_len = needed };
        if summary_out.is_null() || available < needed {
            return SUI_FFI_BUFFER_TOO_SMALL;
        }
        // SAFETY: `summary_out` is non-null and valid for `available >=
        // needed` bytes; `scratch` is a local stack buffer (no overlap).
        unsafe {
            std::ptr::copy_nonoverlapping(scratch.as_ptr(), summary_out.cast::<u8>(), needed)
        };
        if !digest_out.is_null() {
            // SAFETY: non-null and valid for 32 bytes (contract).
            unsafe { std::ptr::copy_nonoverlapping(digest.as_ptr(), digest_out, 32) };
        }
        SUI_FFI_OK
    })
}

fn hex_body(address: &str) -> Option<String> {
    let trimmed = address.trim();
    let hex = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
        .unwrap_or(trimmed);
    if hex.len() < 8 || hex.len() % 2 != 0 {
        return None;
    }
    if !hex.chars().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }
    Some(hex.to_ascii_lowercase())
}

/// Classic prefix+suffix lookalike (first 4 and last 4 hex, middle differs).
pub fn detect_address_poisoning(candidate: &str, known: &str) -> bool {
    let Some(a) = hex_body(candidate) else { return false };
    let Some(b) = hex_body(known) else { return false };
    const AFFIX: usize = 4;
    if a.len() != b.len() || a == b || a.len() <= 2 * AFFIX {
        return false;
    }
    let tail = a.len().saturating_sub(AFFIX);
    a.get(..AFFIX) == b.get(..AFFIX) && a.get(tail..) == b.get(tail..)
}

#[allow(clippy::too_many_arguments)] // mirrors the flat C ABI
pub fn evaluate_wallet_firewall(
    amount_base_units: u64,
    per_tx_cap_base_units: u64,
    daily_cap_base_units: u64,
    daily_spent_base_units: u64,
    flags: u32,
    candidate_recipient: Option<&str>,
    known_trusted_recipients: &str,
    target: Option<&str>,
) -> (i32, u32) {
    let mut reasons: u32 = 0;
    let target = target.map(str::trim).filter(|s| !s.is_empty());
    if let Some(t) = target {
        if t != SEND_FUNDS_TARGET {
            reasons |= SUI_FFI_FW_REASON_INVALID_TARGET;
        }
    }
    if let Some(candidate) = candidate_recipient.map(str::trim).filter(|s| !s.is_empty()) {
        for known in known_trusted_recipients
            .split(['\n', ',', ';'])
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if detect_address_poisoning(candidate, known) {
                reasons |= SUI_FFI_FW_REASON_LOOKALIKE;
                break;
            }
        }
    }
    if daily_cap_base_units > 0
        && daily_spent_base_units
            .saturating_add(amount_base_units)
            > daily_cap_base_units
    {
        reasons |= SUI_FFI_FW_REASON_DAILY_CAP;
    }
    if (flags & FLAG_FIRST_TIME_RECIPIENT) != 0 {
        reasons |= SUI_FFI_FW_REASON_FIRST_TIME;
    }
    if per_tx_cap_base_units > 0 && amount_base_units > per_tx_cap_base_units {
        reasons |= SUI_FFI_FW_REASON_PER_TX_CAP;
    }
    let blocked = (reasons
        & (SUI_FFI_FW_REASON_INVALID_TARGET
            | SUI_FFI_FW_REASON_LOOKALIKE
            | SUI_FFI_FW_REASON_DAILY_CAP))
        != 0;
    let step_up = (reasons & (SUI_FFI_FW_REASON_FIRST_TIME | SUI_FFI_FW_REASON_PER_TX_CAP)) != 0;
    let decision = if blocked {
        SUI_FFI_FW_BLOCK
    } else if step_up {
        SUI_FFI_FW_REQUIRE_STEP_UP
    } else {
        SUI_FFI_FW_ALLOW
    };
    (decision, reasons)
}

/// Evaluate local-first spend guardrails. Never allocates on the C side.
/// `known_trusted_recipients` is a comma/semicolon/newline-separated address
/// list (may be NULL). `candidate_recipient` and `target` may be NULL
/// (skipped). Writes the decision (`SUI_FFI_FW_*`) and reason bitmask.
///
/// # Safety
/// String arguments must be null or valid NUL-terminated strings.
/// `decision_out` / `reasons_out` must be null or valid for one write.
#[no_mangle]
#[allow(clippy::too_many_arguments)] // flat C ABI
pub unsafe extern "C" fn sui_evaluate_wallet_firewall(
    amount_base_units: u64,
    per_tx_cap_base_units: u64,
    daily_cap_base_units: u64,
    daily_spent_base_units: u64,
    flags: u32,
    candidate_recipient: *const c_char,
    known_trusted_recipients: *const c_char,
    target: *const c_char,
    decision_out: *mut i32,
    reasons_out: *mut u32,
) -> i32 {
    ffi_guard(|| {
        if decision_out.is_null() || reasons_out.is_null() {
            return SUI_FFI_INVALID_ARGUMENT;
        }
        let candidate = match cstr_opt(candidate_recipient) {
            Ok(s) => s,
            Err(e) => return e,
        };
        let known = match cstr_opt(known_trusted_recipients) {
            Ok(s) => s.unwrap_or(""),
            Err(e) => return e,
        };
        let target = match cstr_opt(target) {
            Ok(s) => s,
            Err(e) => return e,
        };
        let (decision, reasons) = evaluate_wallet_firewall(
            amount_base_units,
            per_tx_cap_base_units,
            daily_cap_base_units,
            daily_spent_base_units,
            flags,
            candidate,
            known,
            target,
        );
        // SAFETY: both outs are non-null and writable (contract).
        unsafe {
            decision_out.write_unaligned(decision);
            reasons_out.write_unaligned(reasons);
        }
        SUI_FFI_OK
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_and_rejects_sui_addresses() {
        assert_eq!(
            format_sui_address(&normalize_sui_address("0x1").unwrap()),
            "0x0000000000000000000000000000000000000000000000000000000000000001"
        );
        assert_eq!(
            format_sui_address(
                &normalize_sui_address(
                    "0xABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABAB"
                )
                .unwrap()
            ),
            "0xabababababababababababababababababababababababababababababababab"
        );
        assert!(normalize_sui_address("").is_err());
        assert!(normalize_sui_address("0x").is_err());
        assert!(normalize_sui_address("0xzz").is_err());
        assert!(normalize_sui_address(&("0x".to_string() + &"ab".repeat(33))).is_err());
    }

    #[test]
    fn gasless_intent_enforces_minimum_and_is_deterministic() {
        let sender = "0x1";
        let recipient = "0x2";
        assert_eq!(
            build_gasless_usdc_send_intent(sender, recipient, 9_999).unwrap_err(),
            SUI_FFI_AMOUNT_TOO_SMALL
        );
        let (bcs, digest) = build_gasless_usdc_send_intent(sender, recipient, 10_000).unwrap();
        let (bcs2, digest2) = build_gasless_usdc_send_intent(sender, recipient, 10_000).unwrap();
        assert_eq!(bcs, bcs2);
        assert_eq!(digest, digest2);
        assert_eq!(digest.len(), 32);
        // Target and coin type are length-prefixed UTF-8 at the front.
        assert!(String::from_utf8_lossy(&bcs).contains(SEND_FUNDS_TARGET));
        assert!(String::from_utf8_lossy(&bcs).contains(MAINNET_USDC_TYPE));
        // A different amount must change the digest.
        let (_, other) = build_gasless_usdc_send_intent(sender, recipient, 20_000).unwrap();
        assert_ne!(digest, other);
        eprintln!("gasless_intent_10k_digest={}", hex::encode(digest));
        eprintln!("gasless_intent_10k_bcs={}", hex::encode(&bcs));
    }

    #[test]
    fn official_nautilus_weather_vector_verifies_and_tampering_fails() {
        let signing = hex::decode(NAUTILUS_WEATHER_SIGNING_HEX).unwrap();
        let encoded = encode_nautilus_intent_message(
            NAUTILUS_WEATHER_INTENT,
            NAUTILUS_WEATHER_TIMESTAMP_MS,
            &official_weather_payload(),
        );
        assert_eq!(hex::encode(&encoded), NAUTILUS_WEATHER_SIGNING_HEX);
        assert_eq!(signing, encoded);

        let pk = hex::decode(NAUTILUS_WEATHER_PK_HEX).unwrap();
        let sig = hex::decode(NAUTILUS_WEATHER_SIG_HEX).unwrap();
        verify_nautilus_envelope(
            NAUTILUS_WEATHER_INTENT,
            NAUTILUS_WEATHER_TIMESTAMP_MS,
            &official_weather_payload(),
            &pk,
            &sig,
        )
        .expect("official weather signature must verify");

        let mut bad_sig = sig.clone();
        bad_sig[0] ^= 0x01;
        assert_eq!(
            verify_nautilus_envelope(
                NAUTILUS_WEATHER_INTENT,
                NAUTILUS_WEATHER_TIMESTAMP_MS,
                &official_weather_payload(),
                &pk,
                &bad_sig,
            )
            .unwrap_err(),
            SUI_FFI_INVALID_SIGNATURE
        );

        let mut bad_payload = official_weather_payload();
        bad_payload[0] ^= 0x01;
        assert_eq!(
            verify_nautilus_envelope(
                NAUTILUS_WEATHER_INTENT,
                NAUTILUS_WEATHER_TIMESTAMP_MS,
                &bad_payload,
                &pk,
                &sig,
            )
            .unwrap_err(),
            SUI_FFI_INVALID_SIGNATURE
        );

        let mut bad_pk = pk.clone();
        bad_pk[0] ^= 0x01;
        assert!(matches!(
            verify_nautilus_envelope(
                NAUTILUS_WEATHER_INTENT,
                NAUTILUS_WEATHER_TIMESTAMP_MS,
                &official_weather_payload(),
                &bad_pk,
                &sig,
            ),
            Err(SUI_FFI_INVALID_SIGNATURE) | Err(SUI_FFI_INVALID_ARGUMENT)
        ));
    }

    #[test]
    fn gasless_bounds_accept_canonical_intent_and_reject_adversarial() {
        let (bcs, _) = build_gasless_usdc_send_intent("0x1", "0x2", 10_000).unwrap();
        verify_gasless_usdc_transfer_bounds(&bcs).expect("canonical intent");

        assert_eq!(
            verify_gasless_usdc_transfer_bounds(&[]).unwrap_err(),
            SUI_FFI_INVALID_ARGUMENT
        );
        assert_eq!(
            verify_gasless_usdc_transfer_bounds(&bcs[..bcs.len().saturating_sub(1)]).unwrap_err(),
            SUI_FFI_INVALID_ARGUMENT
        );
        let mut trailing = bcs.clone();
        trailing.push(0xff);
        assert_eq!(
            verify_gasless_usdc_transfer_bounds(&trailing).unwrap_err(),
            SUI_FFI_INVALID_ARGUMENT
        );
        let mut short_amount = bcs.clone();
        let n = short_amount.len();
        short_amount[n - 8..].copy_from_slice(&9_999u64.to_le_bytes());
        assert_eq!(
            verify_gasless_usdc_transfer_bounds(&short_amount).unwrap_err(),
            SUI_FFI_AMOUNT_TOO_SMALL
        );
        let mut bad_target = bcs.clone();
        // Flip a byte inside the ASCII target string (after the uleb128 length).
        bad_target[1] ^= 0x01;
        assert_eq!(
            verify_gasless_usdc_transfer_bounds(&bad_target).unwrap_err(),
            SUI_FFI_INVALID_ARGUMENT
        );
    }

    #[test]
    fn nautilus_intent_scope_decodes_official_vector() {
        let signing = hex::decode(NAUTILUS_WEATHER_SIGNING_HEX).unwrap();
        let (intent, ts) = decode_nautilus_intent_scope(&signing).unwrap();
        assert_eq!(intent, NAUTILUS_WEATHER_INTENT);
        assert_eq!(ts, NAUTILUS_WEATHER_TIMESTAMP_MS);
        assert_eq!(
            decode_nautilus_intent_scope(&signing[..8]).unwrap_err(),
            SUI_FFI_INVALID_ARGUMENT
        );
        assert_eq!(
            decode_nautilus_intent_scope(&[]).unwrap_err(),
            SUI_FFI_INVALID_ARGUMENT
        );
    }


    #[test]
    fn formats_usdc_amounts_with_integer_math() {
        assert_eq!(format_usdc_amount_string(1_000_000), "1.00 USDC");
        assert_eq!(format_usdc_amount_string(12_500), "0.0125 USDC");
        assert_eq!(format_usdc_amount_string(10_000), "0.01 USDC");
        assert_eq!(format_usdc_amount_string(1_010_001), "1.010001 USDC");
        assert_eq!(format_usdc_amount_string(0), "0.00 USDC");
        assert_eq!(format_usdc_amount_string(2_000_000), "2.00 USDC");
    }

    #[test]
    fn inspects_canonical_mainnet_intent_and_matches_digest() {
        let insp = inspect_gasless_usdc_tx(
            "0x1",
            "0x2",
            None,
            1_000_000,
            MAINNET_USDC_TYPE,
            SEND_FUNDS_TARGET,
            0,
            0,
            FLAG_REJECT_SELF_TRANSFER,
        )
        .expect("canonical inspect");
        assert_eq!(insp.amount_display, "1.00 USDC");
        assert!(insp.summary.starts_with("Send 1.00 USDC"));
        assert!(insp.summary.contains(SEND_FUNDS_TARGET));
        assert!(insp.summary.contains(MAINNET_USDC_TYPE));
        assert!(insp.summary.contains("$0.00 (Gas Sponsored)"));
        assert!(insp.summary.contains("no token approvals or object drainage"));
        let (_, digest) = build_gasless_usdc_send_intent("0x1", "0x2", 1_000_000).unwrap();
        assert_eq!(insp.digest, digest);
    }

    #[test]
    fn inspect_rejects_zero_self_unknown_coin_bad_target_and_gas_cap() {
        assert_eq!(
            inspect_gasless_usdc_tx(
                "0x0",
                "0x2",
                None,
                1_000_000,
                MAINNET_USDC_TYPE,
                SEND_FUNDS_TARGET,
                0,
                0,
                0,
            )
            .unwrap_err(),
            SUI_FFI_ZERO_ADDRESS
        );
        assert_eq!(
            inspect_gasless_usdc_tx(
                "0x1",
                "0x1",
                None,
                1_000_000,
                MAINNET_USDC_TYPE,
                SEND_FUNDS_TARGET,
                0,
                0,
                FLAG_REJECT_SELF_TRANSFER,
            )
            .unwrap_err(),
            SUI_FFI_SELF_TRANSFER
        );
        // Self-transfer is allowed when the flag is off.
        inspect_gasless_usdc_tx(
            "0x1",
            "0x1",
            None,
            1_000_000,
            MAINNET_USDC_TYPE,
            SEND_FUNDS_TARGET,
            0,
            0,
            0,
        )
        .expect("self-transfer allowed without the flag");
        assert_eq!(
            inspect_gasless_usdc_tx(
                "0x1",
                "0x2",
                None,
                1_000_000,
                "0xevil::usdc::USDC",
                SEND_FUNDS_TARGET,
                0,
                0,
                0,
            )
            .unwrap_err(),
            SUI_FFI_UNKNOWN_COIN_TYPE
        );
        assert_eq!(
            inspect_gasless_usdc_tx(
                "0x1",
                "0x2",
                None,
                1_000_000,
                MAINNET_USDC_TYPE,
                "0x2::coin::approve",
                0,
                0,
                0,
            )
            .unwrap_err(),
            SUI_FFI_INVALID_TARGET
        );
        assert_eq!(
            inspect_gasless_usdc_tx(
                "0x1",
                "0x2",
                None,
                1_000_000,
                MAINNET_USDC_TYPE,
                "0x2::transfer::public_transfer",
                0,
                0,
                0,
            )
            .unwrap_err(),
            SUI_FFI_INVALID_TARGET
        );
        assert_eq!(
            inspect_gasless_usdc_tx(
                "0x1",
                "0x2",
                None,
                1_000_000,
                MAINNET_USDC_TYPE,
                SEND_FUNDS_TARGET,
                50_000_001,
                50_000_000,
                0,
            )
            .unwrap_err(),
            SUI_FFI_GAS_BUDGET_TOO_HIGH
        );
        assert_eq!(
            inspect_gasless_usdc_tx(
                "0x1",
                "0x2",
                Some("0x0"),
                1_000_000,
                MAINNET_USDC_TYPE,
                SEND_FUNDS_TARGET,
                0,
                0,
                0,
            )
            .unwrap_err(),
            SUI_FFI_ZERO_ADDRESS
        );
        assert_eq!(
            inspect_gasless_usdc_tx(
                "0x1",
                "0x2",
                None,
                9_999,
                MAINNET_USDC_TYPE,
                SEND_FUNDS_TARGET,
                0,
                0,
                0,
            )
            .unwrap_err(),
            SUI_FFI_AMOUNT_TOO_SMALL
        );
        // Testnet official type is accepted and changes the digest.
        let main = inspect_gasless_usdc_tx(
            "0x1",
            "0x2",
            Some("0x3"),
            12_500,
            MAINNET_USDC_TYPE,
            SEND_FUNDS_TARGET,
            1_000,
            50_000_000,
            FLAG_REJECT_SELF_TRANSFER,
        )
        .unwrap();
        let test = inspect_gasless_usdc_tx(
            "0x1",
            "0x2",
            Some("0x3"),
            12_500,
            TESTNET_USDC_TYPE,
            SEND_FUNDS_TARGET,
            1_000,
            50_000_000,
            FLAG_REJECT_SELF_TRANSFER,
        )
        .unwrap();
        assert_eq!(main.amount_display, "0.0125 USDC");
        assert_ne!(main.digest, test.digest);
        assert!(test.summary.contains(TESTNET_USDC_TYPE));
        assert!(test.summary.contains("0x0000000000000000000000000000000000000000000000000000000000000003"));
    }


    #[test]
    fn firewall_allows_trusted_send_funds_within_caps() {
        let (d, r) = evaluate_wallet_firewall(
            1_000_000,
            50_000_000,
            200_000_000,
            0,
            0,
            Some("0x2"),
            "0x2",
            Some(SEND_FUNDS_TARGET),
        );
        assert_eq!(d, SUI_FFI_FW_ALLOW);
        assert_eq!(r, 0);
    }

    #[test]
    fn firewall_blocks_drain_target_lookalike_and_daily_cap_and_steps_up() {
        let (d, r) = evaluate_wallet_firewall(
            1_000_000,
            50_000_000,
            200_000_000,
            0,
            0,
            Some("0x2"),
            "",
            Some("0x2::coin::approve"),
        );
        assert_eq!(d, SUI_FFI_FW_BLOCK);
        assert_ne!(r & SUI_FFI_FW_REASON_INVALID_TARGET, 0);

        let known = "0xabcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";
        let poison = "0xabcdef01ffffffffffffffffffffffffffffffffffffffffffffffff23456789";
        let (d, r) = evaluate_wallet_firewall(
            1_000_000,
            50_000_000,
            200_000_000,
            0,
            0,
            Some(poison),
            known,
            Some(SEND_FUNDS_TARGET),
        );
        assert_eq!(d, SUI_FFI_FW_BLOCK);
        assert_ne!(r & SUI_FFI_FW_REASON_LOOKALIKE, 0);

        let (d, r) = evaluate_wallet_firewall(
            10_000_000,
            50_000_000,
            15_000_000,
            10_000_000,
            0,
            Some("0x2"),
            "",
            Some(SEND_FUNDS_TARGET),
        );
        assert_eq!(d, SUI_FFI_FW_BLOCK);
        assert_ne!(r & SUI_FFI_FW_REASON_DAILY_CAP, 0);

        let (d, r) = evaluate_wallet_firewall(
            60_000_000,
            50_000_000,
            200_000_000,
            0,
            FLAG_FIRST_TIME_RECIPIENT,
            Some("0x2"),
            "",
            Some(SEND_FUNDS_TARGET),
        );
        assert_eq!(d, SUI_FFI_FW_REQUIRE_STEP_UP);
        assert_ne!(r & SUI_FFI_FW_REASON_FIRST_TIME, 0);
        assert_ne!(r & SUI_FFI_FW_REASON_PER_TX_CAP, 0);
    }


    // ---- FFI boundary hardening -------------------------------------------

    use std::ffi::CString;

    fn canonical_bcs() -> Vec<u8> {
        build_gasless_usdc_send_intent("0x1", "0x2", 10_000).unwrap().0
    }

    #[test]
    fn bcs_uleb128_must_be_canonical_and_bounded() {
        let bcs = canonical_bcs();
        assert_eq!(bcs[0], SEND_FUNDS_TARGET.len() as u8);
        verify_gasless_usdc_transfer_bounds(&bcs).unwrap();

        // Same length (24) re-encoded non-minimally as 0x98 0x00: two byte
        // strings for one intent would yield two digests -> reject.
        let mut non_minimal = vec![0x80 | bcs[0], 0x00];
        non_minimal.extend_from_slice(&bcs[1..]);
        assert_eq!(
            verify_gasless_usdc_transfer_bounds(&non_minimal),
            Err(SUI_FFI_INVALID_ARGUMENT)
        );
        // Unterminated / overlong ULEB128 (6 continuation bytes).
        let overlong = [0xffu8, 0xff, 0xff, 0xff, 0xff, 0x7f];
        let mut c = 0usize;
        assert!(read_uleb128(&overlong, &mut c).is_err());
        let mut c = 0usize;
        assert!(read_uleb128(&[0x80u8, 0x80], &mut c).is_err());
        // Above u32::MAX and above the per-string cap.
        let mut c = 0usize;
        assert!(read_uleb128(&[0x80u8, 0x80, 0x80, 0x80, 0x10], &mut c).is_err());
        let mut c = 0usize;
        assert!(read_uleb128(&[0x81u8, 0x08], &mut c).is_err()); // 1025
        let mut c = 0usize;
        assert_eq!(read_uleb128(&[0x80u8, 0x08], &mut c), Ok(1024));
        assert_eq!(c, 2);
        let mut c = 0usize;
        assert_eq!(read_uleb128(&[0x00u8], &mut c), Ok(0));
        // Length that points past the end of the buffer.
        let mut c = 0usize;
        assert!(read_bcs_string(&[0x05u8, b'a', b'b'], &mut c).is_err());
        // Invalid UTF-8 in a BCS string.
        let mut c = 0usize;
        assert!(read_bcs_string(&[0x02u8, 0xc3, 0x28], &mut c).is_err());
    }

    #[test]
    fn bounds_reject_zero_addresses_and_trailing_bytes() {
        let bcs = canonical_bcs();
        let addr_start = bcs.len() - 72;
        let mut zero_sender = bcs.clone();
        zero_sender[addr_start..addr_start + 32].fill(0);
        assert_eq!(
            verify_gasless_usdc_transfer_bounds(&zero_sender),
            Err(SUI_FFI_ZERO_ADDRESS)
        );
        let mut zero_recipient = bcs.clone();
        zero_recipient[addr_start + 32..addr_start + 64].fill(0);
        assert_eq!(
            verify_gasless_usdc_transfer_bounds(&zero_recipient),
            Err(SUI_FFI_ZERO_ADDRESS)
        );
        let mut trailing = bcs.clone();
        trailing.push(0);
        assert!(verify_gasless_usdc_transfer_bounds(&trailing).is_err());
        assert!(verify_gasless_usdc_transfer_bounds(&bcs[..bcs.len() - 1]).is_err());
        for cut in 0..bcs.len() {
            assert!(verify_gasless_usdc_transfer_bounds(&bcs[..cut]).is_err());
        }
    }

    #[test]
    fn decimal_and_usdc_formatting_cover_u64_extremes() {
        let (d, n) = u64_decimal(0);
        assert_eq!(&d[..n], b"0");
        let (d, n) = u64_decimal(u64::MAX);
        assert_eq!(&d[..n], b"18446744073709551615");
        assert_eq!(
            format_usdc_amount_string(u64::MAX),
            "18446744073709.551615 USDC"
        );
        assert_eq!(format_usdc_amount_string(1), "0.000001 USDC");
        assert_eq!(format_usdc_amount_string(10_000), "0.01 USDC");
        // Every buffer shorter than the output is rejected, never overrun.
        let full = format_usdc_amount_string(u64::MAX);
        for len in 0..full.len() {
            let mut buf = vec![0u8; len];
            assert_eq!(
                format_usdc_amount(u64::MAX, &mut buf),
                Err(SUI_FFI_BUFFER_TOO_SMALL)
            );
        }
    }

    #[test]
    fn ffi_guard_maps_panics_to_internal() {
        let prev = std::panic::take_hook();
        std::panic::set_hook(Box::new(|_| {}));
        let code = ffi_guard(|| panic!("boom"));
        std::panic::set_hook(prev);
        assert_eq!(code, SUI_FFI_INTERNAL);
    }

    #[test]
    fn ffi_rejects_null_and_oversized_pointer_pairs_without_ub() {
        let pk = hex::decode(NAUTILUS_WEATHER_PK_HEX).unwrap();
        let sig = hex::decode(NAUTILUS_WEATHER_SIG_HEX).unwrap();
        // SAFETY: every call below passes pointers that are null or point to live
        // buffers of at least the stated length.
        unsafe {
            // Null payload with len 0 is a valid empty slice (previously UB
            // via slice::from_raw_parts(null, 0)); the signature then fails.
            assert_eq!(
                sui_verify_nautilus_envelope(
                    NAUTILUS_WEATHER_INTENT,
                    NAUTILUS_WEATHER_TIMESTAMP_MS,
                    std::ptr::null(),
                    0,
                    pk.as_ptr(),
                    pk.len(),
                    sig.as_ptr(),
                    sig.len(),
                ),
                SUI_FFI_INVALID_SIGNATURE
            );
            // Null with a non-zero length.
            assert_eq!(
                sui_verify_nautilus_envelope(
                    0,
                    0,
                    std::ptr::null(),
                    4,
                    pk.as_ptr(),
                    pk.len(),
                    sig.as_ptr(),
                    sig.len(),
                ),
                SUI_FFI_INVALID_ARGUMENT
            );
            // Length above isize::MAX is rejected before forming a slice.
            assert_eq!(
                sui_verify_gasless_usdc_transfer_bounds(pk.as_ptr(), usize::MAX),
                SUI_FFI_INVALID_ARGUMENT
            );
            assert_eq!(
                sui_verify_gasless_usdc_transfer_bounds(std::ptr::null(), 0),
                SUI_FFI_INVALID_ARGUMENT
            );
            // Unaligned u64 out-parameter.
            let signing = hex::decode(NAUTILUS_WEATHER_SIGNING_HEX).unwrap();
            let mut scope = 0u8;
            let mut raw = [0u8; 16];
            let unaligned = raw.as_mut_ptr().add(1).cast::<u64>();
            assert_eq!(
                sui_decode_nautilus_intent_scope(
                    signing.as_ptr(),
                    signing.len(),
                    &mut scope,
                    unaligned
                ),
                SUI_FFI_OK
            );
            assert_eq!(scope, NAUTILUS_WEATHER_INTENT);
            assert_eq!(
                u64::from_le_bytes(raw[1..9].try_into().unwrap()),
                NAUTILUS_WEATHER_TIMESTAMP_MS
            );

            // Normalize: null input, short buffer, success with NUL.
            let input = CString::new("0x2").unwrap();
            let mut out = [0x7f as c_char; 67];
            assert_eq!(
                sui_normalize_address(std::ptr::null(), out.as_mut_ptr(), out.len()),
                SUI_FFI_INVALID_ARGUMENT
            );
            assert_eq!(
                sui_normalize_address(input.as_ptr(), out.as_mut_ptr(), 66),
                SUI_FFI_BUFFER_TOO_SMALL
            );
            assert_eq!(
                sui_normalize_address(input.as_ptr(), out.as_mut_ptr(), out.len()),
                SUI_FFI_OK
            );
            assert_eq!(out[66], 0);

            // Build: size query with a null buffer, then exact fit.
            let sender = CString::new("0x1").unwrap();
            let recipient = CString::new("0x2").unwrap();
            let mut len = 0usize;
            assert_eq!(
                sui_build_gasless_usdc_send_intent(
                    sender.as_ptr(),
                    recipient.as_ptr(),
                    10_000,
                    std::ptr::null_mut(),
                    &mut len,
                    std::ptr::null_mut()
                ),
                SUI_FFI_BUFFER_TOO_SMALL
            );
            assert_eq!(len, canonical_bcs().len());
            let mut buf = vec![0u8; len];
            let mut digest = [0u8; 32];
            assert_eq!(
                sui_build_gasless_usdc_send_intent(
                    sender.as_ptr(),
                    recipient.as_ptr(),
                    10_000,
                    buf.as_mut_ptr(),
                    &mut len,
                    digest.as_mut_ptr()
                ),
                SUI_FFI_OK
            );
            assert_eq!(buf, canonical_bcs());
            assert_eq!(
                sui_build_gasless_usdc_send_intent(
                    sender.as_ptr(),
                    recipient.as_ptr(),
                    10_000,
                    buf.as_mut_ptr(),
                    std::ptr::null_mut(),
                    digest.as_mut_ptr()
                ),
                SUI_FFI_INVALID_ARGUMENT
            );

            // Non-UTF-8 C string is rejected, not lossily decoded.
            let bad = [0xffu8 as c_char, 0];
            assert_eq!(
                sui_normalize_address(bad.as_ptr(), out.as_mut_ptr(), out.len()),
                SUI_FFI_INVALID_ARGUMENT
            );

            // Firewall: null outs rejected.
            assert_eq!(
                sui_evaluate_wallet_firewall(
                    1,
                    0,
                    0,
                    0,
                    0,
                    std::ptr::null(),
                    std::ptr::null(),
                    std::ptr::null(),
                    std::ptr::null_mut(),
                    std::ptr::null_mut()
                ),
                SUI_FFI_INVALID_ARGUMENT
            );
        }
    }

    #[test]
    fn poisoning_handles_non_ascii_without_panicking() {
        assert!(!detect_address_poisoning("0x1234€€€€5678", "0x12340000005678"));
        assert!(!detect_address_poisoning("", ""));
        assert!(!detect_address_poisoning("0x12345678", "0x12345678"));
        assert!(detect_address_poisoning(
            "0x1234aaaaaaaa5678",
            "0X1234BBBBBBBB5678"
        ));
    }
}
