/**
 * Worker handlers for ToS-compliant open-weights x402 model hosting.
 *
 *   POST /api/providers/register
 *   GET  /api/v1/models
 *   GET  /api/v1/byo-key
 *   POST /api/v1/chat/completions
 */

import {
  BYO_KEY_POLICY,
  dryRunChatCompletion,
  parseModelSelector,
  parseUsdcAmountToUnits,
  quoteCompletionUnits,
  toOpenAiModelCard,
  validateProviderRegistration,
  type RegisteredModelProvider,
} from '../../src/shared/model-router';
import { isSuiAddress } from '../../src/shared/x402';
import { MIN_USDC_BASE_UNITS } from '../../src/shared/config';
import {
  DEFAULT_WORKERS_AI_GEMMA,
  WORKERS_AI_ENGINE,
  catalogWorkersAiGemma,
  isWorkersAiEngine,
  isWorkersAiGemmaId,
  toWorkersAiModelCard,
  workersAiGemmaModel,
} from '../../src/shared/workers-ai-gemma';
import { handleEnsLookup } from './lookup';
import {
  merchantFor,
  settleX402,
  x402ChallengeResponse,
  x402PaidResponse,
  type X402Env,
} from './x402';

const PROVIDER_PREFIX = 'provider:';
const INDEX_KEY = 'provider:index';
const EARNINGS_PREFIX = 'provider:earnings:';

export interface ProviderStore {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
}

export interface ProviderEarnings {
  providerId: string;
  totalUsdcUnits: string;
  payments: number;
  lastDigest?: string;
  lastPaidAt?: number;
}

const memory = new Map<string, string>();

export function resetModelRouterStore(): void {
  memory.clear();
}

