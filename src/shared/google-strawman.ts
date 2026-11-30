/**
 * Google Strawman pay-for-inference and local compute rental.
 *
 * ToS-compliant by construction:
 *   - Self-hosted open-weights Gemma (ollama / vllm / llama.cpp / sglang /
 *     nautilus-tee) can be quoted and paid in zero-fee Sui USDC via x402.
 *   - BYO official Google AI Studio / Gemini API keys are personal-use only:
 *     they stay on the device, are never stored or proxied by the Worker, and
 *     never earn an x402 payout for "reselling Gemini".
 *   - Consumer Google One / Gemini Advanced web sessions, cookies, or
 *     unofficial scrapers are rejected.
 */
import { MIN_USDC_BASE_UNITS } from './config';
import {
  isModelEngine,
  isRejectedConsumerAiHost,
  MODEL_ENGINES,
  quoteCompletionUnits,
  parseUsdcAmountToUnits,
  type ModelEngine,
} from './model-router';
import {
  DEFAULT_WORKERS_AI_GEMMA,
  WORKERS_AI_ENGINE,
  WORKERS_AI_TARGET,
  catalogWorkersAiGemma,
  isWorkersAiEngine,
  isWorkersAiGemmaId,
  workersAiGemmaModel,
  type WorkersAiEngine,
} from './workers-ai-gemma';
import { inspectGaslessUsdcTx, type InspectPreview } from './tx-inspect';
import { formatUsdcAmount, parseUsdc } from './usdc';
import {
  evaluateWalletFirewall,
  policyFromStored,
  type FirewallEvaluation,
  type StoredFirewall,
} from './walletFirewall';
import { DEFAULT_X402_PAY_TO, type X402Network } from './x402';

export const GOOGLE_STRAWMAN_MODELS = [
  'gemma-3-27b-it',
  'gemma-3-12b-it',
  'gemma-3-4b-it',
  'gemma-2-27b-it',
] as const;

export type GoogleStrawmanModel = (typeof GOOGLE_STRAWMAN_MODELS)[number] | 'custom';

export const RENTAL_DURATIONS = ['15m', '1h', '4h'] as const;
export type RentalDuration = (typeof RENTAL_DURATIONS)[number];

export const STRAWMAN_TARGETS = ['local-gemma', 'byo-gemini', 'cloudflare-workers-ai'] as const;
export type StrawmanTarget = (typeof STRAWMAN_TARGETS)[number];

/** USDC per 1k tokens for the built-in local Gemma catalog. */
export const GEMMA_PRICE_PER_1K_USDC: Record<string, string> = {
  'gemma-3-27b-it': '0.02',
  'gemma-3-12b-it': '0.015',
  'gemma-3-4b-it': '0.01',
  'gemma-2-27b-it': '0.02',
  custom: '0.01',
};

/** Fixed zero-fee USDC lease prices (must stay >= 0.01 USDC). */
export const RENTAL_PRICE_USDC: Record<RentalDuration, string> = {
  '15m': '0.05',
  '1h': '0.15',
  '4h': '0.50',
};

export const RENTAL_DURATION_MS: Record<RentalDuration, number> = {
  '15m': 15 * 60_000,
  '1h': 60 * 60_000,
  '4h': 4 * 60 * 60_000,
};

const CONSUMER_SESSION_HINTS = [
  'google one',
  'google-one',
  'gemini advanced',
  'gemini-advanced',
  'gemini web session',
  'consumer-session',
  'sid=',
  'sessionid=',
  '__secure-1psid',
  'sapisid=',
];

export type StrawmanQuoteRequest = {
  mode: 'inference' | 'rental';
  target?: string;
  model?: string;
  engine?: string;
  maxTokens?: number;
  duration?: string;
  endpointUrl?: string;
  consumerSession?: string;
  googleOneCookie?: string;
  from?: string;
  payTo?: string;
  network?: 'mainnet' | 'testnet' | X402Network;
  knownAddresses?: string[];
  firewall?: StoredFirewall | null;
};

