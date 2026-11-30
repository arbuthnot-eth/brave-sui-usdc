/**
 * ToS-compliant open-weights model hosting over x402 Sui USDC.
 *
 * Only self-hosted open-weights engines may register (ollama, vllm,
 * llama.cpp, sglang, nautilus-tee). Consumer subscription hosts are
 * rejected. Official metered API keys (for example an OpenRouter key)
 * are used only inside the user's official client — this Worker never
 * stores or proxies those keys.
 */

import { MIN_USDC_BASE_UNITS, USDC_DECIMALS } from './config';
import { isSuiAddress } from './x402';

export const MODEL_ENGINES = ['ollama', 'vllm', 'llama.cpp', 'sglang', 'nautilus-tee'] as const;
export type ModelEngine = (typeof MODEL_ENGINES)[number];

export const BYO_KEY_POLICY = {
  mode: 'client-direct' as const,
  officialOpenRouter: 'https://openrouter.ai/api/v1/chat/completions',
  officialOpenaiCompatibleHint: 'Use your official provider SDK or client. Pass the key only to that vendor.',
  note: 'Bring-your-own metered API keys stay in the official app. This Worker never stores, logs, or proxies those keys, and it never scrapes a consumer AI subscription.',
};

/** Consumer subscription / resale hosts that must never be registered as “self-hosted”. */
export const REJECTED_CONSUMER_AI_HOSTS = [
  'claude.ai',
  'anthropic.com',
  'chatgpt.com',
  'chat.openai.com',
  'openai.com',
  'cursor.com',
  'cursor.sh',
  'anysphere.inc',
  'gemini.google.com',
  'aistudio.google.com',
  'generativelanguage.googleapis.com',
  'bard.google.com',
  'copilot.microsoft.com',
  'githubcopilot.com',
  'copilot.github.com',
  'openrouter.ai',
  'perplexity.ai',
  'poe.com',
  'you.com',
  'x.ai',
  'grok.x.ai',
  'chat.deepseek.com',
  'chat.mistral.ai',
  'lechat.mistral.ai',
  'groq.com',
  'console.groq.com',
] as const;

export interface ProviderRegistrationInput {
  id: string;
  model: string;
  engine: string;
  endpointUrl: string;
  payoutAddress: string;
  priceUsdcPer1kTokens: string | number;
  /** When per-1k price is below 0.01 USDC, the billed batch must still be >= 0.01 USDC. */
  minChargeUsdcUnits?: string | number;
  nautilusEnclaveKeyHex?: string;
  selfHostedAttestation?: boolean;
  network?: 'sui:mainnet' | 'sui:testnet' | 'mainnet' | 'testnet';
}

export interface RegisteredModelProvider {
  id: string;
  model: string;
  engine: ModelEngine;
  endpointUrl: string;
  payoutAddress: string;
  priceUsdcPer1kTokens: string;
  priceUsdcPer1kUnits: string;
  minChargeUsdcUnits: string;
  nautilusEnclaveKeyHex?: string;
  nautilusAttested: boolean;
  selfHostedAttestation: true;
  network: 'sui:mainnet' | 'sui:testnet';
  createdAt: number;
}

export type ProviderValidationFailure =
  | 'id'
  | 'model'
  | 'engine'
  | 'endpoint'
  | 'ssrf'
  | 'tos'
  | 'payout'
  | 'price'
  | 'attestation';

export type ProviderValidationResult =
  | { ok: true; provider: RegisteredModelProvider }
  | { ok: false; reason: ProviderValidationFailure; message: string };

export function isModelEngine(value: string): value is ModelEngine {
  return (MODEL_ENGINES as readonly string[]).includes(value);
}

export function hostnameOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

export function isRejectedConsumerAiHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  return REJECTED_CONSUMER_AI_HOSTS.some((blocked) => host === blocked || host.endsWith(`.${blocked}`));
}

export function isPrivateOrLocalHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[/, '').replace(/\]$/, '');
  if (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host === '0.0.0.0' ||
    host === '::' ||
    host === '169.254.169.254' ||
    host === 'metadata.google.internal' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.localhost')
  ) {
    return true;
  }
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const oct = ipv4.slice(1).map(Number);
    if (oct.some((n) => n > 255)) return true;
    const [a, b] = oct;
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  if (host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('::ffff:127.')) {
    return true;
  }
  return false;
}

