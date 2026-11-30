/**
 * Lastbook-style local-first private AI for the personal vault.
 *
 * Privacy order is strict:
 *   1. `local-retrieval` (default) — 100% offline BM25 + deterministic tools,
 *      zero API keys, zero network. Answers cite exact Walrus blob IDs and
 *      memory timestamps.
 *   2. `local-ollama` / `local-openai` — only user-approved localhost
 *      inference (127.0.0.1 / localhost / ::1). Lastbook-style pinned-host
 *      allowlist; never a public LLM endpoint.
 *   3. `worker-ai` — POST /api/ai/chat on the user's Cloudflare Worker.
 *      Plaintext vault records leave the device only when the user opts in.
 *
 * Tools never auto-sign a USDC transfer. `pay_x402_resource` lets a scoped
 * strawman agent negotiate an HTTP 402 paywall inside its `sui::allowance`.
 */

import { MIN_USDC_BASE_UNITS, type SuiNetwork } from './config';
import type { PublicGasIkaTank } from './gas-tank';
import {
  DEFAULT_X402_PAY_TO,
  buildX402Challenge,
  buildX402Payment,
  decodeXPayment,
  encodeXPayment,
  suiNetworkToX402,
  type X402Challenge,
  type X402Network,
  type X402PaymentPayload,
} from './x402';
import { KIND_MEMORY, type StoredVaultState } from './vault';

export type AiBackend = 'local-retrieval' | 'local-ollama' | 'local-openai' | 'worker-ai';

export type PrivacyModeId = 'offline-local' | 'local-gemma' | 'cloudflare-agent';

export interface PrivacyMode {
  id: PrivacyModeId;
  label: string;
  backend: AiBackend;
  description: string;
}

export const PRIVACY_MODES: Record<AiBackend, PrivacyMode> = {
  'local-retrieval': {
    id: 'offline-local',
    label: 'Offline Local',
    backend: 'local-retrieval',
    description: 'On-device retrieval only. No network, no API keys, cited Walrus blobs.',
  },
  'local-ollama': {
    id: 'local-gemma',
    label: 'Local Gemma/Ollama',
    backend: 'local-ollama',
    description: 'Local inference at a pinned localhost host. Vault plaintext stays on this machine.',
  },
  'local-openai': {
    id: 'local-gemma',
    label: 'Local Gemma/Ollama',
    backend: 'local-openai',
    description: 'Local OpenAI-compatible inference at a pinned localhost host.',
  },
  'worker-ai': {
    id: 'cloudflare-agent',
    label: 'Cloudflare Agent',
    backend: 'worker-ai',
    description: 'Worker tool-router, optional Workers AI / OpenRouter. Share vault context only if you opt in.',
  },
};

export function privacyModeFor(backend: AiBackend): PrivacyMode {
  return PRIVACY_MODES[backend] ?? PRIVACY_MODES['local-retrieval'];
}

const LOCAL_INFERENCE_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const DEFAULT_OLLAMA_URL = 'http://127.0.0.1:11434';
const DEFAULT_LOCAL_OPENAI_URL = 'http://127.0.0.1:11434/v1';

export function isAllowedLocalInferenceUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    const host = url.hostname.replace(/^\[/, '').replace(/\]$/, '');
    if (!LOCAL_INFERENCE_HOSTS.has(host) && !LOCAL_INFERENCE_HOSTS.has(url.hostname)) return false;
    if (url.username || url.password) return false;
    return true;
  } catch {
    return false;
  }
}

export function defaultInferenceUrl(backend: AiBackend): string | null {
  if (backend === 'local-ollama') return DEFAULT_OLLAMA_URL;
  if (backend === 'local-openai') return DEFAULT_LOCAL_OPENAI_URL;
  return null;
}

export type AiDocumentKind = 'vault' | 'memory' | 'alias' | 'ika' | 'tank';

export interface AiDocument {
  id: string;
  kind: AiDocumentKind;
  title: string;
  text: string;
  walrusBlobId?: string;
  timestampMs?: number;
}

