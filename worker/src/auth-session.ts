/**
 * Standalone Atlas sign-in: one-time challenges, WebAuthn / SIWE / Solana /
 * WaaP verification, and HttpOnly session cookies.
 *
 * Nothing here auto-signs a transaction. Nonces are single-use and short-lived.
 * The session token lives only in an HttpOnly Secure SameSite cookie; the
 * Worker stores a sha256 hash of it, never the raw token in a client-visible body.
 */
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { ed25519 } from '@noble/curves/ed25519.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { verifyPersonalMessageSignature } from '@mysten/sui/verify';
import {
  AUTH_CHALLENGE_TTL_MS,
  AUTH_SESSION_COOKIE,
  AUTH_SESSION_TTL_MS,
  buildSiweMessage,
  buildWalletSignInMessage,
  isoTimestamp,
  normalizeEvmAddress,
  parseCookieHeader,
  type AuthChallengePurpose,
  type StandaloneAuthMethod,
} from '../../src/shared/standalone-auth';
import { base64UrlToBytes, bytesToBase64Url, bytesToHex, hexToBytes } from '../../src/shared/encoding';
import { solanaPublicKeyBytes } from '../../src/shared/ens';
import {
  WebAuthnError,
  assertRpId,
  credentialIdToString,
  parseAttestationObject,
  parseAuthenticatorData,
  parseClientDataJSON,
  publicKeyFromJson,
  publicKeyToJson,
  timingSafeEqual,
  verifyAssertionSignature,
  type CosePublicKey,
} from './webauthn';

export class AuthSessionError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
    this.name = 'AuthSessionError';
  }
}

export interface AuthStore {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expiration?: number; expirationTtl?: number }): Promise<void>;
  delete?(key: string): Promise<void>;
}

export interface AuthEnv {
  AGENT_STORE?: AuthStore;
}

export interface AuthChallengeRecord {
  id: string;
  purpose: AuthChallengePurpose;
  challengeHex: string;
  rpId: string;
  origin: string;
  address?: string;
  message?: string;
  issuedAt: string;
  expiresAt: number;
  createdAt: number;
  consumed?: boolean;
}

export interface StoredPasskey {
  credentialId: string;
  publicKey: { alg: number; jwk: JsonWebKey };
  signCount: number;
  createdAt: number;
}

export interface AuthSessionRecord {
  method: StandaloneAuthMethod;
  address: string;
  credentialId?: string;
  label?: string;
  createdAt: number;
  expiresAt: number;
}

const CHALLENGE_PREFIX = 'auth:challenge:';
const SESSION_PREFIX = 'auth:session:';
const PASSKEY_PREFIX = 'auth:passkey:';

const memoryStore = createMemoryAuthStore();
let testStore: AuthStore | undefined;

export function setAuthStoreForTests(store?: AuthStore): void {
  testStore = store;
}

export function resetAuthStore(): void {
  testStore = undefined;
  memoryStore.clear();
}

function getStore(env?: AuthEnv | null): AuthStore {
  return testStore ?? env?.AGENT_STORE ?? memoryStore;
}

function createMemoryAuthStore(): AuthStore & { clear(): void } {
  const map = new Map<string, { value: string; expiration?: number }>();
  const expired = (row: { expiration?: number }): boolean =>
    row.expiration != null && Math.floor(Date.now() / 1000) >= row.expiration;
  return {
    async get(key) {
      const row = map.get(key);
      if (!row) return null;
      if (expired(row)) {
        map.delete(key);
        return null;
      }
      return row.value;
    },
    async put(key, value, options) {
      let expiration = options?.expiration;
      if (options?.expirationTtl != null) {
        expiration = Math.floor(Date.now() / 1000) + options.expirationTtl;
      }
      map.set(key, { value, expiration });
    },
    async delete(key) {
      map.delete(key);
    },
    clear() {
      map.clear();
    },
  };
}

function kvTtl(expiresAt: number, now = Date.now()): { expirationTtl: number } {
  const ttl = Math.max(60, Math.ceil((expiresAt - now) / 1000));
  return { expirationTtl: ttl };
}

