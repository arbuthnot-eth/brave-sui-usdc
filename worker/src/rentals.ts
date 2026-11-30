/**
 * Google Strawman inference quotes and local compute rental leases.
 * Payments settle through existing x402 + 0x2::balance::send_funds.
 * Receipts persist in AGENT_STORE (or in-memory during tests).
 */
import { catalogGoogleStrawman, quoteGoogleStrawman, type StrawmanQuote, type StrawmanQuoteRequest } from '../../src/shared/google-strawman';
import { BYO_KEY_POLICY } from '../../src/shared/model-router';
import { isSuiAddress } from '../../src/shared/x402';
import {
  merchantFor,
  settleX402,
  x402ChallengeResponse,
  x402PaidResponse,
  type X402Env,
} from './x402';

const LEASE_PREFIX = 'rental:';
const INDEX_PREFIX = 'rental:index:';

export interface RentalLease {
  id: string;
  owner?: string;
  mode: 'rental';
  model: string;
  target: string;
  engine?: string;
  duration: string;
  durationMs: number;
  amountUsdc: string;
  amountBaseUnits: string;
  payTo: string;
  network: string;
  digest?: string;
  paymentDigest?: string;
  startsAt: number;
  endsAt: number;
  status: 'active' | 'expired';
  autoSign: false;
  tos: string;
  note?: string;
}

export interface RentalStore {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
}

const memory = new Map<string, string>();

export function resetRentalStore(): void {
  memory.clear();
}

export function rentalStore(env?: X402Env | null): RentalStore {
  if (env?.AGENT_STORE) {
    return {
      get: (key) => env.AGENT_STORE!.get(key),
      put: (key, value) => env.AGENT_STORE!.put(key, value),
    };
  }
  return {
    async get(key) {
      return memory.get(key) ?? null;
    },
    async put(key, value) {
      memory.set(key, value);
    },
  };
}

export function parseQuoteBody(body: unknown, fallbackPayTo: string): StrawmanQuoteRequest {
  const rec = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  return {
    mode: rec.mode === 'rental' ? 'rental' : 'inference',
    target: rec.target ? String(rec.target) : undefined,
    model: rec.model ? String(rec.model) : undefined,
    engine: rec.engine ? String(rec.engine) : undefined,
    maxTokens: Number.isFinite(Number(rec.maxTokens ?? rec.max_tokens)) && String(rec.maxTokens ?? rec.max_tokens ?? '') !== ''
      ? Number(rec.maxTokens ?? rec.max_tokens)
      : undefined,
    duration: rec.duration ? String(rec.duration) : undefined,
    endpointUrl: rec.endpointUrl ? String(rec.endpointUrl) : undefined,
    consumerSession: rec.consumerSession ? String(rec.consumerSession) : undefined,
    googleOneCookie: rec.googleOneCookie ? String(rec.googleOneCookie) : undefined,
    from: rec.from ? String(rec.from) : (rec.sender ? String(rec.sender) : undefined),
    payTo: rec.payTo ? String(rec.payTo) : fallbackPayTo,
    network: rec.network ? String(rec.network) as StrawmanQuoteRequest['network'] : undefined,
    knownAddresses: Array.isArray(rec.knownAddresses) ? rec.knownAddresses.map(String) : undefined,
  };
}

export async function handleInferenceQuote(request: Request, env: Env, cors: Headers): Promise<Response> {
  if (request.method !== 'POST') {
    return new Response(JSON.stringify({ ok: false, error: 'Method not allowed' }), { status: 405, headers: cors });
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return new Response(JSON.stringify({ ok: false, error: 'Invalid JSON body' }), { status: 400, headers: cors });
  }
  const quote = quoteGoogleStrawman({ ...parseQuoteBody(body, merchantFor(env)), mode: 'inference' });
  const status = quote.ok ? 200 : (quote.code === 'TOS' ? 403 : 400);
  return new Response(JSON.stringify({
    ...quote,
    catalog: catalogGoogleStrawman(),
    byoKey: BYO_KEY_POLICY,
  }), { status, headers: cors });
}

export async function handleRentalQuote(request: Request, env: Env, cors: Headers): Promise<Response> {
  if (request.method !== 'POST') {
    return new Response(JSON.stringify({ ok: false, error: 'Method not allowed' }), { status: 405, headers: cors });
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return new Response(JSON.stringify({ ok: false, error: 'Invalid JSON body' }), { status: 400, headers: cors });
  }
  const quote = quoteGoogleStrawman({ ...parseQuoteBody(body, merchantFor(env)), mode: 'rental' });
  const status = quote.ok ? 200 : (quote.code === 'TOS' ? 403 : 400);
  return new Response(JSON.stringify({ ...quote, catalog: catalogGoogleStrawman() }), { status, headers: cors });
}

