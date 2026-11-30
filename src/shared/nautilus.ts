/**
 * Sui Nautilus TEE envelope helpers.
 *
 * Official MystenLabs/nautilus (and `enclave.move`) sign
 * `IntentMessage { intent: u8, timestamp_ms: u64, data: T }` after BCS
 * serialization, using the enclave's ephemeral Ed25519 key. The weather
 * example's `test_serde` vector is:
 *   intent=0, timestamp_ms=1744038900000,
 *   data={ location: "San Francisco", temperature: 13u64 }
 *   → 0020b1d110960100000d53616e204672616e636973636f0d00000000000000
 *
 * Clients (extension, Worker, strawman agents) verify the same bytes
 * before acting on a Solana / Sui / EVM address or value quote.
 */
import { ed25519 } from '@noble/curves/ed25519.js';

/** Official Nautilus `IntentScope::ProcessData`. */
export const NAUTILUS_INTENT_PROCESS_DATA = 0;

export const NAUTILUS_INTENT_SCOPE = {
  ProcessData: 0,
  AddressLookup: 1,
  TankQuote: 2,
  WalrusSnapshotVerify: 3,
  SwarmReport: 4,
} as const;

export type NautilusIntentScope = (typeof NAUTILUS_INTENT_SCOPE)[keyof typeof NAUTILUS_INTENT_SCOPE];

/** Official 1-hour freshness window used by the Nautilus weather example. */
export const NAUTILUS_DEFAULT_MAX_AGE_MS = 3_600_000;
export const NAUTILUS_DEFAULT_FUTURE_SKEW_MS = 60_000;

export class NautilusVerificationError extends Error {
  readonly code: 'signature' | 'key' | 'stale' | 'intent' | 'pcr' | 'payload';
  constructor(code: NautilusVerificationError['code'], message: string) {
    super(message);
    this.name = 'NautilusVerificationError';
    this.code = code;
  }
}

export interface NautilusAttestedEnvelope<T = unknown> {
  intentScope: number;
  timestampMs: number;
  payload: T;
  enclavePublicKeyHex: string;
  signatureHex: string;
  pcr0Hex?: string;
  walrusBlobId?: string;
}

export interface VerifyNautilusOptions {
  now?: number;
  maxAgeMs?: number;
  futureSkewMs?: number;
  expectedPublicKeyHex?: string;
  expectedIntentScope?: number;
  expectedPcr0Hex?: string;
  /** When set, payload BCS is this exact byte string instead of canonical JSON. */
  payloadBytes?: Uint8Array;
}