export function modelRouterStore(env?: X402Env | null): ProviderStore {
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

export async function listProviders(env?: X402Env | null): Promise<RegisteredModelProvider[]> {
  const store = modelRouterStore(env);
  const raw = await store.get(INDEX_KEY);
  const ids: string[] = raw ? (JSON.parse(raw) as string[]) : [];
  const out: RegisteredModelProvider[] = [];
  for (const id of ids) {
    const row = await store.get(PROVIDER_PREFIX + id);
    if (!row) continue;
    try {
      out.push(JSON.parse(row) as RegisteredModelProvider);
    } catch {
      // skip malformed rows
    }
  }
  return out;
}

export async function getProvider(id: string, env?: X402Env | null): Promise<RegisteredModelProvider | undefined> {
  const row = await modelRouterStore(env).get(PROVIDER_PREFIX + id);
  if (!row) return undefined;
  try {
    return JSON.parse(row) as RegisteredModelProvider;
  } catch {
    return undefined;
  }
}

export async function putProvider(provider: RegisteredModelProvider, env?: X402Env | null): Promise<void> {
  const store = modelRouterStore(env);
  await store.put(PROVIDER_PREFIX + provider.id, JSON.stringify(provider));
  const raw = await store.get(INDEX_KEY);
  const ids: string[] = raw ? (JSON.parse(raw) as string[]) : [];
  if (!ids.includes(provider.id)) ids.push(provider.id);
  await store.put(INDEX_KEY, JSON.stringify(ids));
}

export async function readEarnings(providerId: string, env?: X402Env | null): Promise<ProviderEarnings> {
  const raw = await modelRouterStore(env).get(EARNINGS_PREFIX + providerId);
  if (!raw) return { providerId, totalUsdcUnits: '0', payments: 0 };
  try {
    return JSON.parse(raw) as ProviderEarnings;
  } catch {
    return { providerId, totalUsdcUnits: '0', payments: 0 };
  }
}

export async function recordEarnings(input: {
  providerId: string;
  amount: bigint;
  digest: string;
  now?: number;
  env?: X402Env | null;
}): Promise<ProviderEarnings> {
  const current = await readEarnings(input.providerId, input.env);
  const next: ProviderEarnings = {
    providerId: input.providerId,
    totalUsdcUnits: (BigInt(current.totalUsdcUnits) + input.amount).toString(),
    payments: current.payments + 1,
    lastDigest: input.digest,
    lastPaidAt: input.now ?? Date.now(),
  };
  await modelRouterStore(input.env).put(EARNINGS_PREFIX + input.providerId, JSON.stringify(next));
  return next;
}

export async function resolvePayoutAddress(payout: string, env?: Env): Promise<string | null> {
  if (isSuiAddress(payout)) return payout;
  try {
    const lookup = await handleEnsLookup(payout, env);
    const sui = lookup.suiAddress
      ?? (typeof lookup.address === 'string' && isSuiAddress(lookup.address) ? lookup.address : undefined);
    return sui && isSuiAddress(sui) ? sui : null;
  } catch {
    return null;
  }
}

export async function handleProviderRegister(request: Request, env: Env, cors: Headers): Promise<Response> {
  if (request.method !== 'POST') {
    return new Response(JSON.stringify({ ok: false, error: 'Method not allowed' }), { status: 405, headers: cors });
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return new Response(JSON.stringify({ ok: false, error: 'Invalid JSON body' }), { status: 400, headers: cors });
  }
  const validated = validateProviderRegistration(body as Parameters<typeof validateProviderRegistration>[0]);
  if (!validated.ok) {
    const status = validated.reason === 'tos' || validated.reason === 'ssrf' ? 403 : 400;
    return new Response(JSON.stringify({ ok: false, reason: validated.reason, error: validated.message }), { status, headers: cors });
  }
  await putProvider(validated.provider, env);
  return new Response(JSON.stringify({ ok: true, provider: validated.provider, model: toOpenAiModelCard(validated.provider) }), { status: 201, headers: cors });
}

export async function handleModelsList(env: Env, cors: Headers): Promise<Response> {
  const providers = await listProviders(env);
  const workersAi = catalogWorkersAiGemma().map(toWorkersAiModelCard);
  return new Response(JSON.stringify({
    object: 'list',
    data: [...workersAi, ...providers.map(toOpenAiModelCard)],
    workersAi: {
      binding: Boolean(env.AI),
      engine: WORKERS_AI_ENGINE,
      models: workersAi,
    },
    byoKey: BYO_KEY_POLICY,
    tos: 'Cloudflare Workers AI Google Gemma (edge-native) and self-hosted open-weights engines can be listed. Consumer AI subscriptions are never proxied or resold.',
  }), { status: 200, headers: cors });
}

export function handleByoKey(cors: Headers): Response {
  return new Response(JSON.stringify({ ok: true, ...BYO_KEY_POLICY }), { status: 200, headers: cors });
}

export async function handleChatCompletions(
  request: Request,
  env: Env,
  cors: Headers,
  options: { now?: number; fetchImpl?: typeof fetch } = {},
): Promise<Response> {
  if (request.method !== 'POST') {
    return new Response(JSON.stringify({ ok: false, error: 'Method not allowed' }), { status: 405, headers: cors });
  }
  let body: {
    model?: string;
    engine?: string;
    messages?: Array<{ role?: string; content?: string }>;
    max_tokens?: number;
    payment?: string;
    xPayment?: string;
    agentCapId?: string;
    dryRun?: boolean;
  };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return new Response(JSON.stringify({ ok: false, error: 'Invalid JSON body' }), { status: 400, headers: cors });
  }
  const providers = await listProviders(env);
  const wantsWorkersAi = isWorkersAiEngine(body.engine ?? '')
    || isWorkersAiGemmaId(body.model ?? '')
    || body.model === WORKERS_AI_ENGINE;
  if (wantsWorkersAi) {
    return handleWorkersAiChatCompletions(request, env, cors, body, options);
  }
  const provider = body.model ? parseModelSelector(body.model, providers) : providers[0];
  if (!provider) {
    return new Response(JSON.stringify({ ok: false, error: 'Unknown or unregistered self-hosted model' }), { status: 404, headers: cors });
  }

  const amountUnits = quoteCompletionUnits({
    priceUsdcPer1kUnits: BigInt(provider.priceUsdcPer1kUnits),
    minChargeUsdcUnits: BigInt(provider.minChargeUsdcUnits),
    maxTokens: body.max_tokens,
  });
  const payTo = (await resolvePayoutAddress(provider.payoutAddress, env)) ?? (isSuiAddress(provider.payoutAddress) ? provider.payoutAddress : null);
  if (!payTo) {
    return new Response(JSON.stringify({ ok: false, error: 'Host payout alias could not be resolved to a Sui address' }), { status: 400, headers: cors });
  }

  const settled = await settleX402({
    request,
    env,
    resource: '/api/v1/chat/completions',
    network: provider.network,
    payTo,
    amountUnits,
    description: `Open-weights inference (${provider.engine} / ${provider.model}) paid in zero-fee Sui USDC to the host`,
    now: options.now,
    body: { payment: body.payment, xPayment: body.xPayment, agentCapId: body.agentCapId },
  });

  if (settled.status === 402) return x402ChallengeResponse(settled.challenge, cors);
  if (settled.status === 400) {
    return new Response(JSON.stringify({ ok: false, error: settled.error, reason: settled.reason }), { status: 400, headers: cors });
  }

  const earnings = await recordEarnings({
    providerId: provider.id,
    amount: BigInt(settled.response.amount),
    digest: settled.response.digest,
    now: options.now,
    env,
  });

  const prompt = (body.messages ?? []).map((m) => `${m.role ?? 'user'}: ${m.content ?? ''}`).join('\n');
  let completion = dryRunChatCompletion({
    model: body.model || `${provider.id}/${provider.model}`,
    provider,
    promptTokens: Math.max(1, Math.ceil(prompt.length / 4)),
    completion: `Dry-run completion from self-hosted ${provider.engine} model ${provider.model}. Payment of ${settled.response.amount} USDC units settled to ${payTo} via 0x2::balance::send_funds (zero Sui gas).`,
    paidUsdcUnits: settled.response.amount,
  });

  const shouldForward = body.dryRun !== true && Boolean(options.fetchImpl || globalThis.fetch);
  if (shouldForward && body.dryRun !== true) {
    const forwarded = await tryForwardToHost(provider, body, options.fetchImpl ?? fetch);
    if (forwarded) completion = forwarded;
  }

  const bodyOut = { ...completion, payment: settled.response, earnings };
  return x402PaidResponse(bodyOut, settled.response, cors);
}

