/**
 * Worker persistence and HTTP handlers for ambassador bounties.
 *
 *   POST /api/ambassadors/register
 *   GET  /api/ambassadors
 *   POST /api/bounties/create
 *   POST /api/bounties/:id/prepare-payout
 *   POST /api/bounties/:id/mark-paid
 */

import {
  AmbassadorPayoutError,
  buildAmbassadorUsdcPayoutPlan,
  githubPullsApiUrl,
  inferAmbassadorChains,
  normalizeAmbassadorHandle,
  parseBountyAmountUnits,
  parseGithubPullRequest,
  type AmbassadorChain,
  type AmbassadorProfile,
  type BountyClaim,
} from '../../src/shared/ambassadors';
import { MIN_USDC_BASE_UNITS } from '../../src/shared/config';
import { isSuiAddress, isSuiTxDigest } from '../../src/shared/x402';
import { handleEnsLookup } from './lookup';

const AMBASSADOR_PREFIX = 'ambassador:';
const AMBASSADOR_INDEX = 'ambassador:index';
const BOUNTY_PREFIX = 'bounty:';
const BOUNTY_INDEX = 'bounty:index';

export interface AmbassadorStore {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
}

const memory = new Map<string, string>();

export function resetAmbassadorStore(): void {
  memory.clear();
}

