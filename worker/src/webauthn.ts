/**
 * Minimal WebAuthn (packed / none attestation) parser and verifier.
 * Challenges are minted and consumed by auth-session.ts; this module only
 * checks clientDataJSON, authenticator data, and the assertion signature.
 */
import { sha256 } from '@noble/hashes/sha2.js';
import { base64UrlToBytes, bytesToBase64Url, bytesToHex } from '../../src/shared/encoding';

export class WebAuthnError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
    this.name = 'WebAuthnError';
  }
}

export interface ParsedClientData {
  type: string;
  challenge: string;
  origin: string;
  raw: Uint8Array;
}

export interface CosePublicKey {
  alg: number;
  kty: number;
  /** Uncompressed P-256 point (0x04||x||y) or empty for RSA. */
  uncompressed?: Uint8Array;
  jwk: JsonWebKey;
}

export interface ParsedAuthenticatorData {
  rpIdHash: Uint8Array;
  flags: number;
  signCount: number;
  userPresent: boolean;
  userVerified: boolean;
  attested: boolean;
  credentialId?: Uint8Array;
  publicKey?: CosePublicKey;
}

export function decodeCbor(data: Uint8Array): unknown {
  const cursor = { i: 0, d: data };
  const value = readCbor(cursor);
  return value;
}

function readCbor(c: { i: number; d: Uint8Array }): unknown {
  if (c.i >= c.d.length) throw new WebAuthnError('Truncated CBOR.');
  const ib = c.d[c.i++]!;
  const major = ib >> 5;
  const addl = ib & 31;
  const n = readLength(c, addl);
  switch (major) {
    case 0:
      return n;
    case 1:
      return -1 - n;
    case 2:
      return readExact(c, n);
    case 3:
      return new TextDecoder().decode(readExact(c, n));
    case 4: {
      const arr: unknown[] = [];
      for (let i = 0; i < n; i++) arr.push(readCbor(c));
      return arr;
    }
    case 5: {
      const map = new Map<unknown, unknown>();
      for (let i = 0; i < n; i++) map.set(readCbor(c), readCbor(c));
      return map;
    }
    case 6:
      return readCbor(c);
    case 7:
      if (addl === 20) return false;
      if (addl === 21) return true;
      if (addl === 22) return null;
      if (addl === 23) return undefined;
      throw new WebAuthnError('Unsupported CBOR simple value.');
    default:
      throw new WebAuthnError('Unsupported CBOR major type.');
  }
}

function readLength(c: { i: number; d: Uint8Array }, addl: number): number {
  if (addl < 24) return addl;
  let bytes = 0;
  if (addl === 24) bytes = 1;
  else if (addl === 25) bytes = 2;
  else if (addl === 26) bytes = 4;
  else if (addl === 27) bytes = 8;
  else throw new WebAuthnError('Indefinite-length CBOR is not supported.');
  let n = 0;
  for (let i = 0; i < bytes; i++) {
    if (c.i >= c.d.length) throw new WebAuthnError('Truncated CBOR length.');
    const next = c.d[c.i++]!;
    if (bytes === 8 && i === 0 && next !== 0) {
      throw new WebAuthnError('CBOR length exceeds safe integer range.');
    }
    n = n * 256 + next;
  }
  return n;
}

function readExact(c: { i: number; d: Uint8Array }, n: number): Uint8Array {
  if (n < 0 || c.i + n > c.d.length) throw new WebAuthnError('Truncated CBOR bytes.');
  const slice = c.d.slice(c.i, c.i + n);
  c.i += n;
  return slice;
}

export function encodeCbor(value: unknown): Uint8Array {
  const out: number[] = [];
  writeCbor(out, value);
  return Uint8Array.from(out);
}

function writeCbor(out: number[], value: unknown): void {
  if (value === false) { out.push(0xf4); return; }
  if (value === true) { out.push(0xf5); return; }
  if (value === null) { out.push(0xf6); return; }
  if (typeof value === 'number') {
    if (!Number.isInteger(value)) throw new WebAuthnError('CBOR floats are not supported.');
    if (value >= 0) writeType(out, 0, value);
    else writeType(out, 1, -1 - value);
    return;
  }
  if (value instanceof Uint8Array) {
    writeType(out, 2, value.length);
    out.push(...value);
    return;
  }
  if (typeof value === 'string') {
    const bytes = new TextEncoder().encode(value);
    writeType(out, 3, bytes.length);
    out.push(...bytes);
    return;
  }
  if (Array.isArray(value)) {
    writeType(out, 4, value.length);
    for (const item of value) writeCbor(out, item);
    return;
  }
  if (value instanceof Map) {
    writeType(out, 5, value.size);
    for (const [k, v] of value) {
      writeCbor(out, k);
      writeCbor(out, v);
    }
    return;
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    writeType(out, 5, entries.length);
    for (const [k, v] of entries) {
      writeCbor(out, k);
      writeCbor(out, v);
    }
    return;
  }
  throw new WebAuthnError('Unsupported CBOR value.');
}

