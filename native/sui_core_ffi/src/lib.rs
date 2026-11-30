//! Brave-core-style Rust library for Sui address normalization, a
//! deterministic gasless Circle USDC `send_funds` intent preview, and
//! official Sui Nautilus TEE envelope verification.
//!
//! The C ABI (`extern "C"`) never panics across the FFI boundary: every
//! entry point is wrapped in `catch_unwind` and returns a `SUI_FFI_*`
//! status code.

use blake2::{
    digest::{consts::U32, Digest},
    Blake2b,
};
use ed25519_dalek::{Signature, VerifyingKey};
use std::panic::{catch_unwind, AssertUnwindSafe};

type Blake2b256 = Blake2b<U32>;

pub const SUI_FFI_OK: i32 = 0;
pub const SUI_FFI_INVALID_ARGUMENT: i32 = 1;
pub const SUI_FFI_INVALID_ADDRESS: i32 = 2;
pub const SUI_FFI_AMOUNT_TOO_SMALL: i32 = 3;
pub const SUI_FFI_INVALID_SIGNATURE: i32 = 4;
pub const SUI_FFI_BUFFER_TOO_SMALL: i32 = 5;
pub const SUI_FFI_INTERNAL: i32 = 6;

pub const MAINNET_USDC_TYPE: &str =
    "0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC";
pub const SEND_FUNDS_TARGET: &str = "0x2::balance::send_funds";
pub const MIN_USDC_BASE_UNITS: u64 = 10_000;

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
    padded.extend(std::iter::repeat('0').take(64 - hex.len()));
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
pub fn build_gasless_usdc_send_intent(
    sender: &str,
    recipient: &str,
    amount: u64,
) -> Result<(Vec<u8>, [u8; 32]), i32> {
    if amount < MIN_USDC_BASE_UNITS {
        return Err(SUI_FFI_AMOUNT_TOO_SMALL);
    }
    let sender = normalize_sui_address(sender)?;
    let recipient = normalize_sui_address(recipient)?;
    let mut bcs = Vec::new();
    bcs_string(SEND_FUNDS_TARGET, &mut bcs);
    bcs_string(MAINNET_USDC_TYPE, &mut bcs);
    bcs_address(&sender, &mut bcs);
    bcs_address(&recipient, &mut bcs);
    bcs_u64(amount, &mut bcs);
    let digest_generic = Blake2b256::digest(&bcs);
    let mut digest = [0u8; 32];
    digest.copy_from_slice(&digest_generic);
    Ok((bcs, digest))
}