export function expectedRpId(request: Request): { rpId: string; origin: string } {
  const url = new URL(request.url);
  return { rpId: url.hostname, origin: url.origin };
}

export async function mintChallenge(
  env: AuthEnv | undefined,
  input: {
    purpose: AuthChallengePurpose;
    rpId: string;
    origin: string;
    address?: string;
    chainId?: number | string;
    now?: number;
  },
): Promise<{ challenge: AuthChallengeRecord; challengeB64: string; message?: string }> {
  const now = input.now ?? Date.now();
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const id = bytesToHex(bytes);
  const issuedAt = isoTimestamp(now);
  const expiresAt = now + AUTH_CHALLENGE_TTL_MS;
  const record: AuthChallengeRecord = {
    id,
    purpose: input.purpose,
    challengeHex: id,
    rpId: input.rpId,
    origin: input.origin,
    address: input.address,
    issuedAt,
    expiresAt,
    createdAt: now,
  };
  if (input.purpose === 'siwe' || input.purpose === 'waap') {
    if (!input.address) throw new AuthSessionError('An address is required to mint a sign-in message.');
    const looksEvm = /^0x[0-9a-fA-F]{40}$/.test(input.address.trim());
    const messageInput = {
      domain: input.rpId,
      origin: input.origin,
      address: input.address.trim(),
      nonce: id,
      issuedAt,
      expirationTime: isoTimestamp(expiresAt),
      chainId: input.chainId,
    };
    record.message = looksEvm || input.purpose === 'siwe'
      ? buildSiweMessage(messageInput)
      : buildWalletSignInMessage(messageInput, 'WaaP / Sui wallet');
  } else if (input.purpose === 'solana') {
    if (!input.address) throw new AuthSessionError('A Solana address is required to mint a sign-in message.');
    record.message = buildWalletSignInMessage({
      domain: input.rpId,
      origin: input.origin,
      address: input.address.trim(),
      nonce: id,
      issuedAt,
      expirationTime: isoTimestamp(expiresAt),
    }, 'Brave Solana wallet');
  }
  await getStore(env).put(CHALLENGE_PREFIX + id, JSON.stringify(record), kvTtl(expiresAt, now));
  return { challenge: record, challengeB64: bytesToBase64Url(bytes), message: record.message };
}

async function loadChallenge(env: AuthEnv | undefined, id: string): Promise<AuthChallengeRecord | null> {
  if (!/^[0-9a-f]{64}$/i.test(id.trim())) return null;
  const raw = await getStore(env).get(CHALLENGE_PREFIX + id.trim().toLowerCase());
  if (!raw) return null;
  try {
    return JSON.parse(raw) as AuthChallengeRecord;
  } catch {
    return null;
  }
}

export async function consumeChallenge(
  env: AuthEnv | undefined,
  id: string,
  purpose: AuthChallengePurpose | AuthChallengePurpose[],
  now = Date.now(),
): Promise<AuthChallengeRecord> {
  const record = await loadChallenge(env, id);
  if (!record) throw new AuthSessionError('Unknown or expired sign-in nonce. Request a new challenge.', 400);
  if (record.consumed) throw new AuthSessionError('This sign-in nonce was already used.', 409);
  if (now > record.expiresAt) throw new AuthSessionError('This sign-in nonce has expired. Request a new challenge.', 400);
  const allowed = Array.isArray(purpose) ? purpose : [purpose];
  if (!allowed.includes(record.purpose) && record.purpose !== 'session') {
    throw new AuthSessionError('This sign-in nonce was minted for a different method.', 400);
  }
  const used: AuthChallengeRecord = { ...record, consumed: true };
  await getStore(env).put(CHALLENGE_PREFIX + record.id, JSON.stringify(used), kvTtl(record.expiresAt, now));
  return record;
}

async function issueSession(
  env: AuthEnv | undefined,
  session: Omit<AuthSessionRecord, 'createdAt' | 'expiresAt'>,
  now = Date.now(),
): Promise<{ token: string; record: AuthSessionRecord }> {
  const tokenBytes = new Uint8Array(32);
  crypto.getRandomValues(tokenBytes);
  const token = bytesToHex(tokenBytes);
  const record: AuthSessionRecord = {
    ...session,
    createdAt: now,
    expiresAt: now + AUTH_SESSION_TTL_MS,
  };
  await getStore(env).put(SESSION_PREFIX + bytesToHex(sha256(tokenBytes)), JSON.stringify(record), kvTtl(record.expiresAt, now));
  return { token, record };
}