function writeType(out: number[], major: number, n: number): void {
  if (n < 24) out.push((major << 5) | n);
  else if (n < 256) out.push((major << 5) | 24, n);
  else if (n < 65536) out.push((major << 5) | 25, (n >> 8) & 0xff, n & 0xff);
  else if (n <= 0xffffffff) {
    out.push((major << 5) | 26, (n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff);
  } else {
    throw new WebAuthnError('CBOR length too large.');
  }
}

function mapGet(map: Map<unknown, unknown>, ...keys: unknown[]): unknown {
  for (const key of keys) {
    if (map.has(key)) return map.get(key);
  }
  return undefined;
}

export function parseClientDataJSON(raw: Uint8Array, expectedType: 'webauthn.create' | 'webauthn.get', expectedChallenge: Uint8Array, expectedOrigin: string): ParsedClientData {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(new TextDecoder().decode(raw)) as Record<string, unknown>;
  } catch {
    throw new WebAuthnError('clientDataJSON is not valid JSON.');
  }
  const type = String(parsed.type ?? '');
  const challenge = String(parsed.challenge ?? '');
  const origin = String(parsed.origin ?? '');
  if (type !== expectedType) throw new WebAuthnError(`Unexpected WebAuthn client data type: ${type}.`);
  let presented: Uint8Array;
  try {
    presented = base64UrlToBytes(challenge);
  } catch {
    throw new WebAuthnError('WebAuthn challenge is not valid base64url.');
  }
  if (presented.length !== expectedChallenge.length || !timingSafeEqual(presented, expectedChallenge)) {
    throw new WebAuthnError('WebAuthn challenge does not match the minted nonce.');
  }
  if (normalizeOrigin(origin) !== normalizeOrigin(expectedOrigin)) {
    throw new WebAuthnError('WebAuthn origin does not match this page.');
  }
  return { type, challenge, origin, raw };
}

function normalizeOrigin(value: string): string {
  try {
    return new URL(value).origin;
  } catch {
    throw new WebAuthnError('Invalid WebAuthn origin.');
  }
}

export function parseAuthenticatorData(data: Uint8Array): ParsedAuthenticatorData {
  if (data.length < 37) throw new WebAuthnError('authenticatorData is too short.');
  const rpIdHash = data.slice(0, 32);
  const flags = data[32]!;
  const signCount = new DataView(data.buffer, data.byteOffset + 33, 4).getUint32(0);
  const userPresent = Boolean(flags & 0x01);
  const userVerified = Boolean(flags & 0x04);
  const attested = Boolean(flags & 0x40);
  const parsed: ParsedAuthenticatorData = { rpIdHash, flags, signCount, userPresent, userVerified, attested };
  if (!attested) return parsed;
  if (data.length < 55) throw new WebAuthnError('Attested credential data is truncated.');
  const credIdLen = new DataView(data.buffer, data.byteOffset + 53, 2).getUint16(0);
  const credStart = 55;
  const credEnd = credStart + credIdLen;
  if (data.length < credEnd + 1) throw new WebAuthnError('Attested credential id is truncated.');
  parsed.credentialId = data.slice(credStart, credEnd);
  parsed.publicKey = parseCoseKey(data.slice(credEnd));
  return parsed;
}

export function parseCoseKey(bytes: Uint8Array): CosePublicKey {
  const decoded = decodeCbor(bytes);
  if (!(decoded instanceof Map)) throw new WebAuthnError('COSE key is not a CBOR map.');
  const kty = Number(mapGet(decoded, 1));
  const alg = Number(mapGet(decoded, 3));
  if (kty === 2 && (alg === -7 || Number.isFinite(alg))) {
    const x = mapGet(decoded, -2);
    const y = mapGet(decoded, -3);
    if (!(x instanceof Uint8Array) || !(y instanceof Uint8Array) || x.length !== 32 || y.length !== 32) {
      throw new WebAuthnError('ES256 COSE key is missing x or y.');
    }
    const uncompressed = new Uint8Array(65);
    uncompressed[0] = 0x04;
    uncompressed.set(x, 1);
    uncompressed.set(y, 33);
    return {
      alg: -7,
      kty,
      uncompressed,
      jwk: {
        kty: 'EC',
        crv: 'P-256',
        x: bytesToBase64Url(x),
        y: bytesToBase64Url(y),
      },
    };
  }
  if (kty === 3 && (alg === -257 || Number.isFinite(alg))) {
    const n = mapGet(decoded, -1);
    const e = mapGet(decoded, -2);
    if (!(n instanceof Uint8Array) || !(e instanceof Uint8Array)) {
      throw new WebAuthnError('RS256 COSE key is missing n or e.');
    }
    return {
      alg: -257,
      kty,
      jwk: {
        kty: 'RSA',
        n: bytesToBase64Url(n),
        e: bytesToBase64Url(e),
        alg: 'RS256',
      },
    };
  }
  throw new WebAuthnError(`Unsupported COSE key (kty=${kty}, alg=${alg}).`);
}