export type StrawmanQuote =
  | {
      ok: true;
      mode: 'inference' | 'rental';
      target: StrawmanTarget;
      model: string;
      engine?: ModelEngine | WorkersAiEngine;
      billable: boolean;
      amountUsdc: string;
      amountBaseUnits: string;
      payTo: string | null;
      network: 'mainnet' | 'testnet';
      autoSign: false;
      tos: string;
      resource: string;
      duration?: RentalDuration;
      durationMs?: number;
      maxTokens?: number;
      preview?: InspectPreview;
      digest?: string;
      firewall?: FirewallEvaluation;
      note?: string;
    }
  | {
      ok: false;
      error: string;
      code: 'TOS' | 'INVALID_ARGUMENT' | 'NAME_REJECTED' | 'INSPECT_FAILED';
    };

export function isGoogleStrawmanModel(value: string): boolean {
  return (GOOGLE_STRAWMAN_MODELS as readonly string[]).includes(value) || value === 'custom';
}

export function isRentalDuration(value: string): value is RentalDuration {
  return (RENTAL_DURATIONS as readonly string[]).includes(value);
}

export function isStrawmanTarget(value: string): value is StrawmanTarget {
  return (STRAWMAN_TARGETS as readonly string[]).includes(value);
}

export function networkToSui(network?: string): 'mainnet' | 'testnet' {
  if (network === 'sui:testnet' || network === 'testnet') return 'testnet';
  return 'mainnet';
}

/**
 * Reject consumer Google / Gemini session proxying. Official Gemini API
 * keys are not accepted as a "provider endpoint" here — they are personal.
 */