export function isSsrfSafeHttpsUrl(raw: string): { ok: true; url: URL } | { ok: false; reason: 'endpoint' | 'ssrf'; message: string } {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: 'endpoint', message: 'endpointUrl must be a valid HTTPS URL' };
  }
  if (url.protocol !== 'https:') {
    return { ok: false, reason: 'endpoint', message: 'endpointUrl must be HTTPS (self-hosted open-weights only)' };
  }
  if (url.username || url.password) {
    return { ok: false, reason: 'ssrf', message: 'endpointUrl must not include credentials' };
  }
  if (isPrivateOrLocalHostname(url.hostname)) {
    return { ok: false, reason: 'ssrf', message: 'endpointUrl must not point at a private, loopback, or metadata address' };
  }
  return { ok: true, url };
}

export function isPayoutAddress(value: string): boolean {
  const trimmed = value.trim();
  if (isSuiAddress(trimmed)) return true;
  return /^[a-z0-9.-]+\.(eth|sui)$/i.test(trimmed);
}

export function parseUsdcAmountToUnits(value: string | number): bigint | null {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) return null;
    return BigInt(Math.round(value * 10 ** USDC_DECIMALS));
  }
  const text = value.trim();
  if (!text) return null;
  if (/^[0-9]+$/.test(text)) {
    const asUnits = BigInt(text);
    // Bare integers >= 1000 are treated as base units; smaller values are USDC coins
    // so that "0.01" and "10000" both work. "1" means 1 USDC.
    if (text.includes('.')) return null;
    if (asUnits >= MIN_USDC_BASE_UNITS && text.length >= 5) return asUnits;
    return asUnits * 10n ** BigInt(USDC_DECIMALS);
  }
  if (!/^[0-9]+(\.[0-9]+)?$/.test(text)) return null;
  const [whole, frac = ''] = text.split('.');
  const fracPadded = (frac + '000000').slice(0, USDC_DECIMALS);
  return BigInt(whole) * 10n ** BigInt(USDC_DECIMALS) + BigInt(fracPadded);
}

export function quoteCompletionUnits(input: {
  priceUsdcPer1kUnits: bigint;
  minChargeUsdcUnits: bigint;
  maxTokens?: number;
}): bigint {
  const tokens = Math.max(1, Math.floor(input.maxTokens ?? 1_024));
  const raw = (input.priceUsdcPer1kUnits * BigInt(tokens) + 999n) / 1000n;
  const billed = raw < input.minChargeUsdcUnits ? input.minChargeUsdcUnits : raw;
  return billed < MIN_USDC_BASE_UNITS ? MIN_USDC_BASE_UNITS : billed;
}

