/**
 * Worker handlers for x402 over zero-fee Sui USDC.
 *
 *   GET  /api/x402/resource  — 402 challenge, or 200 + X-PAYMENT-RESPONSE when paid
 *   POST /api/x402/verify    — verify an X-PAYMENT proof and debit the agent cap
 */

import { MIN_USDC_BASE_UNITS, type SuiNetwork } from '../../src/shared/config';
import { SPEND_USDC } from '../../src/shared/strawman';
import {
  DEFAULT_X402_PAY_TO,
  X402_PAYMENT_HEADER,
  X402_SEND_FUNDS,
  buildX402Challenge,
  buildX402Requirement,
  decodeXPayment,
  paymentRequiredHeaders,
  paymentResponseHeaders,
  suiNetworkToX402,
  verifyX402Payment,
  type X402AgentBudget,
  type X402Challenge,
  type X402Network,
  type X402PaymentRequirements,
  type X402PaymentResponse,
  type X402VerifyOptions,
} from '../../src/shared/x402';
import { getAgentPolicy } from './agent';

const NONCE_PREFIX = 'x402:nonce:';
const DIGEST_PREFIX = 'x402:digest:';
const BUDGET_PREFIX = 'x402:budget:';
const DEFAULT_AGENT_CAP_UNITS = 1_000_000n; // 1 USDC, enough for a few 0.01 payments
const RESOURCE_PATH = '/api/x402/resource';

export interface X402Store {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
}

export interface X402Env {
  AGENT_STORE?: KVNamespace;
  X402_PAY_TO?: string;
}

const memoryStore = new Map<string, string>();

export function resetX402Store(): void {
  memoryStore.clear();
}

export function x402Store(env?: X402Env | null): X402Store {
  if (env?.AGENT_STORE) {
    return {
      get: (key) => env.AGENT_STORE!.get(key),
      put: (key, value) => env.AGENT_STORE!.put(key, value),
    };
  }
  return {
    async get(key) {
      return memoryStore.get(key) ?? null;
    },
    async put(key, value) {
      memoryStore.set(key, value);
    },
  };
}

export function parseX402Network(value: string | null | undefined, fallback: SuiNetwork = 'testnet'): X402Network {
  if (value === 'sui:mainnet' || value === 'mainnet') return 'sui:mainnet';
  if (value === 'sui:testnet' || value === 'testnet') return 'sui:testnet';
  return suiNetworkToX402(fallback);
}

export function merchantFor(env?: X402Env | null): string {
  return env?.X402_PAY_TO || DEFAULT_X402_PAY_TO;
}

export function challengeFor(input: {
  network: X402Network;
  resource?: string;
  payTo?: string;
  amountUnits?: bigint;
  description?: string;
  error?: string;
  now?: number;
}): X402Challenge {
  return buildX402Challenge({
    network: input.network,
    resource: input.resource ?? RESOURCE_PATH,
    payTo: input.payTo,
    amountUnits: input.amountUnits ?? MIN_USDC_BASE_UNITS,
    description: input.description ?? 'Paid agentic resource (lookup / AI result) settled in zero-fee Sui USDC',
    error: input.error,
    now: input.now,
  });
}

export async function readReplaySets(store: X402Store): Promise<{ seenNonces: Set<string>; seenDigests: Set<string> }> {
  // Individual keys are checked directly in settleX402; this helper exists for tests.
  void store;
  return { seenNonces: new Set(), seenDigests: new Set() };
}

export async function putX402Budget(
  store: X402Store,
  agentCapId: string,
  capUnits: bigint,
  spentUnits = 0n,
): Promise<void> {
  await store.put(BUDGET_PREFIX + agentCapId, JSON.stringify({ capUnits: capUnits.toString(), spentUnits: spentUnits.toString() }));
}