export function ambassadorStore(env?: { AGENT_STORE?: KVNamespace } | null): AmbassadorStore {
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

async function readIndex(store: AmbassadorStore, key: string): Promise<string[]> {
  const raw = await store.get(key);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as string[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function writeIndex(store: AmbassadorStore, key: string, id: string): Promise<void> {
  const ids = await readIndex(store, key);
  if (!ids.includes(id)) ids.push(id);
  await store.put(key, JSON.stringify(ids));
}

export async function getAmbassador(handle: string, env?: { AGENT_STORE?: KVNamespace } | null): Promise<AmbassadorProfile | undefined> {
  const raw = await ambassadorStore(env).get(AMBASSADOR_PREFIX + normalizeAmbassadorHandle(handle));
  if (!raw) return undefined;
  try {
    return JSON.parse(raw) as AmbassadorProfile;
  } catch {
    return undefined;
  }
}

export async function listAmbassadors(env?: { AGENT_STORE?: KVNamespace } | null): Promise<AmbassadorProfile[]> {
  const store = ambassadorStore(env);
  const ids = await readIndex(store, AMBASSADOR_INDEX);
  const out: AmbassadorProfile[] = [];
  for (const id of ids) {
    const row = await getAmbassador(id, env);
    if (row) out.push(row);
  }
  return out;
}

export async function getBounty(id: string, env?: { AGENT_STORE?: KVNamespace } | null): Promise<BountyClaim | undefined> {
  const raw = await ambassadorStore(env).get(BOUNTY_PREFIX + id);
  if (!raw) return undefined;
  try {
    return JSON.parse(raw) as BountyClaim;
  } catch {
    return undefined;
  }
}

export async function listBounties(env?: { AGENT_STORE?: KVNamespace } | null): Promise<BountyClaim[]> {
  const store = ambassadorStore(env);
  const ids = await readIndex(store, BOUNTY_INDEX);
  const out: BountyClaim[] = [];
  for (const id of ids) {
    const row = await getBounty(id, env);
    if (row) out.push(row);
  }
  return out.sort((a, b) => b.createdAtMs - a.createdAtMs);
}

async function resolveAmbassadorPayout(alias: string, env?: Env): Promise<{
  resolvedSuiAddress?: string;
  primarySolanaAddress?: string;
  evmAddress?: string;
  btcAddress?: string;
}> {
  if (isSuiAddress(alias)) return { resolvedSuiAddress: alias };
  try {
    const lookup = await handleEnsLookup(alias, env);
    return {
      resolvedSuiAddress: lookup.suiAddress && isSuiAddress(lookup.suiAddress) ? lookup.suiAddress : undefined,
      primarySolanaAddress: lookup.primarySolanaAddress ?? lookup.solAddress,
      evmAddress: lookup.evmAddress,
      btcAddress: lookup.btcAddress,
    };
  } catch {
    return {};
  }
}

export async function registerAmbassador(
  input: {
    handle?: string;
    ensOrSuiAlias?: string;
    githubUsername?: string;
    chains?: AmbassadorChain[];
    primarySolanaAddress?: string;
    evmAddress?: string;
    btcAddress?: string;
    resolvedSuiAddress?: string;
  },
  env?: Env,
  now = Date.now(),
): Promise<AmbassadorProfile> {
  const handle = normalizeAmbassadorHandle(input.handle ?? '');
  const alias = input.ensOrSuiAlias?.trim() ?? '';
  if (!handle) throw new AmbassadorPayoutError('ambassador', 'handle is required');
  if (!alias) throw new AmbassadorPayoutError('recipient', 'ensOrSuiAlias is required');

  const existing = await getAmbassador(handle, env);
  const lookedUp = await resolveAmbassadorPayout(alias, env);
  const profile: AmbassadorProfile = {
    handle,
    ensOrSuiAlias: alias,
    resolvedSuiAddress: input.resolvedSuiAddress ?? lookedUp.resolvedSuiAddress ?? existing?.resolvedSuiAddress,
    primarySolanaAddress: input.primarySolanaAddress ?? lookedUp.primarySolanaAddress ?? existing?.primarySolanaAddress,
    evmAddress: input.evmAddress ?? lookedUp.evmAddress ?? existing?.evmAddress,
    btcAddress: input.btcAddress ?? lookedUp.btcAddress ?? existing?.btcAddress,
    chains: input.chains && input.chains.length > 0
      ? input.chains
      : inferAmbassadorChains({
        ensOrSuiAlias: alias,
        resolvedSuiAddress: input.resolvedSuiAddress ?? lookedUp.resolvedSuiAddress ?? existing?.resolvedSuiAddress,
        primarySolanaAddress: input.primarySolanaAddress ?? lookedUp.primarySolanaAddress ?? existing?.primarySolanaAddress,
        evmAddress: input.evmAddress ?? lookedUp.evmAddress ?? existing?.evmAddress,
        btcAddress: input.btcAddress ?? lookedUp.btcAddress ?? existing?.btcAddress,
      }),
    githubUsername: (input.githubUsername ?? existing?.githubUsername ?? handle).replace(/^@/, ''),
    createdAtMs: existing?.createdAtMs ?? now,
    updatedAtMs: now,
  };
  const store = ambassadorStore(env);
  await store.put(AMBASSADOR_PREFIX + handle, JSON.stringify(profile));
  await writeIndex(store, AMBASSADOR_INDEX, handle);
  return profile;
}

export async function createBounty(
  input: {
    ambassadorHandle?: string;
    prUrl?: string;
    amountUsdcUnits?: string | number;
    amountUsdc?: string | number;
  },
  env?: Env,
  options: { now?: number; fetchImpl?: typeof fetch } = {},
): Promise<BountyClaim> {
  const handle = normalizeAmbassadorHandle(input.ambassadorHandle ?? '');
  if (!handle) throw new AmbassadorPayoutError('ambassador', 'ambassadorHandle is required');
  const ambassador = await getAmbassador(handle, env);
  if (!ambassador) throw new AmbassadorPayoutError('ambassador', `Unknown ambassador: ${handle}`);
  const prUrl = (input.prUrl ?? '').trim();
  if (!prUrl) throw new AmbassadorPayoutError('ambassador', 'prUrl is required');
  const amount = parseBountyAmountUnits((input.amountUsdcUnits ?? input.amountUsdc ?? '').toString());
  if (amount < MIN_USDC_BASE_UNITS) {
    throw new AmbassadorPayoutError('amount', 'Bounty must be at least 0.01 USDC');
  }

  const now = options.now ?? Date.now();
  const id = `bty_${now.toString(16)}_${Math.random().toString(16).slice(2, 10)}`;
  const gh = parseGithubPullRequest(prUrl);
  const bounty: BountyClaim = {
    id,
    ambassadorHandle: handle,
    prUrl: gh?.url ?? prUrl,
    amountUsdcUnits: amount.toString(),
    status: 'open',
    createdAtMs: now,
    githubOwner: gh?.owner,
    githubRepo: gh?.repo,
    githubNumber: gh?.number,
  };

  if (gh) {
    try {
      const res = await (options.fetchImpl ?? fetch)(githubPullsApiUrl(gh), {
        headers: { accept: 'application/vnd.github+json', 'user-agent': 'brave-sui-usdc-ambassadors' },
      });
      if (res.ok) {
        const pr = await res.json() as { title?: string; state?: string; merged?: boolean; html_url?: string };
        bounty.status = 'pr_verified';
        bounty.prTitle = pr.title;
        bounty.prState = pr.state;
        bounty.prMerged = Boolean(pr.merged);
        if (pr.html_url) bounty.prUrl = pr.html_url.replace(/\/$/, '');
      }
    } catch {
      // Public GitHub metadata is optional — keep the bounty open.
    }
  }

  const store = ambassadorStore(env);
  await store.put(BOUNTY_PREFIX + id, JSON.stringify(bounty));
  await writeIndex(store, BOUNTY_INDEX, id);
  return bounty;
}

export async function prepareBountyPayout(
  id: string,
  env?: Env,
  now = Date.now(),
): Promise<{ plan: Awaited<ReturnType<typeof buildAmbassadorUsdcPayoutPlan>>; bounty: BountyClaim }> {
  const bounty = await getBounty(id, env);
  if (!bounty) throw new AmbassadorPayoutError('ambassador', `Unknown bounty: ${id}`);
  if (bounty.status === 'paid') throw new AmbassadorPayoutError('ambassador', 'Bounty is already paid');
  const ambassador = await getAmbassador(bounty.ambassadorHandle, env);
  if (!ambassador) throw new AmbassadorPayoutError('ambassador', `Unknown ambassador: ${bounty.ambassadorHandle}`);

  const plan = await buildAmbassadorUsdcPayoutPlan({
    ambassador,
    amountUsdcUnits: bounty.amountUsdcUnits,
    bountyId: bounty.id,
    prUrl: bounty.prUrl,
    now,
    resolveSuiAddress: async (alias) => (await resolveAmbassadorPayout(alias, env)).resolvedSuiAddress ?? null,
  });

  const next: BountyClaim = { ...bounty, status: 'ready_to_pay' };
  await ambassadorStore(env).put(BOUNTY_PREFIX + id, JSON.stringify(next));
  return { plan, bounty: next };
}

export async function markBountyPaid(
  id: string,
  input: { txDigest?: string; walrusReceiptBlobId?: string },
  env?: { AGENT_STORE?: KVNamespace } | null,
  now = Date.now(),
): Promise<BountyClaim> {
  const bounty = await getBounty(id, env);
  if (!bounty) throw new AmbassadorPayoutError('ambassador', `Unknown bounty: ${id}`);
  const digest = input.txDigest?.trim() ?? '';
  if (!isSuiTxDigest(digest)) {
    throw new AmbassadorPayoutError('ambassador', 'txDigest must be a 32-byte Sui transaction digest');
  }
  const next: BountyClaim = {
    ...bounty,
    status: 'paid',
    txDigest: digest,
    walrusReceiptBlobId: input.walrusReceiptBlobId?.trim() || bounty.walrusReceiptBlobId,
    paidAtMs: now,
  };
  await ambassadorStore(env).put(BOUNTY_PREFIX + id, JSON.stringify(next));
  return next;
}

export async function handleAmbassadorRoutes(
  request: Request,
  env: Env,
  cors: Headers,
  options: { now?: number; fetchImpl?: typeof fetch } = {},
): Promise<Response | null> {
  const url = new URL(request.url);
  const path = url.pathname;

  try {
    if (request.method === 'POST' && path === '/api/ambassadors/register') {
      const body = await request.json() as Parameters<typeof registerAmbassador>[0];
      const ambassador = await registerAmbassador(body, env, options.now);
      return json({ ok: true, ambassador }, 200, cors);
    }
    if (request.method === 'GET' && path === '/api/ambassadors') {
      const [ambassadors, bounties] = await Promise.all([listAmbassadors(env), listBounties(env)]);
      return json({ ok: true, ambassadors, bounties }, 200, cors);
    }
    if (request.method === 'POST' && path === '/api/bounties/create') {
      const body = await request.json() as Parameters<typeof createBounty>[0];
      const bounty = await createBounty(body, env, options);
      return json({ ok: true, bounty }, 201, cors);
    }
    const prepare = path.match(/^\/api\/bounties\/([^/]+)\/prepare-payout$/);
    if (request.method === 'POST' && prepare) {
      const { plan, bounty } = await prepareBountyPayout(decodeURIComponent(prepare[1]), env, options.now);
      return json({ ok: true, plan, bounty, autoSign: false }, 200, cors);
    }
    const paid = path.match(/^\/api\/bounties\/([^/]+)\/mark-paid$/);
    if (request.method === 'POST' && paid) {
      const body = await request.json() as { txDigest?: string; walrusReceiptBlobId?: string };
      const bounty = await markBountyPaid(decodeURIComponent(paid[1]), body, env, options.now);
      return json({ ok: true, bounty }, 200, cors);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Ambassador request failed';
    const status = error instanceof AmbassadorPayoutError ? 400 : 500;
    return json({ ok: false, error: message }, status, cors);
  }
  return null;
}

function json(data: unknown, status: number, cors: Headers): Response {
  const headers = new Headers(cors);
  headers.set('Content-Type', 'application/json');
  return new Response(JSON.stringify(data), { status, headers });
}
