/**
 * Shared builders for the HTTPS standalone sign-in flow (no extension required).
 * The Worker mints a one-time nonce; the browser signs a message or completes
 * WebAuthn; the Worker verifies and sets an HttpOnly session cookie.
 * These helpers never handle private keys.
 */

export const AUTH_CHALLENGE_TTL_MS = 10 * 60 * 1000;
export const AUTH_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const AUTH_SESSION_COOKIE = 'atlas_session';

export type StandaloneAuthMethod = 'passkey' | 'brave-wallet' | 'brave-solana' | 'waap';
export type AuthChallengePurpose =
  | 'session'
  | 'passkey-create'
  | 'passkey-assert'
  | 'siwe'
  | 'solana'
  | 'waap';

export function randomBytes(n: number, rng: (bytes: Uint8Array) => Uint8Array = defaultRandom): Uint8Array {
  return rng(new Uint8Array(n));
}

function defaultRandom(bytes: Uint8Array): Uint8Array {
  crypto.getRandomValues(bytes);
  return bytes;
}

export function isoTimestamp(ms: number = Date.now()): string {
  return new Date(ms).toISOString();
}

export function normalizeEvmAddress(address: string): string {
  const trimmed = address.trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(trimmed)) {
    throw new Error('Expected a 20-byte EVM address (0x-prefixed).');
  }
  return trimmed.toLowerCase();
}

export interface SignInMessageInput {
  domain: string;
  origin: string;
  address: string;
  nonce: string;
  issuedAt: string;
  expirationTime: string;
  chainId?: number | string;
  statement?: string;
  uriPath?: string;
}

function signInUri(input: SignInMessageInput): string {
  const path = input.uriPath ?? '/waap-bridge';
  return `${input.origin.replace(/\/$/, '')}${path}`;
}

export function buildSiweMessage(input: SignInMessageInput): string {
  const address = input.address.trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) {
    throw new Error('SIWE requires a 20-byte EVM address.');
  }
  const chainId = String(input.chainId ?? 1);
  const statement = input.statement
    ?? 'Sign in to Brave Shield Agents. This is a sign-in message, never a transaction.';
  return [
    `${input.domain} wants you to sign in with your Ethereum account:`,
    address,
    '',
    statement,
    '',
    `URI: ${signInUri(input)}`,
    'Version: 1',
    `Chain ID: ${chainId}`,
    `Nonce: ${input.nonce}`,
    `Issued At: ${input.issuedAt}`,
    `Expiration Time: ${input.expirationTime}`,
  ].join('\n');
}

export function buildWalletSignInMessage(input: SignInMessageInput, networkLabel = 'wallet'): string {
  const statement = input.statement
    ?? `Sign in to Brave Shield Agents with your ${networkLabel}. This is a sign-in message, never a transaction.`;
  return [
    `Brave Shield Agents wants you to sign in to ${input.domain}`,
    '',
    statement,
    '',
    `URI: ${signInUri(input)}`,
    `Address: ${input.address}`,
    `Nonce: ${input.nonce}`,
    `Issued At: ${input.issuedAt}`,
    `Expiration Time: ${input.expirationTime}`,
  ].join('\n');
}

export function parseCookieHeader(header: string | null | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(value);
    } catch {
      out[key] = value;
    }
  }
  return out;
}

export function sessionCookieValue(setCookieHeader: string | null | undefined, name = AUTH_SESSION_COOKIE): string | null {
  if (!setCookieHeader) return null;
  // A single Set-Cookie header. Tests may join multiples with ', ' — use the first pair.
  const first = setCookieHeader.split(/,(?=\s*[^;]+=)/)[0] ?? setCookieHeader;
  const match = first.match(new RegExp(`(?:^|[\\s,])${name}=([^;]+)`));
  return match ? decodeURIComponent(match[1]) : null;
}