export async function readX402Budget(store: X402Store, agentCapId: string): Promise<{ capUnits: bigint; spentUnits: bigint; remainingCapUnits: bigint }> {
  const raw = await store.get(BUDGET_PREFIX + agentCapId);
  if (!raw) {
    return { capUnits: DEFAULT_AGENT_CAP_UNITS, spentUnits: 0n, remainingCapUnits: DEFAULT_AGENT_CAP_UNITS };
  }
  try {
    const parsed = JSON.parse(raw) as { capUnits?: string; spentUnits?: string };
    const capUnits = BigInt(parsed.capUnits ?? DEFAULT_AGENT_CAP_UNITS.toString());
    const spentUnits = BigInt(parsed.spentUnits ?? '0');
    return { capUnits, spentUnits, remainingCapUnits: capUnits - spentUnits };
  } catch {
    return { capUnits: DEFAULT_AGENT_CAP_UNITS, spentUnits: 0n, remainingCapUnits: DEFAULT_AGENT_CAP_UNITS };
  }
}

export function paymentFromRequest(request: Request, body?: { payment?: string; xPayment?: string }): string | null {
  return (
    request.headers.get(X402_PAYMENT_HEADER) ??
    request.headers.get('x-payment') ??
    body?.payment ??
    body?.xPayment ??
    null
  );
}

export async function settleX402(input: {
  request: Request;
  env?: X402Env | null;
  resource?: string;
  network?: X402Network;
  now?: number;
  payTo?: string;
  amountUnits?: bigint;
  description?: string;
  body?: { payment?: string; xPayment?: string; agentCapId?: string; usdcCapUnits?: string };
  receiptVerifier?: X402VerifyOptions['receiptVerifier'];
}): Promise<
  | { status: 402; challenge: X402Challenge }
  | { status: 400; error: string; reason?: string }
  | { status: 200; response: X402PaymentResponse; resourceBody: Record<string, unknown> }