export interface AiCitation {
  id: string;
  kind: AiDocumentKind;
  title: string;
  walrusBlobId?: string;
  timestampMs?: number;
  score: number;
}

export type AiToolName =
  | 'lookup_address'
  | 'check_tank'
  | 'search_vault'
  | 'draft_usdc_send'
  | 'pay_x402_resource';

export interface AiToolCall {
  name: AiToolName;
  arguments: Record<string, string>;
}

export interface AiToolResult {
  name: AiToolName;
  ok: boolean;
  summary: string;
  data?: unknown;
}

export interface LocalAiContext {
  owner?: string;
  network?: SuiNetwork;
  vault?: StoredVaultState | null;
  tank?: PublicGasIkaTank | null;
  aliases?: Array<{ name: string; address: string; kind?: string }>;
  ikaAddresses?: Array<{ id: string; address: string; label?: string }>;
  /** Decrypted memory notes (kept local; never sent unless the user opts in). */
  memoryNotes?: Array<{ id: string; text: string; createdMs: number; walrusBlobId?: string }>;
}

export interface AiTurnInput {
  message: string;
  backend?: AiBackend;
  context?: LocalAiContext;
  inferenceUrl?: string;
  model?: string;
  workerUrl?: string;
  /** When true and backend is worker-ai, documents may be posted to the Worker. */
  shareVaultWithWorker?: boolean;
  agentCapId?: string;
  agentRemainingCapUnits?: string;
  now?: number;
  /** Optional injected tool runners (tests / worker). */
  tools?: Partial<Record<AiToolName, (call: AiToolCall, input: AiTurnInput) => Promise<AiToolResult> | AiToolResult>>;
  fetchImpl?: typeof fetch;
}

export interface AiTurnResult {
  backend: AiBackend;
  privacy: PrivacyMode;
  answer: string;
  citations: AiCitation[];
  tools: AiToolResult[];
  usedNetwork: boolean;
}

export function indexLocalContext(context: LocalAiContext = {}): AiDocument[] {
  const docs: AiDocument[] = [];
  const vault = context.vault;
  if (vault) {
    for (const blob of vault.blobs ?? []) {
      const isMemory = blob.kind === KIND_MEMORY;
      const bits = [blob.name, isMemory ? 'memory' : 'vault', blob.walrusBlobId, blob.id].filter(Boolean).join(' ');
      docs.push({
        id: `${isMemory ? 'memory' : 'vault'}:${blob.id}`,
        kind: isMemory ? 'memory' : 'vault',
        title: blob.name || blob.id,
        text: bits,
        walrusBlobId: blob.walrusBlobId,
        timestampMs: blob.createdMs,
      });
    }
    if (vault.memory?.latestBlobId || vault.memory?.contentHash) {
      docs.push({
        id: 'memory:head',
        kind: 'memory',
        title: `Memory head v${vault.memory.version}`,
        text: `memory snapshot version ${vault.memory.version} walrus ${vault.memory.latestBlobId ?? ''} hash ${vault.memory.contentHash ?? ''}`,
        walrusBlobId: vault.memory.latestBlobId,
      });
    }
    for (const agent of vault.agents ?? []) {
      docs.push({
        id: `agent:${agent.agentCapId}`,
        kind: 'alias',
        title: agent.label || `Agent ${agent.agentCapId.slice(0, 10)}…`,
        text: `strawman AgentCap ${agent.agentCapId} ${agent.label} scopes ${agent.scopes} usdcCap ${agent.usdcCapUnits ?? ''} allowance ${agent.allowanceId ?? ''} revoked ${agent.revoked}`,
      });
    }
  }
  for (const note of context.memoryNotes ?? []) {
    docs.push({
      id: `memory:${note.id}`,
      kind: 'memory',
      title: `Memory ${formatClock(note.createdMs)}`,
      text: note.text,
      walrusBlobId: note.walrusBlobId,
      timestampMs: note.createdMs,
    });
  }
  for (const alias of context.aliases ?? []) {
    docs.push({
      id: `alias:${alias.name}`,
      kind: 'alias',
      title: alias.name,
      text: `${alias.name} ${alias.address} ${alias.kind ?? ''}`.trim(),
    });
  }
  for (const ika of context.ikaAddresses ?? []) {
    docs.push({
      id: `ika:${ika.id}`,
      kind: 'ika',
      title: ika.label ?? `Ika dWallet ${ika.id.slice(0, 10)}`,
      text: `Ika dWallet ${ika.id} ${ika.address} ${ika.label ?? ''}`,
    });
  }
  if (context.tank) {
    const tank = context.tank;
    docs.push({
      id: 'tank:primary',
      kind: 'tank',
      title: 'Gas & IKA Tank',
      text: [
        'gas ika tank',
        `owner ${tank.ownerSuiAddress}`,
        `remaining ${tank.remainingUsdcUnits} USDC units`,
        `sui ${tank.suiBalanceMist} mist`,
        `needsTopUp ${tank.needsTopUp}`,
        `autoTopUp threshold ${tank.autoTopUpThresholdUsdcUnits}`,
      ].join(' '),
    });
  }
  if (context.owner) {
    docs.push({
      id: 'owner',
      kind: 'alias',
      title: 'Owner',
      text: `owner ${context.owner} network ${context.network ?? ''}`,
    });
  }
  return docs;
}