export async function readSession(request: Request, env?: AuthEnv | null): Promise<AuthSessionRecord | null> {
  const cookies = parseCookieHeader(request.headers.get('cookie'));
  const token = cookies[AUTH_SESSION_COOKIE];
  if (!token || !/^[0-9a-f]{64}$/i.test(token)) return null;
  const raw = await getStore(env ?? undefined).get(SESSION_PREFIX + bytesToHex(sha256(hexToBytes(token))));
  if (!raw) return null;
  try {
    const record = JSON.parse(raw) as AuthSessionRecord;
    if (Date.now() > record.expiresAt) return null;
    return record;
  } catch {
    return null;
  }
}

export async function destroySession(request: Request, env?: AuthEnv | null): Promise<void> {
  const cookies = parseCookieHeader(request.headers.get('cookie'));
  const token = cookies[AUTH_SESSION_COOKIE];
  if (!token || !/^[0-9a-f]{64}$/i.test(token)) return;
  await getStore(env ?? undefined).delete?.(SESSION_PREFIX + bytesToHex(sha256(hexToBytes(token))));
}

function sessionCookie(token: string, request: Request, maxAgeSec: number): string {
  const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : '';
  return `${AUTH_SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${secure}`;
}

function clearSessionCookie(request: Request): string {
  const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : '';
  return `${AUTH_SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`;
}

function publicSession(record: AuthSessionRecord): Record<string, unknown> {
  return {
    ok: true,
    signedIn: true,
    method: record.method,
    address: record.address,
    credentialId: record.credentialId,
    label: record.label,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
  };
}

function sessionHeaders(base: Headers, request: Request, token?: string): Headers {
  const headers = new Headers(base);
  headers.set('content-type', 'application/json; charset=utf-8');
  headers.set('cache-control', 'no-store');
  if (token) {
    headers.append('set-cookie', sessionCookie(token, request, Math.floor(AUTH_SESSION_TTL_MS / 1000)));
  }
  return headers;
}