export function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function fromHex(hex: string): Uint8Array {
  const t = hex.trim().toLowerCase().replace(/^0x/, '');
  if (!t || t.length % 2 !== 0 || !/^[0-9a-f]+$/.test(t)) {
    throw new NautilusVerificationError('payload', 'Expected even-length hex.');
  }
  const out = new Uint8Array(t.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(t.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function encodeBcsUleb128(value: number): Uint8Array {
  if (value < 0 || !Number.isInteger(value)) throw new Error('ULEB128 value must be a non-negative integer.');
  const bytes: number[] = [];
  let n = value;
  while (n >= 0x80) {
    bytes.push((n & 0x7f) | 0x80);
    n >>= 7;
  }
  bytes.push(n);
  return Uint8Array.from(bytes);
}

export function encodeBcsU64(value: number | bigint): Uint8Array {
  const n = BigInt(value);
  if (n < 0n || n > 0xffff_ffff_ffff_ffffn) throw new Error('u64 out of range.');
  const out = new Uint8Array(8);
  let rest = n;
  for (let i = 0; i < 8; i++) {
    out[i] = Number(rest & 0xffn);
    rest >>= 8n;
  }
  return out;
}

export function encodeBcsString(value: string): Uint8Array {
  const bytes = new TextEncoder().encode(value);
  return concatBytes(encodeBcsUleb128(bytes.length), bytes);
}

export function encodeBcsBytes(value: Uint8Array): Uint8Array {
  return concatBytes(encodeBcsUleb128(value.length), value);
}

export function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/**
 * Canonical BCS of `IntentMessage { intent: u8, timestamp_ms: u64, data: T }`
 * where `payloadBcs` is already the BCS encoding of T.
 */
export function encodeIntentMessage(intentScope: number, timestampMs: number | bigint, payloadBcs: Uint8Array): Uint8Array {
  if (!Number.isInteger(intentScope) || intentScope < 0 || intentScope > 255) {
    throw new NautilusVerificationError('intent', 'intent_scope must be a u8.');
  }
  return concatBytes(Uint8Array.of(intentScope), encodeBcsU64(timestampMs), payloadBcs);
}

/** Official weather-example SigningPayload BCS + IntentMessage (test_serde). */
export function encodeWeatherExampleIntent(location: string, temperature: number | bigint, timestampMs: number | bigint, intentScope = 0): Uint8Array {
  const payload = concatBytes(encodeBcsString(location), encodeBcsU64(temperature));
  return encodeIntentMessage(intentScope, timestampMs, payload);
}

export const NAUTILUS_OFFICIAL_WEATHER_VECTOR = {
  intentScope: 0,
  timestampMs: 1_744_038_900_000,
  location: 'San Francisco',
  temperature: 13,
  signingPayloadHex: '0020b1d110960100000d53616e204672616e636973636f0d00000000000000',
  enclavePublicKeyHex: 'ea4a6c63e29c520abef5507b132ec5f9954776aebebe7b92421eea691446d22c',
  signatureHex: 'fc1583d7db7a7a5d91f475ade340f02e7ec0a09e6f3a4b2786d99bca32bab9ffd6750f48db7b534e00c4d0d49ef0a3c8371c8f411ce80fae2041fe76d5754403',
} as const;

/** Canonical JSON (sorted keys, no whitespace) used as T = vector<u8> for our snapshots. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortValue(value));
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value && typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(rec).sort()) out[key] = sortValue(rec[key]);
    return out;
  }
  return value;
}

export function payloadToBcs(payload: unknown, payloadBytes?: Uint8Array): Uint8Array {
  if (payloadBytes) return payloadBytes;
  if (payload instanceof Uint8Array) return encodeBcsBytes(payload);
  return encodeBcsBytes(new TextEncoder().encode(canonicalJson(payload)));
}

export function signingBytesForEnvelope<T>(
  envelope: Pick<NautilusAttestedEnvelope<T>, 'intentScope' | 'timestampMs' | 'payload'>,
  payloadBytes?: Uint8Array,
): Uint8Array {
  return encodeIntentMessage(envelope.intentScope, envelope.timestampMs, payloadToBcs(envelope.payload, payloadBytes));
}

export interface NautilusKeypair {
  secretKey: Uint8Array;
  publicKey: Uint8Array;
}

export function generateNautilusKeypair(secretKey?: Uint8Array): NautilusKeypair {
  const secret = secretKey ?? ed25519.utils.randomSecretKey();
  return { secretKey: secret, publicKey: ed25519.getPublicKey(secret) };
}

export function signNautilusEnvelope<T>(
  payload: T,
  secretKey: Uint8Array,
  opts?: {
    intentScope?: number;
    timestampMs?: number;
    pcr0Hex?: string;
    walrusBlobId?: string;
    payloadBytes?: Uint8Array;
  },
): NautilusAttestedEnvelope<T> {
  const intentScope = opts?.intentScope ?? NAUTILUS_INTENT_SCOPE.ProcessData;
  const timestampMs = opts?.timestampMs ?? Date.now();
  const publicKey = ed25519.getPublicKey(secretKey);
  const envelope: NautilusAttestedEnvelope<T> = {
    intentScope,
    timestampMs,
    payload,
    enclavePublicKeyHex: toHex(publicKey),
    signatureHex: '',
    pcr0Hex: opts?.pcr0Hex,
    walrusBlobId: opts?.walrusBlobId,
  };
  const message = signingBytesForEnvelope(envelope, opts?.payloadBytes);
  envelope.signatureHex = toHex(ed25519.sign(message, secretKey));
  return envelope;
}

export function verifyNautilusEnvelope<T>(
  envelope: NautilusAttestedEnvelope<T>,
  opts: VerifyNautilusOptions = {},
): { ok: true; signingBytes: Uint8Array } {
  const now = opts.now ?? Date.now();
  const maxAge = opts.maxAgeMs ?? NAUTILUS_DEFAULT_MAX_AGE_MS;
  const skew = opts.futureSkewMs ?? NAUTILUS_DEFAULT_FUTURE_SKEW_MS;
  if (!Number.isFinite(envelope.timestampMs)) {
    throw new NautilusVerificationError('stale', 'Nautilus envelope is missing timestamp_ms.');
  }
  if (envelope.timestampMs + maxAge < now) {
    throw new NautilusVerificationError('stale', 'Nautilus envelope timestamp_ms is too old.');
  }
  if (envelope.timestampMs > now + skew) {
    throw new NautilusVerificationError('stale', 'Nautilus envelope timestamp_ms is in the future.');
  }
  if (opts.expectedIntentScope != null && envelope.intentScope !== opts.expectedIntentScope) {
    throw new NautilusVerificationError('intent', 'Nautilus intent_scope does not match the expected scope.');
  }
  if (opts.expectedPublicKeyHex) {
    if (normalizeHex(envelope.enclavePublicKeyHex) !== normalizeHex(opts.expectedPublicKeyHex)) {
      throw new NautilusVerificationError('key', 'Nautilus enclave public key does not match the expected key.');
    }
  }
  if (opts.expectedPcr0Hex && envelope.pcr0Hex) {
    if (normalizeHex(envelope.pcr0Hex) !== normalizeHex(opts.expectedPcr0Hex)) {
      throw new NautilusVerificationError('pcr', 'Nautilus PCR0 does not match the expected measurement.');
    }
  }
  const signingBytes = signingBytesForEnvelope(envelope, opts.payloadBytes);
  const signature = fromHex(envelope.signatureHex);
  const publicKey = fromHex(envelope.enclavePublicKeyHex);
  if (publicKey.length !== 32) throw new NautilusVerificationError('key', 'Nautilus enclave public key must be 32 bytes.');
  if (signature.length !== 64) throw new NautilusVerificationError('signature', 'Nautilus signature must be 64 bytes.');
  const valid = ed25519.verify(signature, signingBytes, publicKey, { zip215: false });
  if (!valid) {
    throw new NautilusVerificationError('signature', 'Nautilus Ed25519 signature is invalid.');
  }
  return { ok: true, signingBytes };
}

function normalizeHex(value: string): string {
  return value.trim().toLowerCase().replace(/^0x/, '');
}

export function parseEnclaveSecretKey(value: string): Uint8Array {
  const t = value.trim();
  if (t.startsWith('suiprivkey')) {
    throw new Error('Pass a 32-byte hex Nautilus enclave secret, not a Sui bech32 key, to this helper.');
  }
  const bytes = fromHex(t);
  if (bytes.length !== 32) throw new Error('Nautilus enclave secret must be 32 bytes.');
  return bytes;
}