export function searchLocalIndex(docs: readonly AiDocument[], query: string, limit = 5): AiCitation[] {
  const terms = tokenize(query);
  if (terms.length === 0 || docs.length === 0) return [];
  const df = documentFrequency(docs);
  const n = docs.length;
  const scored = docs
    .map((doc) => ({ doc, score: bm25Score(doc, terms, df, n) }))
    .filter((row) => row.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
  return scored.map((row) => ({
    id: row.doc.id,
    kind: row.doc.kind,
    title: row.doc.title,
    walrusBlobId: row.doc.walrusBlobId,
    timestampMs: row.doc.timestampMs,
    score: Number(row.score.toFixed(4)),
  }));
}

export function routeTools(message: string): AiToolCall[] {
  const text = message.trim();
  const lower = text.toLowerCase();
  const calls: AiToolCall[] = [];

  if (/\b(x402|402|paywall|payment required|pay[_ ]?resource)\b/.test(lower)) {
    const url = firstUrl(text) ?? '';
    calls.push({ name: 'pay_x402_resource', arguments: { url, query: text } });
  }
  if (/\b(lookup|resolve|ens|suins|address of|who is)\b/.test(lower) || /\.eth\b|\.sui\b/i.test(text)) {
    const query = extractLookupQuery(text);
    calls.push({ name: 'lookup_address', arguments: { query } });
  }
  if (/\b(tank|gas tank|ika tank|quota|remaining usdc|auto-?top-?up)\b/.test(lower)) {
    calls.push({ name: 'check_tank', arguments: {} });
  }
  if (/\b(vault|walrus|blob|memory note|search (my )?(vault|memory|notes))\b/.test(lower)) {
    calls.push({ name: 'search_vault', arguments: { query: text } });
  }
  if (/\b(send|transfer|pay|draft)\b/.test(lower) && /\b(usdc)\b/.test(lower) && !/\bx402\b/.test(lower)) {
    calls.push({
      name: 'draft_usdc_send',
      arguments: {
        to: extractAddress(text) ?? '',
        amount: extractUsdcAmount(text) ?? '',
      },
    });
  }

  const unique: AiToolCall[] = [];
  const seen = new Set<string>();
  for (const call of calls) {
    const key = `${call.name}:${call.arguments.query ?? call.arguments.url ?? call.arguments.to ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(call);
  }
  return unique;
}

export async function runLocalAiTurn(input: AiTurnInput): Promise<AiTurnResult> {
  const backend = input.backend ?? 'local-retrieval';
  const privacy = privacyModeFor(backend);
  const docs = indexLocalContext(input.context ?? {});
  const citations = searchLocalIndex(docs, input.message);
  const planned = routeTools(input.message);
  const tools: AiToolResult[] = [];

  for (const call of planned) {
    const runner = input.tools?.[call.name] ?? defaultToolRunner;
    tools.push(await runner(call, input));
  }

  if (backend === 'local-ollama' || backend === 'local-openai') {
    const url = input.inferenceUrl ?? defaultInferenceUrl(backend);
    if (!url || !isAllowedLocalInferenceUrl(url)) {
      return {
        backend,
        privacy,
        answer: rejectedHostAnswer(url),
        citations,
        tools,
        usedNetwork: false,
      };
    }
    try {
      const generated = await callLocalInference({
        backend,
        url,
        model: input.model ?? 'llama3.2',
        message: input.message,
        citations,
        tools,
        fetchImpl: input.fetchImpl ?? fetch,
      });
      return { backend, privacy, answer: generated, citations, tools, usedNetwork: true };
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'Local inference failed';
      return {
        backend,
        privacy,
        answer: `${groundedAnswer(input.message, citations, tools)}\n\n(Local inference unavailable: ${reason}. Showing the offline retrieval answer instead.)`,
        citations,
        tools,
        usedNetwork: true,
      };
    }
  }

  if (backend === 'worker-ai' && input.workerUrl) {
    // Worker path is handled by the popup/background; this function stays local.
  }

  return {
    backend: backend === 'worker-ai' ? 'worker-ai' : 'local-retrieval',
    privacy: backend === 'worker-ai' ? privacy : PRIVACY_MODES['local-retrieval'],
    answer: groundedAnswer(input.message, citations, tools),
    citations,
    tools,
    usedNetwork: false,
  };
}

export function groundedAnswer(message: string, citations: AiCitation[], tools: AiToolResult[]): string {
  const parts: string[] = [];
  if (tools.length > 0) {
    parts.push(tools.map((tool) => tool.summary).join('\n\n'));
  }
  const vaultHits = citations.filter((c) => c.kind === 'vault' || c.kind === 'memory');
  if (vaultHits.length > 0) {
    const lines = vaultHits.map((hit) => {
      if (hit.walrusBlobId) return `- ${hit.title} (Walrus blob \`${hit.walrusBlobId}\`)`;
      if (hit.timestampMs) return `- ${hit.title} (memory at ${formatClock(hit.timestampMs)})`;
      return `- ${hit.title}`;
    });
    parts.push(`From your local index:\n${lines.join('\n')}`);
  } else if (citations.length > 0 && tools.length === 0) {
    parts.push(`I found ${citations.length} local record${citations.length === 1 ? '' : 's'} related to that. ${citations.map((c) => c.title).join('; ')}.`);
  } else if (tools.length === 0) {
    parts.push(
      citations.length === 0
        ? `I searched the on-device index for “${message.trim()}” and did not find a matching vault blob, memory note, alias, or tank record. Try a Walrus blob name, an ENS/SuiNS alias, or ask me to check the Gas & IKA Tank.`
        : `Here is what I can say from the on-device index, without leaving this machine.`,
    );
  }
  return parts.filter(Boolean).join('\n\n');
}