export async function handleRentalLease(request: Request, env: Env, cors: Headers, options: { now?: number } = {}): Promise<Response> {
  if (request.method !== 'POST') {
    return new Response(JSON.stringify({ ok: false, error: 'Method not allowed' }), { status: 405, headers: cors });
  }
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return new Response(JSON.stringify({ ok: false, error: 'Invalid JSON body' }), { status: 400, headers: cors });
  }
  const quote = quoteGoogleStrawman({ ...parseQuoteBody(body, merchantFor(env)), mode: 'rental' });
  if (!quote.ok) {
    return new Response(JSON.stringify(quote), { status: quote.code === 'TOS' ? 403 : 400, headers: cors });
  }
  if (!quote.billable || !quote.payTo || !isSuiAddress(quote.payTo)) {
    return new Response(JSON.stringify({ ok: false, error: 'A billable Sui payout address is required to lease a slot.' }), { status: 400, headers: cors });
  }

  const settled = await settleX402({
    request,
    env,
    resource: '/api/rentals/lease',
    network: quote.network === 'mainnet' ? 'sui:mainnet' : 'sui:testnet',
    payTo: quote.payTo,
    amountUnits: BigInt(quote.amountBaseUnits),
    description: `Google Strawman ${quote.duration} lease (${quote.target} / ${quote.model}) paid in zero-fee Sui USDC`,
    now: options.now,
    body: { payment: body.payment as string | undefined, xPayment: body.xPayment as string | undefined, agentCapId: body.agentCapId as string | undefined },
  });
  if (settled.status === 402) return x402ChallengeResponse(settled.challenge, cors);
  if (settled.status === 400) {
    return new Response(JSON.stringify({ ok: false, error: settled.error, reason: settled.reason }), { status: 400, headers: cors });
  }

  const now = options.now ?? Date.now();
  const lease: RentalLease = {
    id: `lease_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
    owner: body.owner ? String(body.owner) : (body.from ? String(body.from) : undefined),
    mode: 'rental',
    model: quote.model,
    target: quote.target,
    engine: quote.engine,
    duration: quote.duration ?? '1h',
    durationMs: quote.durationMs ?? 3_600_000,
    amountUsdc: quote.amountUsdc,
    amountBaseUnits: quote.amountBaseUnits,
    payTo: quote.payTo,
    network: quote.network,
    digest: quote.digest,
    paymentDigest: settled.response.digest,
    startsAt: now,
    endsAt: now + (quote.durationMs ?? 3_600_000),
    status: 'active',
    autoSign: false,
    tos: quote.tos,
    note: quote.note,
  };
  const store = rentalStore(env);
  await store.put(LEASE_PREFIX + lease.id, JSON.stringify(lease));
  if (lease.owner) {
    const raw = await store.get(INDEX_PREFIX + lease.owner.toLowerCase());
    const ids: string[] = raw ? (JSON.parse(raw) as string[]) : [];
    ids.push(lease.id);
    await store.put(INDEX_PREFIX + lease.owner.toLowerCase(), JSON.stringify(ids));
  }
  return x402PaidResponse({ ok: true, lease, autoSign: false, receipt: leaseReceipt(lease) }, settled.response, cors);
}

export async function handleRentalList(request: Request, env: Env, cors: Headers, now = Date.now()): Promise<Response> {
  const url = new URL(request.url);
  const id = url.searchParams.get('id');
  const owner = url.searchParams.get('owner');
  const store = rentalStore(env);
  if (id) {
    const raw = await store.get(LEASE_PREFIX + id);
    if (!raw) return new Response(JSON.stringify({ ok: false, error: 'Lease not found.' }), { status: 404, headers: cors });
    const lease = refreshLease(JSON.parse(raw) as RentalLease, now);
    return new Response(JSON.stringify({ ok: true, lease, receipt: leaseReceipt(lease) }), { status: 200, headers: cors });
  }
  if (!owner) {
    return new Response(JSON.stringify({ ok: false, error: 'Pass id or owner to list rental receipts.' }), { status: 400, headers: cors });
  }
  const raw = await store.get(INDEX_PREFIX + owner.toLowerCase());
  const ids: string[] = raw ? (JSON.parse(raw) as string[]) : [];
  const leases: RentalLease[] = [];
  for (const leaseId of ids) {
    const row = await store.get(LEASE_PREFIX + leaseId);
    if (!row) continue;
    leases.push(refreshLease(JSON.parse(row) as RentalLease, now));
  }
  return new Response(JSON.stringify({ ok: true, leases }), { status: 200, headers: cors });
}

function refreshLease(lease: RentalLease, now: number): RentalLease {
  if (lease.status === 'active' && lease.endsAt <= now) return { ...lease, status: 'expired' };
  return lease;
}

export function leaseReceipt(lease: RentalLease): string {
  return [
    'Brave Sui USDC — Google Strawman rental receipt',
    `Lease ${lease.id}`,
    `Target ${lease.target} · model ${lease.model}${lease.engine ? ` · ${lease.engine}` : ''}`,
    `Duration ${lease.duration} · ${new Date(lease.startsAt).toISOString()} → ${new Date(lease.endsAt).toISOString()}`,
    `Amount ${lease.amountUsdc} USDC · $0.00 Gas Sponsored · 0x2::balance::send_funds`,
    `Pay to ${lease.payTo}`,
    lease.paymentDigest ? `Payment digest ${lease.paymentDigest}` : 'Payment digest pending',
    `Status ${lease.status}`,
    'Nothing was auto-signed. Official Gemini API keys (if used) stay on the renter’s device.',
  ].join('\n');
}

export function quoteToMcpSummary(quote: StrawmanQuote): Record<string, unknown> {
  if (!quote.ok) {
    return { ok: false, summary: quote.error, code: quote.code, autoSign: false };
  }
  const amount = quote.billable ? `${quote.amountUsdc} USDC` : 'no Worker fee (official Gemini, personal use)';
  return {
    ok: true,
    summary: `Google Strawman ${quote.mode} quote: ${amount} to ${quote.payTo ?? 'n/a'}. Auto-sign is disabled.`,
    quote,
    autoSign: false,
    catalog: catalogGoogleStrawman(),
  };
}
