import { describe, expect, it } from 'vitest';
import {
  NAUTILUS_DEFAULT_MAX_AGE_MS,
  NAUTILUS_INTENT_SCOPE,
  NAUTILUS_OFFICIAL_WEATHER_VECTOR as V,
  NautilusVerificationError,
  encodeWeatherExampleIntent,
  generateNautilusKeypair,
  signNautilusEnvelope,
  toHex,
  verifyNautilusEnvelope,
} from '../shared/nautilus';

describe('Nautilus IntentMessage BCS + Ed25519', () => {
  it('matches the official MystenLabs weather test_serde signing payload', () => {
    const bytes = encodeWeatherExampleIntent(V.location, V.temperature, V.timestampMs, V.intentScope);
    expect(toHex(bytes)).toBe(V.signingPayloadHex);
  });

  it('verifies the official enclave.move test_verify_signature vector', () => {
    const result = verifyNautilusEnvelope({
      intentScope: V.intentScope,
      timestampMs: V.timestampMs,
      payload: { location: V.location, temperature: V.temperature },
      enclavePublicKeyHex: V.enclavePublicKeyHex,
      signatureHex: V.signatureHex,
    }, {
      now: V.timestampMs + 1_000,
      payloadBytes: encodeWeatherExampleIntent(V.location, V.temperature, V.timestampMs).slice(1 + 8),
    });
    expect(result.ok).toBe(true);
    expect(toHex(result.signingBytes)).toBe(V.signingPayloadHex);
  });

  it('accepts a valid enclave signature and rejects tampered payload, wrong key, or a stale timestamp', () => {
    const { secretKey, publicKey } = generateNautilusKeypair();
    const now = 1_800_000_000_000;
    const envelope = signNautilusEnvelope(
      { address: '0xd8da6bf26964af9d7eed9e03e53415d37aa96045', primarySolanaAddress: 'Demo1111' },
      secretKey,
      { intentScope: NAUTILUS_INTENT_SCOPE.AddressLookup, timestampMs: now },
    );
    expect(envelope.enclavePublicKeyHex).toBe(toHex(publicKey));
    expect(verifyNautilusEnvelope(envelope, { now, expectedIntentScope: NAUTILUS_INTENT_SCOPE.AddressLookup }).ok).toBe(true);

    const tampered = { ...envelope, payload: { ...envelope.payload, primarySolanaAddress: 'Hacked' } };
    expect(() => verifyNautilusEnvelope(tampered, { now })).toThrow(NautilusVerificationError);
    expect(() => verifyNautilusEnvelope(tampered, { now })).toThrow(/invalid/i);

    const { publicKey: other } = generateNautilusKeypair();
    expect(() => verifyNautilusEnvelope(envelope, { now, expectedPublicKeyHex: toHex(other) })).toThrow(/public key/i);

    expect(() => verifyNautilusEnvelope(envelope, { now: now + NAUTILUS_DEFAULT_MAX_AGE_MS + 1 })).toThrow(/too old/i);
  });
});