export async function defaultToolRunner(call: AiToolCall, input: AiTurnInput): Promise<AiToolResult> {
  switch (call.name) {
    case 'search_vault':
      return toolSearchVault(call, input);
    case 'check_tank':
      return toolCheckTank(input);
    case 'draft_usdc_send':
      return toolDraftUsdcSend(call);
    case 'pay_x402_resource':
      return toolPayX402(call, input);
    case 'lookup_address':
      return toolLookupLocal(call, input);
    default:
      return { name: call.name, ok: false, summary: `Unknown tool ${call.name}` };
  }
}

function toolSearchVault(call: AiToolCall, input: AiTurnInput): AiToolResult {
  const docs = indexLocalContext(input.context ?? {}).filter((d) => d.kind === 'vault' || d.kind === 'memory');
  const hits = searchLocalIndex(docs, call.arguments.query || input.message, 8);
  if (hits.length === 0) {
    return { name: 'search_vault', ok: true, summary: 'No matching vault blobs or memory notes in the local index.', data: { hits } };
  }
  const lines = hits.map((hit) => {
    if (hit.walrusBlobId) return `${hit.title} — Walrus blob ${hit.walrusBlobId}`;
    if (hit.timestampMs) return `${hit.title} — ${formatClock(hit.timestampMs)}`;
    return hit.title;
  });
  return {
    name: 'search_vault',
    ok: true,
    summary: `Vault search found ${hits.length} cited record${hits.length === 1 ? '' : 's'}:\n${lines.map((l) => `• ${l}`).join('\n')}`,
    data: { hits },
  };
}