export function rejectConsumerGoogleProxy(input: {
  target?: string;
  engine?: string;
  model?: string;
  endpointUrl?: string;
  consumerSession?: string;
  googleOneCookie?: string;
}): { ok: true } | { ok: false; error: string; code: 'TOS' } {
  const blob = [
    input.target,
    input.engine,
    input.model,
    input.endpointUrl,
    input.consumerSession,
    input.googleOneCookie,
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();

  if (input.googleOneCookie || input.consumerSession) {
    return {
      ok: false,
      code: 'TOS',
      error: 'Refusing a consumer Google One / Gemini Advanced session or cookie. This wallet does not proxy or resell Google consumer subscriptions. Host Gemma yourself, or use a BYO official Gemini API key locally (personal use only).',
    };
  }
  if (CONSUMER_SESSION_HINTS.some((hint) => blob.includes(hint))) {
    return {
      ok: false,
      code: 'TOS',
      error: 'Refusing a consumer Google / Gemini web session. Only self-hosted open-weights Gemma (ollama, vllm, llama.cpp, sglang, nautilus-tee) can earn x402 USDC, and official Gemini API keys stay on-device.',
    };
  }
  if (input.endpointUrl) {
    try {
      const host = new URL(input.endpointUrl).hostname;
      if (isRejectedConsumerAiHost(host)) {
        return {
          ok: false,
          code: 'TOS',
          error: `Refusing to use ${host} as a paid inference or rental provider. Consumer Google / Gemini web and unofficial resale hosts cannot be proxied.`,
        };
      }
    } catch {
      /* invalid URL is handled by callers that require one */
    }
  }
  const engine = (input.engine ?? '').trim();
  if (engine && !isModelEngine(engine) && !isWorkersAiEngine(engine) && engine !== 'byo-gemini' && engine !== 'official-gemini') {
    return {
      ok: false,
      code: 'TOS',
      error: `Engine '${engine}' is not a self-hosted open-weights engine or Cloudflare Workers AI. Allowed: ${MODEL_ENGINES.join(', ')}, ${WORKERS_AI_ENGINE}, or BYO official Gemini (personal, local only).`,
    };
  }
  return { ok: true };
}

function attachInspectAndFirewall(
  quote: Extract<StrawmanQuote, { ok: true }>,
  input: StrawmanQuoteRequest,
): StrawmanQuote {
  if (!quote.billable || !quote.payTo || !input.from) return quote;
  const inspected = inspectGaslessUsdcTx({
    sender: input.from,
    recipient: quote.payTo,
    amount: quote.amountUsdc,
    network: quote.network,
    rejectSelfTransfer: true,
    knownAddresses: input.knownAddresses ?? [input.from],
  });
  if (!inspected.ok) {
    return { ok: false, error: inspected.error, code: inspected.code === 'NAME_REJECTED' ? 'NAME_REJECTED' : 'INSPECT_FAILED' };
  }
  const firstTime = !(input.knownAddresses ?? []).some((a) => a.toLowerCase() === quote.payTo!.toLowerCase());
  const policy = policyFromStored(input.firewall ?? null, firstTime);
  if (input.from && !policy.trustedRecipients.includes(input.from)) {
    policy.trustedRecipients = [...policy.trustedRecipients, input.from];
  }
  const firewall = evaluateWalletFirewall({
    amountBaseUnits: BigInt(quote.amountBaseUnits),
    target: '0x2::balance::send_funds',
    recipient: inspected.preview.recipient,
    policy,
  });
  return {
    ...quote,
    preview: inspected.preview,
    digest: inspected.preview.digest,
    firewall,
  };
}

export function quoteGoogleStrawman(input: StrawmanQuoteRequest): StrawmanQuote {
  const tos = rejectConsumerGoogleProxy(input);
  if (!tos.ok) return tos;

  const targetRaw = (input.target ?? (isWorkersAiEngine(input.engine ?? '') ? WORKERS_AI_TARGET : 'local-gemma')).trim();
  if (!isStrawmanTarget(targetRaw)) {
    return { ok: false, error: 'Target must be local-gemma, byo-gemini, or cloudflare-workers-ai.', code: 'INVALID_ARGUMENT' };
  }
  const mode = input.mode;
  const network = networkToSui(input.network);
  const defaultModel = targetRaw === WORKERS_AI_TARGET
    ? DEFAULT_WORKERS_AI_GEMMA
    : (mode === 'inference' ? 'gemma-3-12b-it' : 'gemma-3-4b-it');
  const model = (input.model ?? defaultModel).trim();
  if (targetRaw === 'local-gemma' && !isGoogleStrawmanModel(model) && !model) {
    return { ok: false, error: 'A Gemma model id is required.', code: 'INVALID_ARGUMENT' };
  }
  if (targetRaw === WORKERS_AI_TARGET && !isWorkersAiGemmaId(model)) {
    return { ok: false, error: `Unknown Cloudflare Workers AI Gemma model '${model}'.`, code: 'INVALID_ARGUMENT' };
  }

  const tosNote = 'Self-hosted open-weights Gemma may be paid in zero-fee Sui USDC. Official Gemini API keys are personal-use only and are never stored or proxied. Consumer Google subscriptions are rejected.';

  if (targetRaw === 'byo-gemini' && mode === 'inference') {
    return {
      ok: true,
      mode,
      target: targetRaw,
      model: model || 'gemini-official',
      billable: false,
      amountUsdc: '0.00',
      amountBaseUnits: '0',
      payTo: null,
      network,
      autoSign: false,
      tos: tosNote,
      resource: '/api/v1/byo-key',
      maxTokens: input.maxTokens,
      note: 'BYO official Google AI Studio / Gemini API key stays on this device. Pay Google through the official API. This Worker never stores, logs, or proxies that key, and it does not charge a resale fee.',
    };
  }

  const payTo = (input.payTo ?? DEFAULT_X402_PAY_TO).trim();
  if (mode === 'inference') {
    const defaultEngine = targetRaw === WORKERS_AI_TARGET ? WORKERS_AI_ENGINE : 'ollama';
    const engineRaw = (input.engine ?? defaultEngine).trim();
    if (targetRaw === WORKERS_AI_TARGET) {
      if (engineRaw && !isWorkersAiEngine(engineRaw)) {
        return { ok: false, error: `engine must be ${WORKERS_AI_ENGINE} for the Cloudflare Edge Plane.`, code: 'INVALID_ARGUMENT' };
      }
    } else if (!isModelEngine(engineRaw)) {
      return { ok: false, error: `engine must be one of: ${MODEL_ENGINES.join(', ')}`, code: 'INVALID_ARGUMENT' };
    }
    const workersPrice = workersAiGemmaModel(model)?.priceUsdcPer1kTokens;
    const per1k = parseUsdcAmountToUnits(
      targetRaw === WORKERS_AI_TARGET
        ? (workersPrice ?? '0.01')
        : (GEMMA_PRICE_PER_1K_USDC[model] ?? GEMMA_PRICE_PER_1K_USDC.custom),
    ) ?? MIN_USDC_BASE_UNITS;
    const units = quoteCompletionUnits({
      priceUsdcPer1kUnits: per1k,
      minChargeUsdcUnits: MIN_USDC_BASE_UNITS,
      maxTokens: input.maxTokens,
    });
    const amountUsdc = formatUsdcAmount(units).replace(/ USDC$/, '');
    const engine = (isWorkersAiEngine(engineRaw) || isModelEngine(engineRaw) ? engineRaw : 'ollama');
    return attachInspectAndFirewall({
      ok: true,
      mode,
      target: targetRaw,
      model,
      engine,
      billable: true,
      amountUsdc,
      amountBaseUnits: units.toString(),
      payTo,
      network,
      autoSign: false,
      tos: tosNote,
      resource: '/api/v1/chat/completions',
      maxTokens: Math.max(1, Math.floor(input.maxTokens ?? 1_024)),
      note: targetRaw === WORKERS_AI_TARGET
        ? 'Pay-per-inference against Cloudflare Workers AI Google Gemma at the edge. Settled in zero-fee Sui USDC. Nothing is signed until you approve the confirmation sheet.'
        : 'Pay-per-inference against a self-hosted Google Gemma strawman. Nothing is signed until you approve the confirmation sheet.',
    }, input);
  }

  const duration = (input.duration ?? '1h').trim();
  if (!isRentalDuration(duration)) {
    return { ok: false, error: 'Duration must be 15m, 1h, or 4h.', code: 'INVALID_ARGUMENT' };
  }
  const units = parseUsdc(RENTAL_PRICE_USDC[duration]);
  const engine = targetRaw === 'byo-gemini'
    ? undefined
    : targetRaw === WORKERS_AI_TARGET
      ? WORKERS_AI_ENGINE
      : ((isModelEngine(input.engine ?? 'ollama') ? input.engine : 'ollama') as ModelEngine);
  return attachInspectAndFirewall({
    ok: true,
    mode: 'rental',
    target: targetRaw,
    model: targetRaw === 'byo-gemini' ? 'strawman-do-byo-gemini' : model,
    engine,
    billable: true,
    amountUsdc: RENTAL_PRICE_USDC[duration],
    amountBaseUnits: units.toString(),
    payTo,
    network,
    autoSign: false,
    tos: tosNote,
    resource: '/api/rentals/lease',
    duration,
    durationMs: RENTAL_DURATION_MS[duration],
    note: targetRaw === 'byo-gemini'
      ? 'This lease reserves a StrawmanAgentDO slot you can attach your official Gemini API key to locally. The key is never sent to the Worker. You are renting compute/state, not a Gemini subscription.'
      : targetRaw === WORKERS_AI_TARGET
        ? 'This lease reserves a Cloudflare Workers AI Google Gemma edge slot (StrawmanAgentDO SQLite + alarm) for the selected duration. Inference runs at the nearest colo when the AI binding is present.'
        : 'This lease reserves a dedicated local/edge Google Strawman slot (self-hosted Gemma or a StrawmanAgentDO backed by local Gemma) for the selected duration.',
  }, input);
}

export function catalogGoogleStrawman(): Array<{
  model: string;
  family: string;
  engines: readonly string[];
  priceUsdcPer1kTokens: string;
  rental: typeof RENTAL_PRICE_USDC;
  target?: string;
  status?: string;
  docs?: string;
}> {
  const local = GOOGLE_STRAWMAN_MODELS.map((model) => ({
    model,
    family: model.startsWith('gemma-3') ? 'gemma-3' : 'gemma-2',
    engines: MODEL_ENGINES as readonly string[],
    priceUsdcPer1kTokens: GEMMA_PRICE_PER_1K_USDC[model],
    rental: RENTAL_PRICE_USDC,
    target: 'local-gemma' as const,
    status: 'current',
  }));
  const edge = catalogWorkersAiGemma().map((model) => ({
    model: model.id,
    family: model.family,
    engines: [WORKERS_AI_ENGINE] as readonly string[],
    priceUsdcPer1kTokens: model.priceUsdcPer1kTokens,
    rental: RENTAL_PRICE_USDC,
    target: WORKERS_AI_TARGET,
    status: model.status,
    docs: model.docs,
  }));
  return [...local, ...edge];
}
