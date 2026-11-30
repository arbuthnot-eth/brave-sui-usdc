import { p256 } from '@noble/curves/nist.js';
import { describe, expect, it } from 'vitest';
import {
  PASSKEY_PUBLIC_KEY_BYTES,
  PASSKEY_RECOVER_MESSAGES,
  addressFromPasskeyPublicKey,
  parseCredentialId,
  parsePasskeyPublicKey,
  passkeyProviderOptions,
  recoverMessageBytes,
  serializeCredentialId,
  serializePasskeyPublicKey,
} from '../shared/passkey';
import { base64ToBytes, bytesToBase64 } from '../shared/encoding';

function compressedP256(): Uint8Array {
  const secret = p256.utils.randomSecretKey();
  return p256.getPublicKey(secret, true);
}

describe('passkey public-key serialization', () => {
  it('round-trips a compressed secp256r1 key and derives a stable Sui address', () => {
    const bytes = compressedP256();
    expect(bytes.length).toBe(PASSKEY_PUBLIC_KEY_BYTES);
    const b64 = serializePasskeyPublicKey(bytes);
    expect(b64).not.toMatch(/private|secret/i);
    const parsed = parsePasskeyPublicKey(b64);
    expect(Array.from(parsed)).toEqual(Array.from(bytes));
    const address = addressFromPasskeyPublicKey(b64);
    expect(address).toMatch(/^0x[0-9a-f]{64}$/);
    expect(addressFromPasskeyPublicKey(bytes)).toBe(address);
    expect(addressFromPasskeyPublicKey(parsed)).toBe(address);
  });

  it('rejects invalid public keys and empty credential ids', () => {
    expect(() => serializePasskeyPublicKey(new Uint8Array(32))).toThrow(/33/);
    expect(() => serializePasskeyPublicKey(new Uint8Array(33))).toThrow(/compressed/);
    expect(() => parsePasskeyPublicKey('not-base64!!!')).toThrow();
    expect(() => parsePasskeyPublicKey(bytesToBase64(new Uint8Array([1, 2, 3])))).toThrow(/33/);
    expect(() => serializeCredentialId(new Uint8Array())).toThrow(/empty/);
    expect(parseCredentialId(undefined)).toBeUndefined();
    const cred = new Uint8Array([9, 8, 7, 6]);
    expect(Array.from(parseCredentialId(serializeCredentialId(cred))!)).toEqual([9, 8, 7, 6]);
  });

  it('builds WebAuthn provider options for the live Worker hostname', () => {
    const rpId = 'sui-usdc-worker.brandon-arbuthnot.workers.dev';
    const options = passkeyProviderOptions(rpId);
    expect(options.rp?.name).toBe('Sui USDC');
    expect(options.rp?.id).toBe(rpId);
    expect(options.authenticatorSelection?.authenticatorAttachment).toBe('platform');
    expect(options.authenticatorSelection?.userVerification).toBe('required');
    expect(() => passkeyProviderOptions('  ')).toThrow(/rpId/);
    expect(PASSKEY_RECOVER_MESSAGES).toHaveLength(2);
    expect(recoverMessageBytes(0)).not.toEqual(recoverMessageBytes(1));
  });

  it('encodes large byte arrays without overflowing', () => {
    const data = new Uint8Array(100_000).map((_, i) => i % 256);
    expect(Array.from(base64ToBytes(bytesToBase64(data)))).toEqual(Array.from(data));
  });
});