function toolCheckTank(input: AiTurnInput): AiToolResult {
  const tank = input.context?.tank;
  if (!tank) {
    return { name: 'check_tank', ok: false, summary: 'No Gas & IKA Tank is loaded in the local context yet.' };
  }
  const remaining = Number(tank.remainingUsdcUnits) / 1_000_000;
  const sui = Number(tank.suiBalanceMist) / 1_000_000_000;
  const topUp = tank.needsTopUp ? 'Auto-top-up threshold reached.' : 'Above the auto-top-up threshold.';
  return {
    name: 'check_tank',
    ok: true,
    summary: `Gas & IKA Tank: ${remaining.toFixed(2)} USDC remaining, ${sui.toFixed(4)} SUI. ${topUp}`,
    data: tank,
  };
}

function toolDraftUsdcSend(call: AiToolCall): AiToolResult {
  const to = call.arguments.to?.trim() || '';
  const parsed = parseUsdcArgument(call.arguments.amount);
  const amountUnits = parsed ?? MIN_USDC_BASE_UNITS;
  if (amountUnits < MIN_USDC_BASE_UNITS) {
    return {
      name: 'draft_usdc_send',
      ok: false,
      summary: 'Draft rejected: protocol-gasless `0x2::balance::send_funds` requires at least 0.01 USDC.',
    };
  }
  const preview = {
    to: to || null,
    amountUsdcUnits: amountUnits.toString(),
    amountUsdc: (Number(amountUnits) / 1_000_000).toFixed(2),
    method: '0x2::balance::send_funds',
    gasless: true,
    autoSign: false as const,
    note: 'Preview only — the Web3 wallet (passki / Brave Wallet) must confirm the transfer. Agents never auto-sign.',
  };
  const dest = to ? ` to ${to}` : ' (recipient not parsed — confirm in the Send tab)';
  return {
    name: 'draft_usdc_send',
    ok: true,
    summary: `Draft USDC send${dest}: ${preview.amountUsdc} USDC, gasless on Sui. This is a preview only and will not be signed automatically.`,
    data: preview,
  };
}

function toolLookupLocal(call: AiToolCall, input: AiTurnInput): AiToolResult {
  const query = (call.arguments.query || '').trim();
  const aliases = input.context?.aliases ?? [];
  const hit = aliases.find((a) => a.name.toLowerCase() === query.toLowerCase() || a.address.toLowerCase() === query.toLowerCase());
  if (hit) {
    return {
      name: 'lookup_address',
      ok: true,
      summary: `Local alias ${hit.name} → ${hit.address}${hit.kind ? ` (${hit.kind})` : ''}.`,
      data: hit,
    };
  }
  return {
    name: 'lookup_address',
    ok: true,
    summary: query
      ? `No local alias matched “${query}”. Use the Address Lookup card or the Worker /api/ens/lookup for on-chain ENSIP-9/19 resolution.`
      : 'No lookup query was parsed.',
    data: { query, pendingRemote: true },
  };
}

