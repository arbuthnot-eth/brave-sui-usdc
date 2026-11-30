#[test_only]
module nautilus_lookup::envelope_tests;

use std::string;
use nautilus_lookup::envelope;

const OFFICIAL_WEATHER_BYTES: vector<u8> = x"0020b1d110960100000d53616e204672616e636973636f0d00000000000000";
const OFFICIAL_PK: vector<u8> = x"ea4a6c63e29c520abef5507b132ec5f9954776aebebe7b92421eea691446d22c";
const OFFICIAL_SIG: vector<u8> = x"fc1583d7db7a7a5d91f475ade340f02e7ec0a09e6f3a4b2786d99bca32bab9ffd6750f48db7b534e00c4d0d49ef0a3c8371c8f411ce80fae2041fe76d5754403";

#[test]
fun official_weather_serde_matches_published_vector() {
    let bytes = envelope::weather_signing_bytes(
        0,
        1_744_038_900_000,
        string::utf8(b"San Francisco"),
        13,
    );
    assert!(bytes == OFFICIAL_WEATHER_BYTES);
}

#[test]
fun official_weather_signature_verifies() {
    let bytes = envelope::weather_signing_bytes(
        0,
        1_744_038_900_000,
        string::utf8(b"San Francisco"),
        13,
    );
    let sig = OFFICIAL_SIG;
    let pk = OFFICIAL_PK;
    assert!(envelope::verify(&sig, &pk, &bytes));
}

#[test]
fun vector_payload_intent_message_round_trip_layout() {
    let payload = b"{\"ok\":true}";
    let bytes = envelope::signing_bytes(1, 1_800_000_000_000, payload);
    // intent (1) + timestamp u64 (8) + uleb128 length of 11 + 11 payload bytes
    assert!(bytes[0] == 1);
    assert!(bytes.length() == 1 + 8 + 1 + 11);
}
