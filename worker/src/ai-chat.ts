/**
 * POST /api/ai/chat — Cloudflare Agent / tool-router entry point.
 *
 * Prefer Workers AI (`env.AI`) or OpenRouter (`env.OPENROUTER_API_KEY`) when
 * the operator has configured them. If those bindings/secrets are unset,
 * fall back to the deterministic grounded tool-router so the route never 500s.
 *
 * Vault plaintext is only used when the client opts in by sending `documents`.
 */

import {
  groundedAnswer,
  privacyModeFor,
  runLocalAiTurn,
  searchLocalIndex,
  type AiDocument,
  type AiToolCall,
  type AiToolResult,
  type AiTurnResult,
  type LocalAiContext,
} from '../../src/shared/local-ai';
import { handleEnsLookup } from './lookup';
import { getPublicTank } from './gas-tank';
import { challengeFor } from './x402';
import { suiNetworkToX402 } from '../../src/shared/x402';
import type { SuiNetwork } from '../../src/shared/config';

export type AiBackendLive = 'workers-ai' | 'openrouter' | 'local-router';

export function aiBackendMode(env?: { AI?: unknown; OPENROUTER_API_KEY?: string } | null): AiBackendLive {
  if (env?.AI) return 'workers-ai';
  if (env?.OPENROUTER_API_KEY) return 'openrouter';
  return 'local-router';
}

export interface AiChatBody {
  message?: string;
  documents?: AiDocument[];
  memoryNotes?: LocalAiContext['memoryNotes'];
  aliases?: LocalAiContext['aliases'];
  ikaAddresses?: LocalAiContext['ikaAddresses'];
  owner?: string;
  network?: SuiNetwork;
  agentCapId?: string;
  shareVaultWithWorker?: boolean;
  model?: string;
}

export interface AiChatResult extends AiTurnResult {
  ok: true;
  liveBackend: AiBackendLive;
}

export async function runAiChat(input: {
  message: string;
  env?: Env;
  agentCapId?: string;
  body?: AiChatBody;
  now?: number;
  fetchImpl?: typeof fetch;
}): Promise<AiChatResult> {
  const body = input.body ?? {};
  const network: SuiNetwork = body.network === 'mainnet' ? 'mainnet' : 'testnet';
  const context: LocalAiContext = {
    owner: body.owner,
    network,
    aliases: body.aliases,
    ikaAddresses: body.ikaAddresses,
    memoryNotes: body.shareVaultWithWorker ? body.memoryNotes : undefined,
  };
  if (body.owner) {
    try {
      context.tank = (await getPublicTank(body.owner, input.env)) ?? undefined;
    } catch {
      context.tank = undefined;
    }
  }

  const tools = {
    lookup_address: (call: AiToolCall) => toolLookup(call, input.env),
    pay_x402_resource: async (call: AiToolCall): Promise<AiToolResult> => {
      const url = call.arguments.url;
      if (url && input.fetchImpl) {
        const local = await runLocalAiTurn({
          message: input.message,
          context,
          tools: {},
          fetchImpl: input.fetchImpl,
          now: input.now,
        });
        const hit = local.tools.find((t) => t.name === 'pay_x402_resource');
        if (hit) return hit;
      }
      const challenge = challengeFor({ network: suiNetworkToX402(network), now: input.now });
      return {
        name: 'pay_x402_resource',
        ok: true,
        summary: `x402 challenge ready on ${challenge.accepts[0]?.network}: pay ${challenge.accepts[0]?.maxAmountRequired} USDC units (gasless send_funds, >= 0.01) to ${challenge.accepts[0]?.payTo}. A scoped AgentCap may settle this only inside its sui::allowance cap.`,
        data: { challenge, url: url || '/api/x402/resource' },
      };
    },
  };

  const local = await runLocalAiTurn({
    message: input.message,
    backend: 'local-retrieval',
    context,
    tools,
    now: input.now,
    agentCapId: input.agentCapId ?? body.agentCapId,
  });

  const optedDocs = body.shareVaultWithWorker ? (body.documents ?? []) : [];
  const citations = optedDocs.length > 0
    ? [...searchLocalIndex(optedDocs, input.message), ...local.citations]
    : local.citations;

  const liveBackend = aiBackendMode(input.env);
  let answer = local.answer;
  if (liveBackend === 'workers-ai' && input.env?.AI) {
    try {
      const generated = await runWorkersAi(input.env.AI, input.message, citations, local.tools, body.model);
      if (generated) answer = generated;
    } catch {
      answer = `${groundedAnswer(input.message, citations, local.tools)}\n\n(Workers AI unavailable; using the deterministic tool-router.)`;
    }
  } else if (liveBackend === 'openrouter' && input.env?.OPENROUTER_API_KEY) {
    try {
      const generated = await runOpenRouter(input.env.OPENROUTER_API_KEY, input.message, citations, local.tools, body.model, input.fetchImpl ?? fetch);
      if (generated) answer = generated;
    } catch {
      answer = `${groundedAnswer(input.message, citations, local.tools)}\n\n(OpenRouter unavailable; using the deterministic tool-router.)`;
    }
  }

  return {
    ok: true,
    backend: 'worker-ai',
    privacy: privacyModeFor('worker-ai'),
    answer,
    citations,
    tools: local.tools,
    usedNetwork: liveBackend !== 'local-router',
    liveBackend,
  };
}

