/**
 * x402 (HTTP 402 Payment Required) over protocol-gasless Circle USDC on Sui.
 *
 * Unpaid requests emit a payment-requirement challenge (`scheme: "exact"`,
 * `network: "sui:mainnet" | "sui:testnet"`). Paid requests carry a
 * base64-encoded `X-PAYMENT` proof of a `0x2::balance::send_funds` transfer
 * (>= 0.01 USDC, zero Sui gas) plus an optional strawman AgentCap /
 * `sui::allowance` budget check. Successful settlement returns
 * `X-PAYMENT-RESPONSE`.
 *
 * This is the Web4 agentic payment layer — humans still sign and hold keys
 * in the Web3 core (passki / Brave Wallet); scoped agents negotiate 402
 * paywalls only inside a pre-authorized USDC cap.
 */

import { MIN_USDC_BASE_UNITS, USDC_TYPES, type SuiNetwork } from './config';
import { SPEND_USDC } from './strawman';

export const X402_VERSION = 1 as const;
export const X402_SCHEME = 'exact' as const;
export const X402_SEND_FUNDS = '0x2::balance::send_funds' as const;

export const X402_PAYMENT_HEADER = 'X-PAYMENT';
export const X402_PAYMENT_REQUIRED_HEADER = 'PAYMENT-REQUIRED';
export const X402_PAYMENT_RESPONSE_HEADER = 'X-PAYMENT-RESPONSE';
/** Alternate name used by some x402 clients. */
export const X402_PAYMENT_RESPONSE_HEADER_ALT = 'PAYMENT-RESPONSE';

export type X402Network = 'sui:mainnet' | 'sui:testnet';

/** Default merchant for the live demo worker (Brandon's Sui Testnet address). */
export const DEFAULT_X402_PAY_TO =
  '0x69ce570e176ce3692b9be8dfa227001bdcadfdb7afb0ea13ec39858417ffe8a1';

export interface X402PaymentRequirements {
  scheme: typeof X402_SCHEME;
  network: X402Network;
  /** Maximum (and, for `exact`, the) amount required, in USDC base units. */
  maxAmountRequired: string;
  resource: string;
  description: string;
  mimeType: string;
  payTo: string;
  maxTimeoutSeconds: number;
  asset: string;
  extra: {
    name: 'USDC';
    decimals: 6;
    minAmountUsdcUnits: string;
    target: typeof X402_SEND_FUNDS;
    gasless: true;
  };
}

export interface X402Challenge {
  x402Version: typeof X402_VERSION;
  error?: string;
  accepts: X402PaymentRequirements[];
  expiresAt: number;
}

export interface X402PaymentBody {
  digest: string;
  amount: string;
  payTo: string;
  asset: string;
  nonce: string;
  expiresAt: number;
  agentCapId?: string;
  /** Dry-run / unit-test signed proof of a gasless send_funds intent. */
  proof?: string;
}

export interface X402PaymentPayload {
  x402Version: typeof X402_VERSION;
  scheme: typeof X402_SCHEME;
  network: X402Network;
  payload: X402PaymentBody;
}

export interface X402PaymentResponse {
  success: true;
  x402Version: typeof X402_VERSION;
  network: X402Network;
  digest: string;
  amount: string;
  settlement: typeof X402_SEND_FUNDS;
  resource: string;
  agentCapId?: string;
  remainingCapUnits?: string;
}

export interface X402AgentBudget {
  agentCapId: string;
  scopes: number;
  remainingCapUnits: bigint;
  revoked?: boolean;
}

export type X402VerifyFailure =
  | 'malformed'
  | 'scheme'
  | 'network'
  | 'asset'
  | 'recipient'
  | 'amount'
  | 'expired'
  | 'digest'
  | 'nonce'
  | 'replay'
  | 'proof'
  | 'revoked'
  | 'scope'
  | 'over-budget';

export type X402VerifyResult =
  | { ok: true; debit: bigint; remainingCapUnits?: bigint; digest: string; nonce: string; agentCapId?: string }
  | { ok: false; reason: X402VerifyFailure; message: string };

export interface X402VerifyOptions {
  now?: number;
  /** Already-seen payment nonces (replay protection). */
  seenNonces?: ReadonlySet<string>;
  /** Already-seen Sui transaction digests (replay protection). */
  seenDigests?: ReadonlySet<string>;
  agentBudget?: X402AgentBudget;
  /**
   * Optional on-chain receipt or dry-run signed-proof verifier.
   * Return true to accept, false / throw to reject with `proof`.
   */
  receiptVerifier?: (payload: X402PaymentPayload, requirement: X402PaymentRequirements) => boolean | Promise<boolean>;
  /** Optional challenge expiry (ms since epoch) from the original 402. */
  challengeExpiresAt?: number;
}

export function suiNetworkToX402(network: SuiNetwork): X402Network {
  return network === 'mainnet' ? 'sui:mainnet' : 'sui:testnet';
}

export function x402NetworkToSui(network: X402Network): SuiNetwork {
  return network === 'sui:mainnet' ? 'mainnet' : 'testnet';
}