function json(data: unknown, status: number, headers: Headers): Response {
  const next = new Headers(headers);
  next.set('content-type', 'application/json; charset=utf-8');
  next.set('cache-control', 'no-store');
  return new Response(JSON.stringify(data), { status, headers: next });
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

async function readJson(request: Request): Promise<Record<string, unknown>> {
  try {
    return asRecord(await request.json());
  } catch {
    throw new AuthSessionError('Invalid JSON body.');
  }
}

export function recoverEvmAddress(message: string, signature: string): string {
  const hash = ethPersonalHash(message);
  const sig = parseEthSignature(signature);
  const pub = secp256k1.recoverPublicKey(sig, hash, { prehash: false });
  return evmAddressFromPublicKey(pub);
}

export function ethPersonalHash(message: string | Uint8Array): Uint8Array {
  const bytes = typeof message === 'string' ? new TextEncoder().encode(message) : message;
  const prefix = new TextEncoder().encode(`\x19Ethereum Signed Message:\n${bytes.length}`);
  const out = new Uint8Array(prefix.length + bytes.length);
  out.set(prefix);
  out.set(bytes, prefix.length);
  return keccak_256(out);
}

function parseEthSignature(signature: string): Uint8Array {
  const raw = signature.trim().startsWith('0x') || /^[0-9a-fA-F]+$/.test(signature.trim())
    ? hexToBytes(signature.trim())
    : base64UrlToBytes(signature.trim());
  if (raw.length !== 65) throw new AuthSessionError('Ethereum signature must be 65 bytes.');
  const last = raw[64]!;
  const first = raw[0]!;
  const toRecovered = (recId: number, rs: Uint8Array): Uint8Array => {
    if (recId !== 0 && recId !== 1) throw new AuthSessionError('Ethereum signature recovery id is invalid.');
    const out = new Uint8Array(65);
    out[0] = recId;
    out.set(rs, 1);
    return out;
  };
  if (last === 27 || last === 28) return toRecovered(last - 27, raw.slice(0, 64));
  if (last >= 35) return toRecovered((last - 35) % 2, raw.slice(0, 64));
  if (last === 0 || last === 1) return toRecovered(last, raw.slice(0, 64));
  if (first === 0 || first === 1) return raw;
  throw new AuthSessionError('Could not parse the Ethereum signature.');
}

function evmAddressFromPublicKey(pub: Uint8Array): string {
  const uncompressed = pub.length === 33 ? secp256k1.Point.fromBytes(pub).toBytes(false) : pub;
  if (uncompressed.length !== 65 || uncompressed[0] !== 0x04) {
    throw new AuthSessionError('Recovered an invalid secp256k1 public key.');
  }
  const hash = keccak_256(uncompressed.slice(1));
  return normalizeEvmAddress(`0x${bytesToHex(hash.slice(12))}`);
}

export function verifySolanaSignature(address: string, message: string, signature: string): void {
  const pub = solanaPublicKeyBytes(address);
  const sig = parseFlexibleBytes(signature);
  if (sig.length !== 64) throw new AuthSessionError('Solana signature must be 64 bytes.');
  const ok = ed25519.verify(sig, new TextEncoder().encode(message), pub);
  if (!ok) throw new AuthSessionError('Solana sign-in signature is invalid.');
}

function parseFlexibleBytes(value: string): Uint8Array {
  const trimmed = value.trim();
  if (trimmed.startsWith('0x') || /^[0-9a-fA-F]+$/.test(trimmed)) return hexToBytes(trimmed);
  try {
    return base64UrlToBytes(trimmed);
  } catch {
    throw new AuthSessionError('Signature is not valid hex or base64url.');
  }
}

function parseB64Field(value: unknown, label: string): Uint8Array {
  const text = str(value);
  if (!text) throw new AuthSessionError(`Missing ${label}.`);
  try {
    return base64UrlToBytes(text);
  } catch {
    throw new AuthSessionError(`${label} is not valid base64url.`);
  }
}

async function savePasskey(env: AuthEnv | undefined, credentialId: string, publicKey: CosePublicKey, signCount: number, now = Date.now()): Promise<void> {
  const record: StoredPasskey = {
    credentialId,
    publicKey: publicKeyToJson(publicKey),
    signCount,
    createdAt: now,
  };
  await getStore(env).put(PASSKEY_PREFIX + credentialId, JSON.stringify(record), { expirationTtl: 365 * 24 * 60 * 60 });
}

async function loadPasskey(env: AuthEnv | undefined, credentialId: string): Promise<StoredPasskey | null> {
  const raw = await getStore(env).get(PASSKEY_PREFIX + credentialId);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as StoredPasskey;
  } catch {
    return null;
  }
}

function passkeyOptions(challenge: { challengeB64: string; challenge: AuthChallengeRecord }, mode: 'create' | 'assert') {
  const rp = { name: 'Brave Shield Agents', id: challenge.challenge.rpId };
  if (mode === 'create') {
    return {
      ok: true,
      challengeId: challenge.challenge.id,
      rpId: challenge.challenge.rpId,
      publicKey: {
        rp,
        user: {
          id: challenge.challengeB64,
          name: 'atlas-user',
          displayName: 'Brave Shield Agents',
        },
        challenge: challenge.challengeB64,
        pubKeyCredParams: [
          { type: 'public-key', alg: -7 },
          { type: 'public-key', alg: -257 },
        ],
        timeout: 60_000,
        attestation: 'none',
        authenticatorSelection: {
          authenticatorAttachment: 'platform',
          residentKey: 'preferred',
          requireResidentKey: false,
          userVerification: 'required',
        },
      },
    };
  }
  return {
    ok: true,
    challengeId: challenge.challenge.id,
    rpId: challenge.challenge.rpId,
    publicKey: {
      rpId: challenge.challenge.rpId,
      challenge: challenge.challengeB64,
      timeout: 60_000,
      userVerification: 'required',
    },
  };
}