export async function handleAiChat(
  request: Request,
  env: Env,
  cors: Headers,
): Promise<Response> {
  if (request.method !== 'POST') {
    return new Response(JSON.stringify({ ok: false, error: 'Method not allowed' }), { status: 405, headers: cors });
  }
  let body: AiChatBody;
  try {
    body = (await request.json()) as AiChatBody;
  } catch {
    return new Response(JSON.stringify({ ok: false, error: 'Invalid JSON body' }), { status: 400, headers: cors });
  }
  const message = body.message?.trim();
  if (!message) {
    return new Response(JSON.stringify({ ok: false, error: 'Missing message' }), { status: 400, headers: cors });
  }
  try {
    const result = await runAiChat({ message, env, body });
    return new Response(JSON.stringify(result), { status: 200, headers: cors });
  } catch (error) {
    const fallback = await runLocalAiTurn({ message, backend: 'local-retrieval' });
    return new Response(JSON.stringify({
      ok: true,
      ...fallback,
      backend: 'worker-ai',
      privacy: privacyModeFor('worker-ai'),
      liveBackend: 'local-router',
      answer: `${fallback.answer}\n\n(Worker AI handler recovered from ${error instanceof Error ? error.message : 'an error'}.)`,
    }), { status: 200, headers: cors });
  }
}

async function toolLookup(call: AiToolCall, env?: Env): Promise<AiToolResult> {
  const query = call.arguments.query?.trim();
  if (!query) {
    return { name: 'lookup_address', ok: false, summary: 'No lookup query was parsed.' };
  }
  try {
    const data = await handleEnsLookup(query, env);
    return {
      name: 'lookup_address',
      ok: true,
      summary: `Address lookup for ${query} succeeded.`,
      data,
    };
  } catch (error) {
    return {
      name: 'lookup_address',
      ok: false,
      summary: `Lookup failed: ${error instanceof Error ? error.message : 'unknown error'}`,
    };
  }
}

async function runWorkersAi(
  ai: { run: (model: string, input: unknown) => Promise<unknown> },
  message: string,
  citations: AiChatResult['citations'],
  tools: AiToolResult[],
  model?: string,
): Promise<string> {
  const result = await ai.run(model || '@cf/meta/llama-3.1-8b-instruct', {
    messages: [
      { role: 'system', content: systemPrompt(citations, tools) },
      { role: 'user', content: message },
    ],
  });
  return pickGenerated(result);
}

async function runOpenRouter(
  apiKey: string,
  message: string,
  citations: AiChatResult['citations'],
  tools: AiToolResult[],
  model: string | undefined,
  fetchImpl: typeof fetch,
): Promise<string> {
  const response = await fetchImpl('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: model || 'meta-llama/llama-3.1-8b-instruct',
      messages: [
        { role: 'system', content: systemPrompt(citations, tools) },
        { role: 'user', content: message },
      ],
    }),
  });
  if (!response.ok) throw new Error(`OpenRouter HTTP ${response.status}`);
  const json = await response.json();
  return pickGenerated(json);
}

function systemPrompt(citations: AiChatResult['citations'], tools: AiToolResult[]): string {
  return [
    'You are the Cloudflare Agent for a personal Sui / Walrus vault. Use only the supplied tool results and citations. Cite Walrus blob IDs exactly. Never request a private key. Never auto-sign a transfer.',
    groundedAnswer('', citations, tools),
  ].join('\n\n');
}

function pickGenerated(result: unknown): string {
  if (typeof result === 'string') return result.trim();
  if (result && typeof result === 'object') {
    const rec = result as { response?: string; result?: { response?: string }; choices?: Array<{ message?: { content?: string } }> };
    const text = rec.response ?? rec.result?.response ?? rec.choices?.[0]?.message?.content ?? '';
    return text.trim();
  }
  return '';
}