export function usdcAssetFor(network: X402Network): string {
  return USDC_TYPES[x402NetworkToSui(network)];
}

export function isX402Network(value: unknown): value is X402Network {
  return value === 'sui:mainnet' || value === 'sui:testnet';
}

export function isSuiTxDigest(value: string): boolean {
  return /^0x[0-9a-fA-F]{64}$/.test(value);
}

export function isSuiAddress(value: string): boolean {
  return /^0x[0-9a-fA-F]{64}$/.test(value);
}

export function parseUsdcUnits(value: string | number | bigint): bigint | null {
  try {
    const text = typeof value === 'string' ? value.trim() : value.toString();
    if (!/^[0-9]+$/.test(text)) return null;
    return BigInt(text);
  } catch {
    return null;
  }
}

export function buildX402Requirement(input: {
  network: X402Network;
  resource: string;
  payTo: string;
  amountUnits?: bigint;
  description?: string;
  mimeType?: string;
  maxTimeoutSeconds?: number;
}): X402PaymentRequirements {
  const amount = input.amountUnits ?? MIN_USDC_BASE_UNITS;
  const units = amount < MIN_USDC_BASE_UNITS ? MIN_USDC_BASE_UNITS : amount;
  return {
    scheme: X402_SCHEME,
    network: input.network,
    maxAmountRequired: units.toString(),
    resource: input.resource,
    description: input.description ?? 'x402 agentic resource over zero-fee Sui USDC',
    mimeType: input.mimeType ?? 'application/json',
    payTo: input.payTo,
    maxTimeoutSeconds: input.maxTimeoutSeconds ?? 300,
    asset: usdcAssetFor(input.network),
    extra: {
      name: 'USDC',
      decimals: 6,
      minAmountUsdcUnits: MIN_USDC_BASE_UNITS.toString(),
      target: X402_SEND_FUNDS,
      gasless: true,
    },
  };
}

export function buildX402Challenge(input: {
  network: X402Network;
  resource: string;
  payTo?: string;
  amountUnits?: bigint;
  description?: string;
  error?: string;
  now?: number;
  maxTimeoutSeconds?: number;
}): X402Challenge {
  const timeout = input.maxTimeoutSeconds ?? 300;
  const now = input.now ?? Date.now();
  return {
    x402Version: X402_VERSION,
    error: input.error ?? 'Payment required',
    accepts: [
      buildX402Requirement({
        network: input.network,
        resource: input.resource,
        payTo: input.payTo ?? DEFAULT_X402_PAY_TO,
        amountUnits: input.amountUnits,
        description: input.description,
        maxTimeoutSeconds: timeout,
      }),
    ],
    expiresAt: now + timeout * 1000,
  };
}

export function encodeXPayment(payload: X402PaymentPayload): string {
  return bytesToBase64(new TextEncoder().encode(JSON.stringify(payload)));
}

export function decodeXPayment(header: string): X402PaymentPayload | null {
  const trimmed = header.trim();
  if (!trimmed) return null;
  try {
    const json = new TextDecoder().decode(base64ToBytes(trimmed));
    const parsed = JSON.parse(json) as X402PaymentPayload;
    if (parsed?.x402Version !== X402_VERSION) return null;
    if (parsed.scheme !== X402_SCHEME) return null;
    if (!isX402Network(parsed.network)) return null;
    if (!parsed.payload || typeof parsed.payload !== 'object') return null;
    return parsed;
  } catch {
    return null;
  }
}

export function encodeXPaymentResponse(response: X402PaymentResponse): string {
  return bytesToBase64(new TextEncoder().encode(JSON.stringify(response)));
}

export function buildX402Payment(input: {
  network: X402Network;
  digest: string;
  amount: bigint;
  payTo: string;
  nonce: string;
  expiresAt: number;
  agentCapId?: string;
  proof?: string;
  asset?: string;
}): X402PaymentPayload {
  return {
    x402Version: X402_VERSION,
    scheme: X402_SCHEME,
    network: input.network,
    payload: {
      digest: input.digest,
      amount: input.amount.toString(),
      payTo: input.payTo,
      asset: input.asset ?? usdcAssetFor(input.network),
      nonce: input.nonce,
      expiresAt: input.expiresAt,
      agentCapId: input.agentCapId,
      proof: input.proof,
    },
  };
}

/**
 * Verify an x402 payment against a requirement.
 * Structural checks, replay protection, optional AgentCap spend cap, and
 * an optional receipt / signed-proof verifier (used in unit tests).
 */