async function verifyPasskey(env: AuthEnv | undefined, body: Record<string, unknown>, request: Request, now = Date.now()): Promise<{ token: string; record: AuthSessionRecord }> {
  const challengeId = str(body.challengeId) ?? '';
  const response = asRecord(body.response);
  const expected = expectedRpId(request);
  if (response.attestationObject) {
    const minted = await consumeChallenge(env, challengeId, ['passkey-create', 'session'], now);
    if (minted.rpId !== expected.rpId || minted.origin !== expected.origin) {
      throw new AuthSessionError('This sign-in nonce was minted for a different origin.');
    }
    const clientDataJSON = parseB64Field(response.clientDataJSON, 'clientDataJSON');
    parseClientDataJSON(clientDataJSON, 'webauthn.create', hexToBytes(minted.challengeHex), expected.origin);
    const attestation = parseAttestationObject(parseB64Field(response.attestationObject, 'attestationObject'));
    const authData = parseAuthenticatorData(attestation.authData);
    assertRpId(authData, expected.rpId);
    if (!authData.credentialId || !authData.publicKey) {
      throw new AuthSessionError('Passkey registration did not return a credential public key.');
    }
    const credentialId = credentialIdToString(authData.credentialId);
    await savePasskey(env, credentialId, authData.publicKey, authData.signCount, now);
    return issueSession(env, {
      method: 'passkey',
      address: `passkey:${credentialId.slice(0, 16)}`,
      credentialId,
      label: 'Passkey',
    }, now);
  }
  const minted = await consumeChallenge(env, challengeId, ['passkey-assert', 'session'], now);
  if (minted.rpId !== expected.rpId || minted.origin !== expected.origin) {
    throw new AuthSessionError('This sign-in nonce was minted for a different origin.');
  }
  const clientDataJSON = parseB64Field(response.clientDataJSON, 'clientDataJSON');
  parseClientDataJSON(clientDataJSON, 'webauthn.get', hexToBytes(minted.challengeHex), expected.origin);
  const authenticatorData = parseB64Field(response.authenticatorData, 'authenticatorData');
  const signature = parseB64Field(response.signature, 'signature');
  const rawId = parseB64Field(body.rawId ?? body.id, 'credential id');
  const credentialId = credentialIdToString(rawId);
  const stored = await loadPasskey(env, credentialId);
  if (!stored) throw new AuthSessionError('Unknown passkey. Create a passkey on this site first.', 404);
  const authData = parseAuthenticatorData(authenticatorData);
  assertRpId(authData, expected.rpId);
  if (stored.signCount > 0 && authData.signCount > 0 && authData.signCount <= stored.signCount) {
    throw new AuthSessionError('Passkey signature counter did not advance.');
  }
  await verifyAssertionSignature(publicKeyFromJson(stored.publicKey), authenticatorData, clientDataJSON, signature);
  await savePasskey(env, credentialId, publicKeyFromJson(stored.publicKey), authData.signCount, stored.createdAt);
  return issueSession(env, {
    method: 'passkey',
    address: `passkey:${credentialId.slice(0, 16)}`,
    credentialId,
    label: 'Passkey',
  }, now);
}

function assertBoundAddress(record: AuthChallengeRecord, address: string, kind: 'evm' | 'solana' | 'sui'): void {
  if (!record.address) return;
  if (kind === 'evm') {
    if (normalizeEvmAddress(record.address) !== normalizeEvmAddress(address)) {
      throw new AuthSessionError('Sign-in address does not match the minted challenge.');
    }
    return;
  }
  if (record.address.trim() !== address.trim()) {
    throw new AuthSessionError('Sign-in address does not match the minted challenge.');
  }
}

function assertMessage(record: AuthChallengeRecord, presented?: string): string {
  if (!record.message) throw new AuthSessionError('This nonce has no sign-in message.');
  if (presented && presented !== record.message) {
    throw new AuthSessionError('Signed message does not match the minted challenge.');
  }
  return record.message;
}

