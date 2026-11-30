/**
 * Official Cloudflare Workers AI Google Gemma catalog.
 *
 * Model IDs are taken from public Cloudflare docs
 * (https://developers.cloudflare.com/workers-ai/models/) as of 2026-11-30.
 * Account `Workers AI:Read` is not required to list these IDs.
 *
 * Current (not deprecated):
 *   - @cf/google/gemma-4-26b-a4b-it
 *   - @cf/aisingapore/gemma-sea-lion-v4-27b-it  (Gemma-family, SEA-LION)
 *
 * Deprecated (do not route new traffic; kept for honest catalog notes):
 *   - @cf/google/gemma-3-12b-it          (deprecated 2026-05-30)
 *   - @cf/google/gemma-7b-it-lora        (deprecated 2026-11-20)
 *   - @cf/google/gemma-2b-it-lora        (deprecated 2026-11-20)
 */
export const WORKERS_AI_ENGINE = 'cloudflare-workers-ai' as const;
export type WorkersAiEngine = typeof WORKERS_AI_ENGINE;

export const WORKERS_AI_TARGET = 'cloudflare-workers-ai' as const;

export const DEFAULT_WORKERS_AI_GEMMA = '@cf/google/gemma-4-26b-a4b-it';

export interface WorkersAiGemmaModel {
  id: string;
  name: string;
  family: 'gemma-4' | 'gemma-3' | 'gemma-2' | 'gemma-sea-lion';
  status: 'current' | 'deprecated';
  deprecatedOn?: string;
  contextWindow: number;
  docs: string;
  /** Strawman x402 price floor per 1k tokens (USDC). Independent of CF unit pricing. */
  priceUsdcPer1kTokens: string;
}

export const WORKERS_AI_GEMMA_MODELS: readonly WorkersAiGemmaModel[] = [
  {
    id: '@cf/google/gemma-4-26b-a4b-it',
    name: 'Gemma 4 26B A4B IT',
    family: 'gemma-4',
    status: 'current',
    contextWindow: 256_000,
    docs: 'https://developers.cloudflare.com/workers-ai/models/gemma-4-26b-a4b-it/',
    priceUsdcPer1kTokens: '0.01',
  },
  {
    id: '@cf/aisingapore/gemma-sea-lion-v4-27b-it',
    name: 'SEA-LION V4 27B IT (Gemma family)',
    family: 'gemma-sea-lion',
    status: 'current',
    contextWindow: 128_000,
    docs: 'https://developers.cloudflare.com/workers-ai/models/gemma-sea-lion-v4-27b-it/',
    priceUsdcPer1kTokens: '0.015',
  },
] as const;

export const WORKERS_AI_GEMMA_DEPRECATED: readonly WorkersAiGemmaModel[] = [
  {
    id: '@cf/google/gemma-3-12b-it',
    name: 'Gemma 3 12B IT',
    family: 'gemma-3',
    status: 'deprecated',
    deprecatedOn: '2026-05-30',
    contextWindow: 80_000,
    docs: 'https://developers.cloudflare.com/workers-ai/models/gemma-3-12b-it/',
    priceUsdcPer1kTokens: '0.015',
  },
  {
    id: '@cf/google/gemma-7b-it-lora',
    name: 'Gemma 7B IT LoRA',
    family: 'gemma-2',
    status: 'deprecated',
    deprecatedOn: '2026-11-20',
    contextWindow: 8_192,
    docs: 'https://developers.cloudflare.com/workers-ai/models/gemma-7b-it-lora/',
    priceUsdcPer1kTokens: '0.01',
  },
  {
    id: '@cf/google/gemma-2b-it-lora',
    name: 'Gemma 2B IT LoRA',
    family: 'gemma-2',
    status: 'deprecated',
    deprecatedOn: '2026-11-20',
    contextWindow: 8_192,
    docs: 'https://developers.cloudflare.com/workers-ai/models/gemma-2b-it-lora/',
    priceUsdcPer1kTokens: '0.01',
  },
] as const;

export function isWorkersAiEngine(value: string): value is WorkersAiEngine {
  return value === WORKERS_AI_ENGINE;
}

export function isCurrentWorkersAiGemma(id: string): boolean {
  return WORKERS_AI_GEMMA_MODELS.some((model) => model.id === id);
}

export function isWorkersAiGemmaId(id: string): boolean {
  return isCurrentWorkersAiGemma(id) || WORKERS_AI_GEMMA_DEPRECATED.some((model) => model.id === id);
}

export function workersAiGemmaModel(id: string): WorkersAiGemmaModel | undefined {
  return WORKERS_AI_GEMMA_MODELS.find((model) => model.id === id)
    ?? WORKERS_AI_GEMMA_DEPRECATED.find((model) => model.id === id);
}

export function catalogWorkersAiGemma(options: { includeDeprecated?: boolean } = {}): WorkersAiGemmaModel[] {
  return options.includeDeprecated
    ? [...WORKERS_AI_GEMMA_MODELS, ...WORKERS_AI_GEMMA_DEPRECATED]
    : [...WORKERS_AI_GEMMA_MODELS];
}

export function toWorkersAiModelCard(model: WorkersAiGemmaModel): {
  id: string;
  object: 'model';
  created: number;
  owned_by: 'cloudflare-workers-ai';
  engine: WorkersAiEngine;
  status: 'current' | 'deprecated';
  deprecatedOn?: string;
  contextWindow: number;
  docs: string;
  priceUsdcPer1kTokens: string;
  settlement: 'x402-zero-fee-sui-usdc';
} {
  return {
    id: model.id,
    object: 'model',
    created: 0,
    owned_by: 'cloudflare-workers-ai',
    engine: WORKERS_AI_ENGINE,
    status: model.status,
    deprecatedOn: model.deprecatedOn,
    contextWindow: model.contextWindow,
    docs: model.docs,
    priceUsdcPer1kTokens: model.priceUsdcPer1kTokens,
    settlement: 'x402-zero-fee-sui-usdc',
  };
}