export async function verifyX402Payment(
  payload: X402PaymentPayload,
  requirement: X402PaymentRequirements,
  options: X402VerifyOptions = {},
): Promise<X402VerifyResult> {
  const now = options.now ?? Date.now();

  if (payload.x402Version !== X402_VERSION || payload.scheme !== X402_SCHEME) {
    return { ok: false, reason: 'scheme', message: 'Unsupported x402 version or scheme' };
  }
  if (payload.network !== requirement.network) {
    return { ok: false, reason: 'network', message: `Payment network ${payload.network} does not match ${requirement.network}` };
  }

  const body = payload.payload;
  if (!body || typeof body !== 'object') {
    return { ok: false, reason: 'malformed', message: 'Missing payment payload' };
  }
  if (!isSuiTxDigest(body.digest)) {
    return { ok: false, reason: 'digest', message: 'Payment digest must be a 32-byte Sui transaction digest' };
  }
  if (typeof body.nonce !== 'string' || body.nonce.length < 8) {
    return { ok: false, reason: 'nonce', message: 'Payment nonce is missing or too short' };
  }
  if (body.payTo.toLowerCase() !== requirement.payTo.toLowerCase()) {
    return { ok: false, reason: 'recipient', message: 'Payment recipient does not match the requirement' };
  }
  if (body.asset !== requirement.asset) {
    return { ok: false, reason: 'asset', message: 'Payment asset must be Circle USDC on the required Sui network' };
  }

  const amount = parseUsdcUnits(body.amount);
  const required = parseUsdcUnits(requirement.maxAmountRequired) ?? MIN_USDC_BASE_UNITS;
  if (amount === null) {
    return { ok: false, reason: 'amount', message: 'Payment amount is not a valid integer' };
  }
  if (amount < MIN_USDC_BASE_UNITS) {
    return { ok: false, reason: 'amount', message: 'Payment is below the 0.01 USDC gasless send_funds minimum' };
  }
  if (amount < required) {
    return { ok: false, reason: 'amount', message: `Payment ${amount} is below the required ${required} USDC units` };
  }
  if (!Number.isFinite(body.expiresAt) || body.expiresAt <= now) {
    return { ok: false, reason: 'expired', message: 'Payment authorization has expired' };
  }
  if (options.challengeExpiresAt !== undefined && now > options.challengeExpiresAt) {
    return { ok: false, reason: 'expired', message: 'Payment requirement challenge has expired' };
  }

  const nonceKey = body.nonce.toLowerCase();
  const digestKey = body.digest.toLowerCase();
  if (options.seenNonces?.has(nonceKey) || options.seenDigests?.has(digestKey)) {
    return { ok: false, reason: 'replay', message: 'Payment nonce or digest has already been settled' };
  }

  if (options.receiptVerifier) {
    try {
      const accepted = await options.receiptVerifier(payload, requirement);
      if (!accepted) {
        return { ok: false, reason: 'proof', message: 'Payment receipt or signed proof was rejected' };
      }
    } catch (error) {
      return { ok: false, reason: 'proof', message: error instanceof Error ? error.message : 'Payment receipt verification failed' };
    }
  }

  let remainingCapUnits: bigint | undefined;
  if (options.agentBudget) {
    const budget = options.agentBudget;
    if (body.agentCapId && body.agentCapId !== budget.agentCapId) {
      return { ok: false, reason: 'scope', message: 'AgentCap id does not match the presented budget' };
    }
    if (budget.revoked) {
      return { ok: false, reason: 'revoked', message: 'AgentCap has been revoked' };
    }
    if ((budget.scopes & SPEND_USDC) === 0) {
      return { ok: false, reason: 'scope', message: 'AgentCap is missing the SPEND_USDC scope' };
    }
    if (budget.remainingCapUnits < amount) {
      return { ok: false, reason: 'over-budget', message: 'Payment exceeds the strawman sui::allowance USDC cap' };
    }
    remainingCapUnits = budget.remainingCapUnits - amount;
  }

  return {
    ok: true,
    debit: amount,
    remainingCapUnits,
    digest: body.digest,
    nonce: body.nonce,
    agentCapId: body.agentCapId ?? options.agentBudget?.agentCapId,
  };
}

export function paymentRequiredHeaders(challenge: X402Challenge, originHeaders: HeadersInit = {}): Headers {
  const headers = new Headers(originHeaders);
  headers.set('Content-Type', 'application/json');
  headers.set(X402_PAYMENT_REQUIRED_HEADER, encodePaymentRequired(challenge));
  headers.set('Cache-Control', 'no-store');
  return headers;
}

/**
 * The PAYMENT-REQUIRED header carries the challenge as base64 JSON.
 * We reuse the encoder (identical wire format) without forcing scheme/payload shape.
 */
export function encodePaymentRequired(challenge: X402Challenge): string {
  return bytesToBase64(new TextEncoder().encode(JSON.stringify(challenge)));
}

export function paymentResponseHeaders(response: X402PaymentResponse, originHeaders: HeadersInit = {}): Headers {
  const encoded = encodeXPaymentResponse(response);
  const headers = new Headers(originHeaders);
  headers.set('Content-Type', 'application/json');
  headers.set(X402_PAYMENT_RESPONSE_HEADER, encoded);
  headers.set(X402_PAYMENT_RESPONSE_HEADER_ALT, encoded);
  headers.set('Cache-Control', 'no-store');
  return headers;
}


function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function base64ToBytes(value: string): Uint8Array {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