async function verifySiweBody(env: AuthEnv | undefined, body: Record<string, unknown>, request: Request, method: StandaloneAuthMethod, now = Date.now()) {
  const expected = expectedRpId(request);
  const challengeId = str(body.challengeId) ?? '';
  const address = str(body.address) ?? '';
  const signature = str(body.signature) ?? '';
  if (!address || !signature) throw new AuthSessionError('Address and signature are required.');
  const minted = await consumeChallenge(env, challengeId, method === 'waap' ? ['waap', 'siwe', 'session'] : ['siwe', 'session'], now);
  if (minted.rpId !== expected.rpId || minted.origin !== expected.origin) {
    throw new AuthSessionError('This sign-in nonce was minted for a different origin.');
  }
  assertBoundAddress(minted, address, 'evm');
  const message = assertMessage(minted, str(body.message));
  const recovered = recoverEvmAddress(message, signature);
  if (recovered !== normalizeEvmAddress(address)) {
    throw new AuthSessionError('Signature does not match the claimed Ethereum address.');
  }
  return issueSession(env, {
    method,
    address: recovered,
    label: method === 'waap' ? 'WaaP' : 'Brave Wallet',
  }, now);
}

async function verifySolanaBody(env: AuthEnv | undefined, body: Record<string, unknown>, request: Request, now = Date.now()) {
  const expected = expectedRpId(request);
  const challengeId = str(body.challengeId) ?? '';
  const address = str(body.address) ?? '';
  const signature = str(body.signature) ?? '';
  if (!address || !signature) throw new AuthSessionError('Address and signature are required.');
  const minted = await consumeChallenge(env, challengeId, ['solana', 'session'], now);
  if (minted.rpId !== expected.rpId || minted.origin !== expected.origin) {
    throw new AuthSessionError('This sign-in nonce was minted for a different origin.');
  }
  assertBoundAddress(minted, address, 'solana');
  const message = assertMessage(minted, str(body.message));
  verifySolanaSignature(address, message, signature);
  const canonical = bytesToBase64Url(solanaPublicKeyBytes(address)).length
    ? address.trim()
    : address.trim();
  return issueSession(env, {
    method: 'brave-solana',
    address: canonical,
    label: 'Brave Solana',
  }, now);
}

async function verifyWaapSui(env: AuthEnv | undefined, body: Record<string, unknown>, request: Request, now = Date.now()) {
  const expected = expectedRpId(request);
  const challengeId = str(body.challengeId) ?? '';
  const address = str(body.address) ?? '';
  const signature = str(body.signature) ?? '';
  if (!address || !signature) throw new AuthSessionError('Address and signature are required.');
  const minted = await consumeChallenge(env, challengeId, ['waap', 'session'], now);
  if (minted.rpId !== expected.rpId || minted.origin !== expected.origin) {
    throw new AuthSessionError('This sign-in nonce was minted for a different origin.');
  }
  assertBoundAddress(minted, address, 'sui');
  const message = assertMessage(minted, str(body.message));
  const pub = await verifyPersonalMessageSignature(new TextEncoder().encode(message), signature, { offline: true, address: address.trim() });
  const recovered = pub.toSuiAddress();
  if (recovered !== address.trim() && recovered.toLowerCase() !== address.trim().toLowerCase()) {
    throw new AuthSessionError('Sui signature does not match the claimed WaaP address.');
  }
  return issueSession(env, {
    method: 'waap',
    address: recovered,
    label: 'WaaP',
  }, now);
}