export function validateProviderRegistration(
  input: ProviderRegistrationInput,
  now = Date.now(),
): ProviderValidationResult {
  const id = input.id?.trim() ?? '';
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{1,62}[a-zA-Z0-9]$/.test(id)) {
    return { ok: false, reason: 'id', message: 'id must be 3–64 letters, numbers, dots, underscores, or hyphens' };
  }
  const model = input.model?.trim() ?? '';
  if (model.length < 1 || model.length > 128) {
    return { ok: false, reason: 'model', message: 'model is required' };
  }
  if (!isModelEngine(input.engine)) {
    return { ok: false, reason: 'engine', message: `engine must be one of: ${MODEL_ENGINES.join(', ')}` };
  }
  if (input.selfHostedAttestation !== true) {
    return { ok: false, reason: 'attestation', message: 'selfHostedAttestation: true is required — only self-hosted open-weights hosts may register' };
  }

  const safe = isSsrfSafeHttpsUrl(input.endpointUrl);
  if (!safe.ok) return { ok: false, reason: safe.reason, message: safe.message };
  if (isRejectedConsumerAiHost(safe.url.hostname)) {
    return {
      ok: false,
      reason: 'tos',
      message: `Refusing to register ${safe.url.hostname}: consumer AI subscriptions cannot be proxied, scraped, or resold. Host open-weights yourself, or use a BYO key in the official client.`,
    };
  }

  const payout = input.payoutAddress?.trim() ?? '';
  if (!isPayoutAddress(payout)) {
    return { ok: false, reason: 'payout', message: 'payoutAddress must be a Sui address or a .eth / .sui alias' };
  }

  const per1k = parseUsdcAmountToUnits(input.priceUsdcPer1kTokens);
  if (per1k === null || per1k < 0n) {
    return { ok: false, reason: 'price', message: 'priceUsdcPer1kTokens must be a non-negative USDC amount' };
  }
  const minCharge = input.minChargeUsdcUnits !== undefined
    ? parseUsdcAmountToUnits(input.minChargeUsdcUnits)
    : (per1k >= MIN_USDC_BASE_UNITS ? per1k : MIN_USDC_BASE_UNITS);
  if (minCharge === null || minCharge < MIN_USDC_BASE_UNITS) {
    return { ok: false, reason: 'price', message: 'A completion must bill at least 0.01 USDC (protocol-gasless send_funds minimum), even when micro-metered' };
  }

  const network = input.network === 'sui:mainnet' || input.network === 'mainnet' ? 'sui:mainnet' : 'sui:testnet';
  const key = input.nautilusEnclaveKeyHex?.trim();
  return {
    ok: true,
    provider: {
      id,
      model,
      engine: input.engine,
      endpointUrl: safe.url.toString(),
      payoutAddress: payout,
      priceUsdcPer1kTokens: (Number(per1k) / 10 ** USDC_DECIMALS).toString(),
      priceUsdcPer1kUnits: per1k.toString(),
      minChargeUsdcUnits: minCharge.toString(),
      nautilusEnclaveKeyHex: key || undefined,
      nautilusAttested: Boolean(key),
      selfHostedAttestation: true,
      network,
      createdAt: now,
    },
  };
}

export interface OpenAiModelCard {
  id: string;
  object: 'model';
  created: number;
  owned_by: string;
  engine: ModelEngine;
  pricing: {
    currency: 'USDC';
    per_1k_tokens: string;
    min_charge_usdc_units: string;
  };
  payoutAddress: string;
  nautilusAttested: boolean;
  selfHosted: true;
}

export function toOpenAiModelCard(provider: RegisteredModelProvider): OpenAiModelCard {
  return {
    id: `${provider.id}/${provider.model}`,
    object: 'model',
    created: Math.floor(provider.createdAt / 1000),
    owned_by: provider.id,
    engine: provider.engine,
    pricing: {
      currency: 'USDC',
      per_1k_tokens: provider.priceUsdcPer1kTokens,
      min_charge_usdc_units: provider.minChargeUsdcUnits,
    },
    payoutAddress: provider.payoutAddress,
    nautilusAttested: provider.nautilusAttested,
    selfHosted: true,
  };
}

export function parseModelSelector(model: string, providers: readonly RegisteredModelProvider[]): RegisteredModelProvider | undefined {
  const trimmed = model.trim();
  return providers.find((p) => `${p.id}/${p.model}` === trimmed || p.id === trimmed || p.model === trimmed);
}

export function dryRunChatCompletion(input: {
  model: string;
  provider: RegisteredModelProvider;
  promptTokens?: number;
  completion: string;
  paidUsdcUnits: string;
}): Record<string, unknown> {
  const now = Math.floor(Date.now() / 1000);
  return {
    id: `chatcmpl-${input.provider.id}-${now}`,
    object: 'chat.completion',
    created: now,
    model: input.model,
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: input.completion },
        finish_reason: 'stop',
      },
    ],
    usage: {
      prompt_tokens: input.promptTokens ?? 0,
      completion_tokens: Math.max(1, Math.ceil(input.completion.length / 4)),
      total_tokens: (input.promptTokens ?? 0) + Math.max(1, Math.ceil(input.completion.length / 4)),
    },
    settlement: {
      currency: 'USDC',
      amountUsdcUnits: input.paidUsdcUnits,
      payTo: input.provider.payoutAddress,
      engine: input.provider.engine,
      gasless: true,
      mode: 'dry-run',
    },
  };
}
