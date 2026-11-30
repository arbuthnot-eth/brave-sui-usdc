/**
 * Recoverable Ika user-share seed, following the passki production flow
 * (`src/client/ika-user-seed.ts`) with a domain unique to this extension.
 *
 * The user signs a deterministic personal message twice (before first DKG)
 * with the signed-in Sui alias owner (the Sui address that will own DWalletCap).
 * The payload is scoped to that address — not the mutable .eth / .sui label —
 * so renaming the alias does not rotate the share-encryption seed.
 * The seed is sha256(domain ‖ signatureBytes) and is held only in memory —
 * never written to disk or extension storage.
 */
import { sha256 } from '@noble/hashes/sha2.js';
import { IKA_SEED_DOMAIN, IKA_SEED_MESSAGE } from './config';

export const IKA_SEED_BYTES = 32;

export class NonDeterministicWalletError extends Error {
  constructor(message = 'Wallet signatures are not deterministic; Ika seed derivation aborted.') {
    super(message);
    this.name = 'NonDeterministicWalletError';
  }
}

export function seedMessageBytes(address: string): Uint8Array {
  const payload = `${IKA_SEED_MESSAGE}\n\nAddress: ${address.toLowerCase()}`;
  return new TextEncoder().encode(payload);
}

export function domainSeparatedSeed(signatureBytes: Uint8Array, domain = IKA_SEED_DOMAIN): Uint8Array {
  const domainBytes = new TextEncoder().encode(domain);
  const input = new Uint8Array(domainBytes.length + signatureBytes.length);
  input.set(domainBytes, 0);
  input.set(signatureBytes, domainBytes.length);
  return sha256(input);
}

export function decodeSignatureBytes(signature: string): Uint8Array {
  const trimmed = signature.trim();
  if (/^[0-9a-fA-F]+$/.test(trimmed) && trimmed.length % 2 === 0) {
    const bytes = new Uint8Array(trimmed.length / 2);
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Number.parseInt(trimmed.slice(i * 2, i * 2 + 2), 16);
    }
    return bytes;
  }
  const bin = atob(trimmed);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

export async function deriveUserEncryptionSeed(
  address: string,
  signPersonalMessage: (message: Uint8Array) => Promise<{ signature: string }>,
  opts?: { verify?: boolean },
): Promise<Uint8Array> {
  const message = seedMessageBytes(address);
  const first = await signPersonalMessage(message);
  const firstBytes = decodeSignatureBytes(first.signature);
  if (opts?.verify !== false) {
    const second = await signPersonalMessage(message);
    const secondBytes = decodeSignatureBytes(second.signature);
    if (!sameBytes(firstBytes, secondBytes)) {
      throw new NonDeterministicWalletError();
    }
  }
  const seed = domainSeparatedSeed(firstBytes);
  if (seed.length !== IKA_SEED_BYTES) {
    throw new Error(`Derived Ika seed was ${seed.length} bytes, expected ${IKA_SEED_BYTES}.`);
  }
  return seed;
}