async function toolPayX402(call: AiToolCall, input: AiTurnInput): Promise<AiToolResult> {
  const url = call.arguments.url?.trim();
  const network: X402Network = suiNetworkToX402(input.context?.network ?? 'testnet');
  if (!url) {
    const challenge = buildX402Challenge({
      network,
      resource: '/api/x402/resource',
      payTo: DEFAULT_X402_PAY_TO,
      now: input.now,
    });
    return {
      name: 'pay_x402_resource',
      ok: true,
      summary:
        'x402 paywall negotiation is ready. An unpaid request to the agentic resource returns HTTP 402 with scheme “exact” on zero-fee Sui USDC (>= 0.01). A scoped strawman agent can settle it with X-PAYMENT only inside its sui::allowance cap — never by auto-signing a new key.',
      data: { challenge, paymentHeader: null },
    };
  }

  const fetchImpl = input.fetchImpl;
  if (!fetchImpl) {
    return {
      name: 'pay_x402_resource',
      ok: true,
      summary: `Prepared to negotiate the x402 paywall at ${url}. Present X-PAYMENT (Sui USDC send_funds digest + AgentCap budget) to settle.`,
      data: { url, network },
    };
  }

  try {
    const unpaid = await fetchImpl(url, { method: 'GET' });
    if (unpaid.status !== 402) {
      const body = await safeJson(unpaid);
      return {
        name: 'pay_x402_resource',
        ok: unpaid.ok,
        summary: unpaid.ok
          ? `Resource at ${url} is already available (HTTP ${unpaid.status}).`
          : `Resource at ${url} returned HTTP ${unpaid.status} without an x402 challenge.`,
        data: body,
      };
    }
    const challenge = (await unpaid.json()) as X402Challenge;
    const requirement = challenge.accepts?.[0];
    return {
      name: 'pay_x402_resource',
      ok: true,
      summary: `Received HTTP 402 from ${url}. Exact payment required: ${requirement?.maxAmountRequired ?? '10000'} USDC units on ${requirement?.network ?? network} to ${requirement?.payTo ?? 'the merchant'}, gasless via ${requirement?.extra?.target ?? '0x2::balance::send_funds'}.`,
      data: { challenge, settled: false },
    };
  } catch (error) {
    return {
      name: 'pay_x402_resource',
      ok: false,
      summary: `Could not reach ${url}: ${error instanceof Error ? error.message : 'network error'}`,
    };
  }
}

/** Build a base64 X-PAYMENT header for a scoped agent (preview / tests). */
export function previewXPayment(input: {
  network: X402Network;
  digest: string;
  amount: bigint;
  payTo: string;
  nonce: string;
  expiresAt: number;
  agentCapId?: string;
  proof?: string;
}): { header: string; payload: X402PaymentPayload } {
  const payload = buildX402Payment(input);
  return { header: encodeXPayment(payload), payload };
}

export function parseXPaymentHeader(header: string): X402PaymentPayload | null {
  return decodeXPayment(header);
}

function callLocalInference(input: {
  backend: 'local-ollama' | 'local-openai';
  url: string;
  model: string;
  message: string;
  citations: AiCitation[];
  tools: AiToolResult[];
  fetchImpl: typeof fetch;
}): Promise<string> {
  const context = [
    'You are a local-first vault assistant. Use only the supplied citations and tool results. Cite Walrus blob IDs exactly. Never ask the user to paste a private key.',
    groundedAnswer(input.message, input.citations, input.tools),
  ].join('\n\n');
  if (input.backend === 'local-ollama') {
    const endpoint = input.url.endsWith('/api/chat') ? input.url : `${input.url.replace(/\/$/, '')}/api/chat`;
    return fetchJsonText(input.fetchImpl, endpoint, {
      model: input.model,
      stream: false,
      messages: [
        { role: 'system', content: context },
        { role: 'user', content: input.message },
      ],
    }, (body) => {
      const rec = body as { message?: { content?: string }; response?: string };
      return rec.message?.content ?? rec.response ?? '';
    });
  }
  const endpoint = input.url.endsWith('/chat/completions') ? input.url : `${input.url.replace(/\/$/, '')}/chat/completions`;
  return fetchJsonText(input.fetchImpl, endpoint, {
    model: input.model,
    messages: [
      { role: 'system', content: context },
      { role: 'user', content: input.message },
    ],
  }, (body) => {
    const rec = body as { choices?: Array<{ message?: { content?: string } }> };
    return rec.choices?.[0]?.message?.content ?? '';
  });
}

