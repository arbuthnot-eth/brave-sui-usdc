/**
 * Sui native secp256r1 passkey helpers (SIP-9).
 * Public-key serialization lives here so it can be unit-tested without WebAuthn.
 * The actual BrowserPasskeyProvider + PasskeyKeypair live on the HTTPS bridge.
 */
import { PasskeyPublicKey } from '@mysten/sui/keypairs/passkey';
import type { BrowserPasswordProviderOptions } from '@mysten/sui/keypairs/passkey';
import { base64ToBytes, bytesToBase64 } from './encoding';

export const PASSKEY_RP_NAME = 'Sui USDC';
export const PASSKEY_PUBLIC_KEY_BYTES = 33;
export const PASSKEY_RECOVER_MESSAGES = [
  'Sui USDC passkey recover 1',
  'Sui USDC passkey recover 2',
] as const;

export function recoverMessageBytes(index: 0 | 1): Uint8Array {
  return new TextEncoder().encode(PASSKEY_RECOVER_MESSAGES[index]);
}

export function serializePasskeyPublicKey(bytes: Uint8Array): string {
  if (bytes.length !== PASSKEY_PUBLIC_KEY_BYTES) {
    throw new Error(`Passkey public key must be ${PASSKEY_PUBLIC_KEY_BYTES} compressed secp256r1 bytes.`);
  }
  if (bytes[0] !== 0x02 && bytes[0] !== 0x03) {
    throw new Error('Passkey public key must be a compressed secp256r1 point (0x02 or 0x03 prefix).');
  }
  // Validate with the official Sui type (also checks the curve point).
  const key = new PasskeyPublicKey(bytes);
  return bytesToBase64(key.toRawBytes());
}

export function parsePasskeyPublicKey(b64: string): Uint8Array {
  const bytes = base64ToBytes(b64);
  if (bytes.length !== PASSKEY_PUBLIC_KEY_BYTES) {
    throw new Error(`Passkey public key must be ${PASSKEY_PUBLIC_KEY_BYTES} compressed secp256r1 bytes.`);
  }
  return new PasskeyPublicKey(bytes).toRawBytes();
}

export function addressFromPasskeyPublicKey(input: string | Uint8Array): string {
  const bytes = typeof input === 'string' ? parsePasskeyPublicKey(input) : parsePasskeyPublicKey(serializePasskeyPublicKey(input));
  return new PasskeyPublicKey(bytes).toSuiAddress();
}

export function serializeCredentialId(bytes: Uint8Array): string {
  if (bytes.length === 0) throw new Error('Passkey credential id is empty.');
  return bytesToBase64(bytes);
}

export function parseCredentialId(b64: string | undefined): Uint8Array | undefined {
  if (!b64) return undefined;
  const bytes = base64ToBytes(b64);
  return bytes.length ? bytes : undefined;
}

/**
 * BrowserPasskeyProvider options. rpId must be location.hostname on the HTTPS
 * bridge (e.g. sui-usdc-worker.brandon-arbuthnot.workers.dev).
 */
export function passkeyProviderOptions(rpId: string): BrowserPasswordProviderOptions {
  const host = rpId.trim();
  if (!host) throw new Error('A WebAuthn rpId (the bridge hostname) is required.');
  return {
    rp: { name: PASSKEY_RP_NAME, id: host },
    timeout: 60_000,
    authenticatorSelection: {
      authenticatorAttachment: 'platform',
      residentKey: 'required',
      requireResidentKey: true,
      userVerification: 'required',
    },
  };
}

export function passkeyProviderOptionsFallback(rpId: string): BrowserPasswordProviderOptions {
  const options = passkeyProviderOptions(rpId);
  return {
    ...options,
    authenticatorSelection: {
      residentKey: 'required',
      requireResidentKey: true,
      userVerification: 'required',
    },
  };
}