export async function handleAuthRoutes(
  request: Request,
  env: AuthEnv,
  cors: Headers,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (!url.pathname.startsWith('/api/auth')) return null;

  const origin = request.headers.get('origin');
  if (origin) cors.set('access-control-allow-credentials', 'true');

  try {
    if (url.pathname === '/api/auth/challenge' && (request.method === 'POST' || request.method === 'GET')) {
      const body: Record<string, unknown> = request.method === 'POST' ? await readJson(request).catch(() => ({})) : {};
      const purpose = (str(body.purpose) ?? url.searchParams.get('purpose') ?? 'session') as AuthChallengePurpose;
      const allowed: AuthChallengePurpose[] = ['session', 'passkey-create', 'passkey-assert', 'siwe', 'solana', 'waap'];
      if (!allowed.includes(purpose)) throw new AuthSessionError('Unknown challenge purpose.');
      const expected = expectedRpId(request);
      const minted = await mintChallenge(env, {
        purpose,
        rpId: expected.rpId,
        origin: expected.origin,
        address: str(body.address) ?? url.searchParams.get('address') ?? undefined,
        chainId: (body.chainId as number | string | undefined) ?? url.searchParams.get('chainId') ?? undefined,
      });
      return json({
        ok: true,
        challengeId: minted.challenge.id,
        challenge: minted.challengeB64,
        nonce: minted.challenge.challengeHex,
        purpose: minted.challenge.purpose,
        rpId: minted.challenge.rpId,
        origin: minted.challenge.origin,
        expiresAt: minted.challenge.expiresAt,
        issuedAt: minted.challenge.issuedAt,
        message: minted.message,
        autoSign: false,
      }, 200, cors);
    }

    if (url.pathname === '/api/auth/session' && (request.method === 'GET' || request.method === 'HEAD')) {
      const session = await readSession(request, env);
      const body = session
        ? publicSession(session)
        : { ok: true, signedIn: false };
      return new Response(request.method === 'HEAD' ? null : JSON.stringify(body), {
        status: 200,
        headers: sessionHeaders(cors, request),
      });
    }

    if (url.pathname === '/api/auth/logout' && request.method === 'POST') {
      await destroySession(request, env);
      const headers = sessionHeaders(cors, request);
      headers.append('set-cookie', clearSessionCookie(request));
      return new Response(JSON.stringify({ ok: true, signedIn: false }), { status: 200, headers });
    }

    if (url.pathname === '/api/auth/passkey/options' && request.method === 'POST') {
      const body = await readJson(request);
      const mode = str(body.mode) === 'assert' ? 'assert' : 'create';
      const expected = expectedRpId(request);
      const minted = await mintChallenge(env, {
        purpose: mode === 'create' ? 'passkey-create' : 'passkey-assert',
        rpId: expected.rpId,
        origin: expected.origin,
      });
      return json(passkeyOptions(minted, mode), 200, cors);
    }

    if (url.pathname === '/api/auth/passkey/verify' && request.method === 'POST') {
      const issued = await verifyPasskey(env, await readJson(request), request);
      return new Response(JSON.stringify(publicSession(issued.record)), {
        status: 200,
        headers: sessionHeaders(cors, request, issued.token),
      });
    }

    if (url.pathname === '/api/auth/siwe/verify' && request.method === 'POST') {
      const issued = await verifySiweBody(env, await readJson(request), request, 'brave-wallet');
      return new Response(JSON.stringify(publicSession(issued.record)), {
        status: 200,
        headers: sessionHeaders(cors, request, issued.token),
      });
    }

    if (url.pathname === '/api/auth/solana/verify' && request.method === 'POST') {
      const issued = await verifySolanaBody(env, await readJson(request), request);
      return new Response(JSON.stringify(publicSession(issued.record)), {
        status: 200,
        headers: sessionHeaders(cors, request, issued.token),
      });
    }

    if (url.pathname === '/api/auth/waap/verify' && request.method === 'POST') {
      const body = await readJson(request);
      const kind = str(body.kind) ?? (str(body.address)?.startsWith('0x') && (str(body.address)?.length === 42) ? 'siwe' : 'sui');
      const issued = kind === 'sui'
        ? await verifyWaapSui(env, body, request)
        : await verifySiweBody(env, body, request, 'waap');
      return new Response(JSON.stringify(publicSession(issued.record)), {
        status: 200,
        headers: sessionHeaders(cors, request, issued.token),
      });
    }

    if (url.pathname.startsWith('/api/auth/')) {
      return json({ ok: false, error: 'Method not allowed.' }, 405, cors);
    }
    return null;
  } catch (error) {
    const status = error instanceof AuthSessionError || error instanceof WebAuthnError ? error.status : 400;
    const message = error instanceof Error ? error.message : 'Sign-in failed.';
    return json({ ok: false, error: message, autoSign: false }, status, cors);
  }
}

export { timingSafeEqual };