async function fetchJsonText(
  fetchImpl: typeof fetch,
  url: string,
  body: unknown,
  pick: (json: unknown) => string,
): Promise<string> {
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`Inference HTTP ${response.status}`);
  const json = await response.json();
  const text = pick(json).trim();
  if (!text) throw new Error('Empty inference response');
  return text;
}

function rejectedHostAnswer(url: string | null | undefined): string {
  return `That inference URL is not on the local allowlist (only http://127.0.0.1, http://localhost, or http://[::1]). Refusing to send vault context to ${url ?? '(missing URL)'}. Falling back to offline retrieval.`;
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9.:_-]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);
}

function documentFrequency(docs: readonly AiDocument[]): Map<string, number> {
  const df = new Map<string, number>();
  for (const doc of docs) {
    const unique = new Set(tokenize(`${doc.title} ${doc.text}`));
    for (const term of unique) df.set(term, (df.get(term) ?? 0) + 1);
  }
  return df;
}

function bm25Score(doc: AiDocument, terms: string[], df: Map<string, number>, n: number): number {
  const tokens = tokenize(`${doc.title} ${doc.text}`);
  if (tokens.length === 0) return 0;
  const tfMap = new Map<string, number>();
  for (const token of tokens) tfMap.set(token, (tfMap.get(token) ?? 0) + 1);
  const k1 = 1.2;
  const b = 0.75;
  const avgLen = 24;
  let score = 0;
  for (const term of terms) {
    const tf = tfMap.get(term) ?? 0;
    if (tf === 0) continue;
    const idf = Math.log(((n - (df.get(term) ?? 0) + 0.5) / ((df.get(term) ?? 0) + 0.5)) + 1);
    const denom = tf + k1 * (1 - b + b * (tokens.length / avgLen));
    score += idf * ((tf * (k1 + 1)) / denom);
  }
  return score;
}

function formatClock(ms: number): string {
  try {
    return new Date(ms).toISOString();
  } catch {
    return String(ms);
  }
}

function firstUrl(text: string): string | undefined {
  const match = text.match(/https?:\/\/[^\s)]+/i);
  return match?.[0];
}

function extractLookupQuery(text: string): string {
  const ens = text.match(/\b[a-z0-9.-]+\.eth\b/i);
  if (ens) return ens[0];
  const sui = text.match(/\b[a-z0-9.-]+\.sui\b/i);
  if (sui) return sui[0];
  const addr = extractAddress(text);
  if (addr) return addr;
  return text.replace(/^(lookup|resolve|who is|address of)\s+/i, '').trim();
}

function extractAddress(text: string): string | undefined {
  const match = text.match(/0x[0-9a-fA-F]{64}/);
  return match?.[0];
}

function extractUsdcAmount(text: string): string | undefined {
  const match = text.match(/\b(\d+(?:\.\d+)?)\s*usdc\b/i);
  return match?.[1];
}

function parseUsdcArgument(raw: string | undefined): bigint | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (/^[0-9]+$/.test(trimmed)) {
    const asUnits = BigInt(trimmed);
    return asUnits >= MIN_USDC_BASE_UNITS ? asUnits : null;
  }
  const asCoins = Number(trimmed);
  if (!Number.isFinite(asCoins) || asCoins <= 0) return null;
  return BigInt(Math.round(asCoins * 1_000_000));
}

async function safeJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return { status: response.status };
  }
}