export function encodeCoseEs256(uncompressed: Uint8Array): Uint8Array {
  if (uncompressed.length !== 65 || uncompressed[0] !== 0x04) {
    throw new WebAuthnError('Expected an uncompressed P-256 public key.');
  }
  const map = new Map<unknown, unknown>([
    [1, 2],
    [3, -7],
    [-1, 1],
    [-2, uncompressed.slice(1, 33)],
    [-3, uncompressed.slice(33)],
  ]);
  return encodeCbor(map);
}

export function rpIdHash(rpId: string): Uint8Array {
  return sha256(new TextEncoder().encode(rpId));
}

export function assertRpId(authData: ParsedAuthenticatorData, rpId: string): void {
  const expected = rpIdHash(rpId);
  if (!timingSafeEqual(authData.rpIdHash, expected)) {
    throw new WebAuthnError('WebAuthn rpId hash does not match this host.');
  }
  if (!authData.userPresent) throw new WebAuthnError('WebAuthn user presence bit was not set.');
  if (!authData.userVerified) throw new WebAuthnError('WebAuthn user verification is required.');
}

export function parseAttestationObject(bytes: Uint8Array): { fmt: string; authData: Uint8Array } {
  const decoded = decodeCbor(bytes);
  if (!(decoded instanceof Map)) throw new WebAuthnError('attestationObject is not a CBOR map.');
  const fmt = String(mapGet(decoded, 'fmt') ?? '');
  const authData = mapGet(decoded, 'authData');
  if (!(authData instanceof Uint8Array)) throw new WebAuthnError('attestationObject is missing authData.');
  return { fmt, authData };
}

export async function verifyAssertionSignature(
  publicKey: CosePublicKey,
  authenticatorData: Uint8Array,
  clientDataJSON: Uint8Array,
  signature: Uint8Array,
): Promise<void> {
  const digest = sha256(clientDataJSON);
  const signed = new Uint8Array(authenticatorData.length + digest.length);
  signed.set(authenticatorData, 0);
  signed.set(digest, authenticatorData.length);
  const ok = await cryptoVerify(publicKey, signature, signed);
  if (!ok) throw new WebAuthnError('WebAuthn assertion signature is invalid.');
}

async function cryptoVerify(publicKey: CosePublicKey, signature: Uint8Array, data: Uint8Array): Promise<boolean> {
  if (publicKey.alg === -7) {
    const key = await crypto.subtle.importKey(
      'jwk',
      publicKey.jwk,
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify'],
    );
    return crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, signatureToRaw(signature), data);
  }
  if (publicKey.alg === -257) {
    const key = await crypto.subtle.importKey(
      'jwk',
      publicKey.jwk,
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['verify'],
    );
    return crypto.subtle.verify({ name: 'RSASSA-PKCS1-v1_5' }, key, signature, data);
  }
  throw new WebAuthnError('Unsupported WebAuthn algorithm.');
}

/** Accept raw r||s (64) or DER-encoded ECDSA signatures. */
function signatureToRaw(signature: Uint8Array): Uint8Array {
  if (signature.length === 64) return signature;
  // DER: 0x30 len 0x02 rlen r 0x02 slen s
  if (signature[0] !== 0x30) throw new WebAuthnError('WebAuthn ECDSA signature is not raw or DER.');
  let i = 2;
  if (signature[i] !== 0x02) throw new WebAuthnError('Malformed DER signature.');
  const rLen = signature[i + 1]!;
  i += 2;
  const r = stripLeadingZeros(signature.slice(i, i + rLen), 32);
  i += rLen;
  if (signature[i] !== 0x02) throw new WebAuthnError('Malformed DER signature.');
  const sLen = signature[i + 1]!;
  i += 2;
  const s = stripLeadingZeros(signature.slice(i, i + sLen), 32);
  const out = new Uint8Array(64);
  out.set(r, 32 - r.length);
  out.set(s, 64 - s.length);
  return out;
}

function stripLeadingZeros(bytes: Uint8Array, max: number): Uint8Array {
  let start = 0;
  while (start < bytes.length - 1 && bytes[start] === 0) start++;
  const sliced = bytes.slice(start);
  if (sliced.length > max) throw new WebAuthnError('ECDSA integer is too large.');
  return new Uint8Array(sliced);
}

export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

export function publicKeyToJson(key: CosePublicKey): { alg: number; jwk: JsonWebKey } {
  return { alg: key.alg, jwk: key.jwk };
}

export function publicKeyFromJson(json: { alg: number; jwk: JsonWebKey }): CosePublicKey {
  return { alg: json.alg, kty: json.alg === -257 ? 3 : 2, jwk: json.jwk };
}

export function credentialIdToString(id: Uint8Array): string {
  return bytesToBase64Url(id);
}

export function digestHex(bytes: Uint8Array): string {
  return bytesToHex(sha256(bytes));
}