/// Encode official Nautilus `IntentMessage { intent, timestamp_ms, data: T }`
/// where `payload` is the already-BCS-encoded `T`.
pub fn encode_nautilus_intent_message(intent: u8, timestamp_ms: u64, payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(1 + 8 + payload.len());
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


fn read_uleb128(data: &[u8], cursor: &mut usize) -> Result<usize, i32> {
    let mut result: u64 = 0;
    let mut shift = 0;
    loop {
        if *cursor >= data.len() || shift >= 64 {
            return Err(SUI_FFI_INVALID_ARGUMENT);
        }
        let byte = data[*cursor];
        *cursor += 1;
        result |= u64::from(byte & 0x7f) << shift;
        if byte & 0x80 == 0 {
            break;
        }
        shift += 7;
    }
    if result > 1024 {
        return Err(SUI_FFI_INVALID_ARGUMENT);
    }
    Ok(result as usize)
}

fn read_bcs_string<'a>(data: &'a [u8], cursor: &mut usize) -> Result<&'a str, i32> {
    let len = read_uleb128(data, cursor)?;
    let start = *cursor;
    if start > data.len() || data.len() - start < len {
        return Err(SUI_FFI_INVALID_ARGUMENT);
    }
    let bytes = &data[start..start + len];
    *cursor = start + len;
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
    let _sender = &bcs[cursor..cursor + 32];
    cursor += 32;
    let _recipient = &bcs[cursor..cursor + 32];
    cursor += 32;
    let amount_bytes: [u8; 8] = bcs[cursor..cursor + 8]
        .try_into()
        .map_err(|_| SUI_FFI_INVALID_ARGUMENT)?;
    let amount = u64::from_le_bytes(amount_bytes);
    if amount < MIN_USDC_BASE_UNITS {
        return Err(SUI_FFI_AMOUNT_TOO_SMALL);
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

fn cstr<'a>(ptr: *const i8) -> Result<&'a str, i32> {
    if ptr.is_null() {
        return Err(SUI_FFI_INVALID_ARGUMENT);
    }
    // Safety: caller supplies a NUL-terminated string, or we return an error.
    let bytes = unsafe { std::ffi::CStr::from_ptr(ptr) };
    bytes.to_str().map_err(|_| SUI_FFI_INVALID_ARGUMENT)
}

#[no_mangle]
pub extern "C" fn sui_normalize_address(input: *const i8, out: *mut i8, out_len: usize) -> i32 {
    ffi_guard(|| {
        let input = match cstr(input) {
            Ok(s) => s,
            Err(e) => return e,
        };
        if out.is_null() || out_len < 67 {
            return SUI_FFI_BUFFER_TOO_SMALL;
        }
        let bytes = match normalize_sui_address(input) {
            Ok(b) => b,
            Err(e) => return e,
        };
        let formatted = format_sui_address(&bytes);
        // formatted is 66 chars; write NUL at 66.
        let bytes_out = formatted.as_bytes();
        unsafe {
            std::ptr::copy_nonoverlapping(bytes_out.as_ptr(), out as *mut u8, 66);
            *out.add(66) = 0;
        }
        SUI_FFI_OK
    })
}

#[no_mangle]
pub extern "C" fn sui_build_gasless_usdc_send_intent(
    sender: *const i8,
    recipient: *const i8,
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
        let (bcs, digest) = match build_gasless_usdc_send_intent(sender, recipient, amount_base_units)
        {
            Ok(v) => v,
            Err(e) => return e,
        };
        let needed = bcs.len();
        unsafe {
            if bcs_out.is_null() || *bcs_len < needed {
                *bcs_len = needed;
                return SUI_FFI_BUFFER_TOO_SMALL;
            }
            std::ptr::copy_nonoverlapping(bcs.as_ptr(), bcs_out, needed);
            *bcs_len = needed;
            if !digest_out.is_null() {
                std::ptr::copy_nonoverlapping(digest.as_ptr(), digest_out, 32);
            }
        }
        SUI_FFI_OK
    })
}

#[no_mangle]
pub extern "C" fn sui_verify_nautilus_envelope(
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
        if payload_len > 0 && payload.is_null() {
            return SUI_FFI_INVALID_ARGUMENT;
        }
        if enclave_public_key.is_null() || signature.is_null() {
            return SUI_FFI_INVALID_ARGUMENT;
        }
        let payload_slice = unsafe { std::slice::from_raw_parts(payload, payload_len) };
        let pk = unsafe { std::slice::from_raw_parts(enclave_public_key, enclave_public_key_len) };
        let sig = unsafe { std::slice::from_raw_parts(signature, signature_len) };
        match verify_nautilus_envelope(intent_scope, timestamp_ms, payload_slice, pk, sig) {
            Ok(()) => SUI_FFI_OK,
            Err(e) => e,
        }
    })
}


#[no_mangle]
pub extern "C" fn sui_verify_gasless_usdc_transfer_bounds(
    bcs: *const u8,
    bcs_len: usize,
) -> i32 {
    ffi_guard(|| {
        if bcs_len == 0 || bcs.is_null() {
            return SUI_FFI_INVALID_ARGUMENT;
        }
        let slice = unsafe { std::slice::from_raw_parts(bcs, bcs_len) };
        match verify_gasless_usdc_transfer_bounds(slice) {
            Ok(()) => SUI_FFI_OK,
            Err(e) => e,
        }
    })
}

#[no_mangle]
pub extern "C" fn sui_decode_nautilus_intent_scope(
    message: *const u8,
    message_len: usize,
    intent_scope_out: *mut u8,
    timestamp_ms_out: *mut u64,
) -> i32 {
    ffi_guard(|| {
        if message_len == 0 || message.is_null() || intent_scope_out.is_null() || timestamp_ms_out.is_null()
        {
            return SUI_FFI_INVALID_ARGUMENT;
        }
        let slice = unsafe { std::slice::from_raw_parts(message, message_len) };
        match decode_nautilus_intent_scope(slice) {
            Ok((intent, ts)) => {
                unsafe {
                    *intent_scope_out = intent;
                    *timestamp_ms_out = ts;
                }
                SUI_FFI_OK
            }
            Err(e) => e,
        }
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

}