> {
  const store = x402Store(input.env);
  const url = new URL(input.request.url);
  const network = input.network ?? parseX402Network(url.searchParams.get('network') ?? (input.body as { network?: string } | undefined)?.network);
  const resource = input.resource ?? (url.pathname || RESOURCE_PATH);
  const payTo = input.payTo ?? merchantFor(input.env);
  const challenge = challengeFor({ network, resource, payTo, amountUnits: input.amountUnits, description: input.description, now: input.now });
  const header = paymentFromRequest(input.request, input.body);
  if (!header) {
    return { status: 402, challenge };
  }

  const payload = decodeXPayment(header);
  if (!payload) {
    return { status: 400, error: 'Malformed X-PAYMENT header', reason: 'malformed' };
  }

  const requirement: X402PaymentRequirements = challenge.accepts[0] ?? buildX402Requirement({ network, resource, payTo });
  const agentCapId = payload.payload.agentCapId ?? input.body?.agentCapId;

  let agentBudget: X402AgentBudget | undefined;
  if (agentCapId) {
    const policy = await getAgentPolicy(agentCapId, input.env ?? undefined);
    const budget = await readX402Budget(store, agentCapId);
    if (input.body?.usdcCapUnits && budget.spentUnits === 0n) {
      const cap = BigInt(input.body.usdcCapUnits);
      await putX402Budget(store, agentCapId, cap, 0n);
      budget.capUnits = cap;
      budget.remainingCapUnits = cap;
    }
    agentBudget = {
      agentCapId,
      scopes: policy?.scopes ?? SPEND_USDC,
      remainingCapUnits: budget.remainingCapUnits,
      revoked: policy?.revoked,
    };
    if (policy && (policy.scopes & SPEND_USDC) === 0) {
      agentBudget.scopes = policy.scopes;
    }
    if (!policy) {
      // Unregistered agents may still spend a demo cap in tests; live callers should register.
      agentBudget.scopes = SPEND_USDC;
    }
  }

  const nonce = payload.payload.nonce.toLowerCase();
  const digest = payload.payload.digest.toLowerCase();
  const seenNonce = await store.get(NONCE_PREFIX + nonce);
  const seenDigest = await store.get(DIGEST_PREFIX + digest);

  const verified = await verifyX402Payment(payload, requirement, {
    now: input.now,
    seenNonces: seenNonce ? new Set([nonce]) : undefined,
    seenDigests: seenDigest ? new Set([digest]) : undefined,
    agentBudget,
    receiptVerifier: input.receiptVerifier,
    challengeExpiresAt: challenge.expiresAt,
  });

  if (!verified.ok) {
    if (verified.reason === 'malformed' || verified.reason === 'scheme' || verified.reason === 'digest' || verified.reason === 'nonce') {
      return { status: 400, error: verified.message, reason: verified.reason };
    }
    if (verified.reason === 'replay' || verified.reason === 'over-budget' || verified.reason === 'expired' || verified.reason === 'proof' || verified.reason === 'scope' || verified.reason === 'revoked' || verified.reason === 'amount' || verified.reason === 'network' || verified.reason === 'asset' || verified.reason === 'recipient') {
      const next = challengeFor({ network, resource, payTo, now: input.now, error: verified.message });
      return { status: 402, challenge: next };
    }
    return { status: 400, error: verified.message, reason: verified.reason };
  }

  await store.put(NONCE_PREFIX + nonce, digest);
  await store.put(DIGEST_PREFIX + digest, nonce);
  if (agentCapId) {
    const budget = await readX402Budget(store, agentCapId);
    await putX402Budget(store, agentCapId, budget.capUnits, budget.spentUnits + verified.debit);
  }

  const paymentResponse: X402PaymentResponse = {
    success: true,
    x402Version: 1,
    network,
    digest: verified.digest,
    amount: verified.debit.toString(),
    settlement: X402_SEND_FUNDS,
    resource,
    agentCapId: verified.agentCapId,
    remainingCapUnits: verified.remainingCapUnits?.toString(),
  };

  return {
    status: 200,
    response: paymentResponse,
    resourceBody: {
      ok: true,
      resource: 'agentic-result',
      result: {
        message: 'Payment settled. Here is the paid agentic resource.',
        network,
        settlement: X402_SEND_FUNDS,
        amountUsdcUnits: verified.debit.toString(),
        gasless: true,
      },
      payment: paymentResponse,
    },
  };
}

export function x402ChallengeResponse(challenge: X402Challenge, base: Headers): Response {
  const headers = paymentRequiredHeaders(challenge, base);
  return new Response(JSON.stringify(challenge), { status: 402, headers });
}

export function x402PaidResponse(body: Record<string, unknown>, payment: X402PaymentResponse, base: Headers): Response {
  const headers = paymentResponseHeaders(payment, base);
  return new Response(JSON.stringify(body), { status: 200, headers });
}

export async function handleX402(
  request: Request,
  env: X402Env,
  cors: Headers,
  options: { now?: number; receiptVerifier?: X402VerifyOptions['receiptVerifier'] } = {},
): Promise<Response> {
  let body: { payment?: string; xPayment?: string; agentCapId?: string; usdcCapUnits?: string; network?: string } | undefined;
  if (request.method === 'POST') {
    try {
      const raw = await request.clone().text();
      if (raw) body = JSON.parse(raw) as typeof body;
    } catch {
      return new Response(JSON.stringify({ ok: false, error: 'Invalid JSON body' }), { status: 400, headers: cors });
    }
  }
  const settled = await settleX402({ request, env, now: options.now, body, receiptVerifier: options.receiptVerifier });
  if (settled.status === 402) return x402ChallengeResponse(settled.challenge, cors);
  if (settled.status === 400) {
    return new Response(JSON.stringify({ ok: false, error: settled.error, reason: settled.reason }), { status: 400, headers: cors });
  }
  return x402PaidResponse(settled.resourceBody, settled.response, cors);
}
