/// Sui Nautilus IntentMessage helpers for on-chain verification of
/// enclave-attested address lookup / swarm snapshots.
///
/// Official MystenLabs/nautilus signs
/// `IntentMessage { intent: u8, timestamp_ms: u64, data: T }` after BCS
/// serialization with the enclave's ephemeral Ed25519 key. App snapshots
/// in this package use `T = vector<u8>` (canonical JSON). The weather
/// example uses an inline `{ location: String, temperature: u64 }` payload
/// so we can assert the published `test_serde` / `test_verify_signature`
/// vectors.
module nautilus_lookup::envelope;

use std::string::String;
use sui::bcs;
use sui::ed25519;

public struct IntentMessage has copy, drop {
    intent: u8,
    timestamp_ms: u64,
    payload: vector<u8>,
}

public struct WeatherIntent has copy, drop {
    intent: u8,
    timestamp_ms: u64,
    location: String,
    temperature: u64,
}

/// BCS bytes signed by a Nautilus enclave for a `vector<u8>` app payload.
public fun signing_bytes(intent: u8, timestamp_ms: u64, payload: vector<u8>): vector<u8> {
    bcs::to_bytes(&IntentMessage { intent, timestamp_ms, payload })
}

/// BCS bytes for the official weather `test_serde` IntentMessage layout.
public fun weather_signing_bytes(
    intent: u8,
    timestamp_ms: u64,
    location: String,
    temperature: u64,
): vector<u8> {
    bcs::to_bytes(&WeatherIntent { intent, timestamp_ms, location, temperature })
}

/// Verify an Ed25519 signature over already-serialized IntentMessage bytes.
public fun verify(signature: &vector<u8>, pk: &vector<u8>, message: &vector<u8>): bool {
    ed25519::ed25519_verify(signature, pk, message)
}