async function tryForwardToHost(
  provider: RegisteredModelProvider,
  body: { messages?: Array<{ role?: string; content?: string }>; max_tokens?: number; model?: string },
  fetchImpl: typeof fetch,
): Promise<Record<string, unknown> | null> {
  try {
    const response = await fetchImpl(provider.endpointUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: provider.model,
        messages: body.messages ?? [],
        max_tokens: body.max_tokens,
        stream: false,
      }),
    });
    if (!response.ok) return null;
    const json = await response.json() as Record<string, unknown>;
    return { ...json, settlement: { mode: 'forwarded', engine: provider.engine, payTo: provider.payoutAddress, gasless: true } };
  } catch {
    return null;
  }
}


async function handleWorkersAiChatCompletions(
  request: Request,
  env: Env,
  cors: Headers,
  body: {
    model?: string;
    messages?: Array<{ role?: string; content?: string }>;
    max_tokens?: number;
    payment?: string;
    xPayment?: string;
    agentCapId?: string;
    dryRun?: boolean;
  },
  options: { now?: number; fetchImpl?: typeof fetch },
): Promise<Response> {
  const modelId = isWorkersAiGemmaId(body.model ?? '') ? body.model! : DEFAULT_WORKERS_AI_GEMMA;
  const catalog = workersAiGemmaModel(modelId);
  if (!catalog || catalog.status === 'deprecated') {
    return new Response(JSON.stringify({
      ok: false,
      error: catalog
        ? `${modelId} was deprecated on ${catalog.deprecatedOn} and is not routed.`
        : `Unknown Cloudflare Workers AI Gemma model '${body.model}'.`,
    }), { status: 410, headers: cors });
  }
  const amountUnits = quoteCompletionUnits({
    priceUsdcPer1kUnits: parseUsdcAmountToUnits(catalog.priceUsdcPer1kTokens) ?? MIN_USDC_BASE_UNITS,
    minChargeUsdcUnits: MIN_USDC_BASE_UNITS,
    maxTokens: body.max_tokens,
  });
  const payTo = merchantFor(env);
  if (!isSuiAddress(payTo)) {
    return new Response(JSON.stringify({ ok: false, error: 'Worker payout address is not a Sui address' }), { status: 400, headers: cors });
  }
  const settled = await settleX402({
    request,
    env,
    resource: '/api/v1/chat/completions',
    network: 'sui:mainnet',
    payTo,
    amountUnits,
    description: `Cloudflare Workers AI (${modelId}) paid in zero-fee Sui USDC`,
    now: options.now,
    body: { payment: body.payment, xPayment: body.xPayment, agentCapId: body.agentCapId },
  });
  if (settled.status === 402) return x402ChallengeResponse(settled.challenge, cors);
  if (settled.status === 400) {
    return new Response(JSON.stringify({ ok: false, error: settled.error, reason: settled.reason }), { status: 400, headers: cors });
  }

  const prompt = (body.messages ?? []).map((m) => `${m.role ?? 'user'}: ${m.content ?? ''}`).join('\n');
  let completion: Record<string, unknown> = dryRunChatCompletion({
    model: modelId,
    provider: {
      id: 'cloudflare-workers-ai',
      model: modelId,
      engine: 'ollama',
      endpointUrl: 'https://workers.ai',
      payoutAddress: payTo,
      priceUsdcPer1kUnits: (parseUsdcAmountToUnits(catalog.priceUsdcPer1kTokens) ?? MIN_USDC_BASE_UNITS).toString(),
      minChargeUsdcUnits: MIN_USDC_BASE_UNITS.toString(),
      network: 'sui:mainnet',
      attestedSelfHosted: true,
    } as unknown as RegisteredModelProvider,
    promptTokens: Math.max(1, Math.ceil(prompt.length / 4)),
    completion: `Dry-run Cloudflare Workers AI completion from ${modelId}. Payment of ${settled.response.amount} USDC units settled via 0x2::balance::send_funds.`,
    paidUsdcUnits: settled.response.amount,
  });

  if (body.dryRun !== true && env.AI) {
    try {
      const result = await env.AI.run(modelId, {
        messages: (body.messages ?? []).map((m) => ({ role: m.role ?? 'user', content: m.content ?? '' })),
        max_tokens: body.max_tokens,
      });
      const text = extractWorkersAiText(result);
      if (text) {
        completion = {
          id: `cf-${Date.now().toString(36)}`,
          object: 'chat.completion',
          created: Math.floor((options.now ?? Date.now()) / 1000),
          model: modelId,
          engine: WORKERS_AI_ENGINE,
          choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
        };
      }
    } catch (error) {
      completion = {
        ...completion,
        engine: WORKERS_AI_ENGINE,
        warning: error instanceof Error ? error.message : 'Workers AI run failed; returning dry-run text.',
      };
    }
  } else if (body.dryRun !== true && !env.AI) {
    completion = {
      ...completion,
      engine: WORKERS_AI_ENGINE,
      warning: 'Workers AI binding is not attached on this Worker. Quote and settlement still work; inference needs the AI binding permission.',
    };
  }

  return x402PaidResponse({ ...completion, payment: settled.response, engine: WORKERS_AI_ENGINE, workersAi: Boolean(env.AI) }, settled.response, cors);
}

function extractWorkersAiText(result: unknown): string | null {
  if (!result) return null;
  if (typeof result === 'string') return result;
  if (typeof result === 'object') {
    const rec = result as Record<string, unknown>;
    if (typeof rec.response === 'string') return rec.response;
    if (typeof rec.result === 'string') return rec.result;
    const choices = rec.choices as Array<{ message?: { content?: string } }> | undefined;
    const content = choices?.[0]?.message?.content;
    if (typeof content === 'string') return content;
  }
  return null;
}
