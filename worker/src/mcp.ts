/**
 * Portable MCP JSON-RPC 2.0 server (Streamable HTTP) at /api/mcp.
 *
 * Official AI clients keep the user's existing subscription. This Worker
 * only exposes scoped Web4 tools — it never proxies a consumer AI app.
 */

import { MIN_USDC_BASE_UNITS } from '../../src/shared/config';
import {
  MCP_PROTOCOL_VERSION,
  MCP_SERVER_NAME,
  MCP_SERVER_VERSION,
  MCP_TOOL_NAMES,
} from '../../src/shared/mcp-config';
import { BYO_KEY_POLICY } from '../../src/shared/model-router';
import { READ_MEMORY, SPEND_USDC } from '../../src/shared/strawman';
import { getAgentPolicy } from './agent';
import { getPublicTank } from './gas-tank';
import { handleEnsLookup } from './lookup';
import { listProviders } from './model-router';
import { kvRuntimeStore, loadRuntimeState, routeStrawmanAgent, strawmanRuntimeEnabled } from './strawman-agent-do';
import { listAmbassadors, listBounties, prepareBountyPayout } from './ambassadors';
import { handleMvrResolve, parseMvrNetwork } from './mvr';
import { challengeFor, merchantFor, parseX402Network } from './x402';
import { quoteToMcpSummary, parseQuoteBody } from './rentals';
import { catalogGoogleStrawman, quoteGoogleStrawman } from '../../src/shared/google-strawman';
import { callMemoryTool } from './memory-agent';
import { runShieldMission, saveMission, type ShieldMissionRequest } from './shield-mission';

export const MCP_TOOLS = [
  {
    name: 'ens_lookup_address' as const,
    description: 'Resolve any EVM, Sui, or Solana address or ENS/SuiNS name to a verified ENS username plus primary Solana (501), Sui (784), EVM, and BTC records.',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string', description: 'ENS name, SuiNS name, or address' } },
      required: ['query'],
    },
  },
  {
    name: 'tank_status' as const,
    description: 'Check the Personal Gas & IKA Tank quota, remaining USDC, SUI/IKA split, and auto-top-up threshold for an owner address.',
    inputSchema: {
      type: 'object',
      properties: { owner: { type: 'string', description: 'Sui owner address' } },
      required: ['owner'],
    },
  },
  {
    name: 'x402_resource_quote' as const,
    description: 'Quote a zero-fee Sui USDC x402 payment: a generic resource, a Google Strawman pay-per-inference call (local Gemma), or a local compute rental lease (15m / 1h / 4h). Returns an unsigned preview. Never auto-signs. Consumer Google subscriptions are rejected; BYO official Gemini keys stay on-device.',
    inputSchema: {
      type: 'object',
      properties: {
        resource: { type: 'string' },
        network: { type: 'string', description: 'sui:testnet or sui:mainnet' },
        payTo: { type: 'string' },
        mode: { type: 'string', description: 'resource (default), inference, or rental' },
        model: { type: 'string', description: 'gemma-3-27b-it, gemma-3-12b-it, gemma-3-4b-it, gemma-2-27b-it, or custom' },
        engine: { type: 'string', description: 'ollama, vllm, llama.cpp, sglang, or nautilus-tee' },
        target: { type: 'string', description: 'local-gemma or byo-gemini' },
        maxTokens: { type: 'number' },
        duration: { type: 'string', description: '15m, 1h, or 4h for rental mode' },
        from: { type: 'string', description: 'Optional payer address; required to compute the official intent digest' },
      },
    },
  },
  {
    name: 'list_hosted_models' as const,
    description: 'List self-hosted open-weights x402 model hosts and their per-1k-token USDC pricing. Consumer AI subscriptions are never listed or proxied.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'agent_state' as const,
    description: 'Inspect a strawman agent’s StrawmanAgentDO (or KV fallback) state and allowed scopes. Requires an X-Agent-Cap or Authorization: Bearer token.',
    inputSchema: {
      type: 'object',
      properties: { agentCapId: { type: 'string' } },
    },
  },
  {
    name: 'draft_zero_fee_usdc_send' as const,
    description: 'Return an unsigned zero-fee 0x2::balance::send_funds preview. Never auto-signs. The Web3 wallet must confirm.',
    inputSchema: {
      type: 'object',
      properties: {
        to: { type: 'string' },
        amount: { type: 'string', description: 'USDC amount (coins or base units)' },
      },
      required: ['to', 'amount'],
    },
  },
  {
    name: 'list_ambassador_bounties' as const,
    description: 'List registered cross-chain ambassadors and their open, verified, ready-to-pay, or paid USDC bounties.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'prepare_ambassador_payout' as const,
    description: 'Build an unsigned zero-fee 0x2::balance::send_funds payout plan and a Walrus-ready audit receipt for an ambassador bounty. Never auto-signs.',
    inputSchema: {
      type: 'object',
      properties: { bountyId: { type: 'string' } },
      required: ['bountyId'],
    },
  },
  {
    name: 'mvr_resolve_contract' as const,
    description: 'Resolve a verified multichain smart-contract address by universal name: MVR @org/pkg (Mysten Move Registry) or an ENS name (pkg.org.eth) including Sui 784, ETH 60, ENSIP-11 L2s, Solana 501, BTC 0, and mvr.* text records.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '@org/pkg, @org/pkg/N, or an ENS name such as pkg.org.eth' },
        network: { type: 'string', description: 'mainnet (default) or testnet, for the MVR REST API' },
      },
      required: ['query'],
    },
  },
  {
    name: 'memory_remember' as const,
    description: 'Persist a Shield threat memory (flagged address, poisoning attempt, homoglyph ENS name, allow-list entry, or note). Ciphertext is stored as a testnet Walrus blob; a small index stays in KV / memory. Requires APPEND_MEMORY. Never auto-signs.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Memory text to store' },
        kind: { type: 'string', description: 'flagged_address, poisoning_attempt, homoglyph_ens, allowlist, or note' },
        subject: { type: 'string', description: 'Address or ENS name this memory is about' },
        tags: { type: 'array', items: { type: 'string' } },
        namespace: { type: 'string', description: 'Defaults to shield' },
      },
      required: ['text'],
    },
  },
  {
    name: 'memory_recall' as const,
    description: 'Search this agent’s Shield threat memory by query, kind, subject, or tags. Requires READ_MEMORY. Never auto-signs.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        kind: { type: 'string' },
        subject: { type: 'string' },
        tags: { type: 'array', items: { type: 'string' } },
        namespace: { type: 'string' },
        limit: { type: 'number' },
      },
    },
  },
  {
    name: 'memory_forget' as const,
    description: 'Drop matching rows from the private memory index (Walrus blobs are not deleted). Requires WRITE_STORAGE. Never auto-signs and never spends WAL/SUI.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        subject: { type: 'string' },
        query: { type: 'string' },
        kind: { type: 'string' },
        namespace: { type: 'string' },
      },
    },
  },
  {
    name: 'shield_mission' as const,
    description: 'Start a coordinated Brave Shield Agents mission. Director Vale fans the brief out to Wren (ENS/SuiNS and homoglyphs), Ives (poisoning, denylist, memory recall), Mora (transaction decode and optional Sui dry-run), Pritchard (Walrus memory write when APPEND_MEMORY is present), and optionally Quinn (Workers AI briefing). Returns a single allow/warn/block verdict with each agent’s evidence. Never auto-signs.',
    inputSchema: {
      type: 'object',
      properties: {
        brief: { type: 'string', description: 'Natural-language brief, e.g. "check this transfer to alice.eth for 50 USDC on Sui"' },
        recipient: { type: 'string' },
        amount: { type: 'string', description: 'USDC amount, e.g. "50" or "1.00"' },
        sender: { type: 'string' },
        network: { type: 'string', description: 'mainnet (default) or testnet' },
        knownAddresses: { type: 'array', items: { type: 'string' } },
        txBytes: { type: 'string', description: 'Optional base64 transaction bytes for a Sui dry-run' },
        remember: { type: 'boolean', description: 'Write findings to Shield memory when APPEND_MEMORY is present. Defaults to true if a cap is provided.' },
        reason: { type: 'boolean', description: 'Opt in to an advisory Workers AI briefing from Quinn. Never overrides the deterministic verdict.' },
        useDemoSender: { type: 'boolean' },
      },
    },
  },
];

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: unknown;
}

type JsonRpcId = string | number | null;

function rpcResult(id: JsonRpcId, result: unknown): Record<string, unknown> {
  return { jsonrpc: '2.0', id: id ?? null, result };
}

function rpcError(id: JsonRpcId, code: number, message: string, data?: unknown): Record<string, unknown> {
  return { jsonrpc: '2.0', id: id ?? null, error: data !== undefined ? { code, message, data } : { code, message } };
}

export function mcpDiscovery(): Record<string, unknown> {
  return {
    ok: true,
    protocol: 'mcp',
    transport: 'streamable-http',
    protocolVersion: MCP_PROTOCOL_VERSION,
    jsonrpc: '2.0',
    endpoint: '/api/mcp',
    serverInfo: { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION },
    tools: [...MCP_TOOL_NAMES],
    auth: {
      optional: true,
      headers: ['Authorization: Bearer <AgentCapId>', 'X-Agent-Cap: <AgentCapId>'],
      note: 'Required for agent-scoped tools such as agent_state.',
    },
    tos: 'This MCP server does not proxy, scrape, or resell consumer AI subscriptions. Your official client keeps the subscription; this Worker only exposes scoped Web4 tools.',
    byoKey: BYO_KEY_POLICY,
  };
}

export function parseAgentCapToken(request: Request): string | undefined {
  const header = request.headers.get('X-Agent-Cap') ?? request.headers.get('x-agent-cap');
  if (header?.trim()) return header.trim();
  const auth = request.headers.get('Authorization') ?? request.headers.get('authorization');
  if (!auth) return undefined;
  const match = auth.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || undefined;
}

export async function handleMcp(
  request: Request,
  env: Env,
  cors: Headers,
): Promise<Response> {
  if (request.method === 'GET' || request.method === 'HEAD') {
    const body = JSON.stringify(mcpDiscovery());
    return new Response(request.method === 'HEAD' ? null : body, { status: 200, headers: cors });
  }
  if (request.method !== 'POST') {
    return new Response(JSON.stringify({ ok: false, error: 'Method not allowed' }), { status: 405, headers: cors });
  }

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return jsonRpcResponse(rpcError(null, -32700, 'Parse error'), cors);
  }

  const batch = Array.isArray(payload);
  const requests = (batch ? payload : [payload]) as JsonRpcRequest[];
  const replies: Record<string, unknown>[] = [];
  for (const item of requests) {
    const reply = await handleMcpMessage(item, request, env, cors);
    if (reply) replies.push(reply);
  }
  if (replies.length === 0) {
    return new Response(null, { status: 204, headers: cors });
  }
  return jsonRpcResponse(batch ? replies : replies[0], cors);
}

async function handleMcpMessage(
  item: JsonRpcRequest,
  request: Request,
  env: Env,
  cors: Headers,
): Promise<Record<string, unknown> | null> {
  const id = item.id ?? null;
  const isNotification = item.id === undefined;
  if (item.jsonrpc !== '2.0' || typeof item.method !== 'string') {
    return isNotification ? null : rpcError(id, -32600, 'Invalid Request');
  }
  const method = item.method;
  if (method === 'notifications/initialized' || method.startsWith('notifications/')) {
    return isNotification ? null : rpcResult(id, {});
  }
  if (method === 'ping') return rpcResult(id, {});
  if (method === 'initialize') {
    return rpcResult(id, {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION },
      instructions: 'Web4 tools for ENS lookup, MVR contract resolution, Gas & IKA Tank, x402 Sui USDC quotes, open-weights model hosts, strawman agent state, ambassador bounties, unsigned USDC drafts, and Walrus-backed Shield threat memory (remember / recall / forget). Never auto-signs. Does not proxy consumer AI subscriptions.',
    });
  }
  if (method === 'tools/list') {
    return rpcResult(id, { tools: MCP_TOOLS });
  }
  if (method === 'tools/call') {
    const params = (item.params ?? {}) as { name?: string; arguments?: Record<string, unknown> };
    if (!params.name || !MCP_TOOL_NAMES.includes(params.name as typeof MCP_TOOL_NAMES[number])) {
      return rpcError(id, -32602, `Unknown tool: ${params.name ?? '(missing)'}`);
    }
    try {
      const data = await callMcpTool(params.name, (params.arguments ?? {}) as Record<string, unknown>, request, env, cors);
      return rpcResult(id, {
        content: [{ type: 'text', text: typeof data.summary === 'string' ? data.summary : JSON.stringify(data, null, 2) }],
        structuredContent: data,
        isError: data.ok === false,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Tool failed';
      const code = message.includes('AgentCap') || message.includes('Authorization') ? -32001 : -32000;
      return rpcError(id, code, message);
    }
  }
  return rpcError(id, -32601, `Method not found: ${method}`);
}

async function callMcpTool(
  name: string,
  args: Record<string, unknown>,
  request: Request,
  env: Env,
  cors: Headers,
): Promise<Record<string, unknown>> {
  const strArgs: Record<string, string> = {};
  for (const [key, value] of Object.entries(args)) {
    if (typeof value === 'string') strArgs[key] = value;
    else if (typeof value === 'number' || typeof value === 'boolean') strArgs[key] = String(value);
  }
  switch (name) {
    case 'ens_lookup_address': {
      const query = String(strArgs.query ?? strArgs.address ?? strArgs.name ?? '').trim();
      if (!query) return { ok: false, summary: 'Missing query' };
      const data = await handleEnsLookup(query, env);
      return { ok: true, summary: `ENS lookup for ${query} completed.`, data };
    }
    case 'tank_status': {
      const owner = String(strArgs.owner ?? strArgs.address ?? '').trim();
      if (!owner) return { ok: false, summary: 'Missing owner address' };
      const tank = await getPublicTank(owner, env);
      if (!tank) return { ok: false, summary: `No Gas & IKA Tank is configured for ${owner}.` };
      return {
        ok: true,
        summary: `Tank remaining ${tank.remainingUsdcUnits} USDC units; needsTopUp=${tank.needsTopUp}.`,
        tank,
      };
    }
    case 'x402_resource_quote': {
      const mode = String(strArgs.mode ?? '').trim();
      const resourceHint = String(strArgs.resource ?? '');
      const wantsStrawman = mode === 'inference' || mode === 'rental'
        || resourceHint.includes('/api/inference') || resourceHint.includes('/api/rentals');
      if (wantsStrawman) {
        const quote = quoteGoogleStrawman({
          ...parseQuoteBody(args, merchantFor(env)),
          mode: mode === 'rental' || resourceHint.includes('/api/rentals') ? 'rental' : 'inference',
        });
        return quoteToMcpSummary(quote);
      }
      const network = parseX402Network(strArgs.network);
      const challenge = challengeFor({
        network,
        resource: strArgs.resource || '/api/x402/resource',
        payTo: strArgs.payTo || undefined,
      });
      return { ok: true, summary: `x402 exact payment required: ${challenge.accepts[0]?.maxAmountRequired} USDC units on ${network}.`, challenge };
    }
    case 'list_hosted_models': {
      const providers = await listProviders(env);
      return {
        ok: true,
        summary: providers.length === 0
          ? 'No self-hosted open-weights model hosts are registered yet.'
          : `${providers.length} self-hosted open-weights host(s) listed. Consumer subscriptions are never proxied.`,
        data: providers,
        googleStrawman: catalogGoogleStrawman(),
        byoKey: BYO_KEY_POLICY,
      };
    }
    case 'agent_state': {
      const presented = parseAgentCapToken(request);
      if (!presented) throw new Error('agent_state requires X-Agent-Cap or Authorization: Bearer <AgentCap>');
      const requested = String(strArgs.agentCapId ?? presented).trim();
      if (requested !== presented) throw new Error('AgentCap token does not match the requested agentCapId');
      const policy = await getAgentPolicy(requested, env);
      if (!policy) throw new Error('Unknown or unregistered AgentCap');
      if (policy.revoked) throw new Error('AgentCap has been revoked');
      if (policy.expiresMs <= Date.now()) throw new Error('AgentCap has expired');
      const routed = await routeStrawmanAgent(
        new Request(`https://sui-usdc-worker.local/api/agents/${encodeURIComponent(requested)}/state`),
        env,
        cors,
      );
      const runtime = routed ? await routed.json() as Record<string, unknown> : {
        runtime: strawmanRuntimeEnabled(env),
        state: await loadRuntimeState(kvRuntimeStore(env), requested, false),
      };
      return {
        ok: true,
        summary: `Agent ${requested} scopes=${policy.scopes} (READ_MEMORY=${(policy.scopes & READ_MEMORY) !== 0}, SPEND_USDC=${(policy.scopes & SPEND_USDC) !== 0}).`,
        policy: {
          agentCapId: policy.agentCapId,
          agentAddress: policy.agentAddress,
          scopes: policy.scopes,
          expiresMs: policy.expiresMs,
          revoked: policy.revoked,
          vaultId: policy.vaultId,
        },
        runtime,
      };
    }
    case 'list_ambassador_bounties': {
      const [ambassadors, bounties] = await Promise.all([listAmbassadors(env), listBounties(env)]);
      return {
        ok: true,
        summary: `${ambassadors.length} ambassador(s), ${bounties.length} bounty(ies).`,
        ambassadors,
        bounties,
      };
    }
    case 'mvr_resolve_contract': {
      const query = String(strArgs.query ?? strArgs.q ?? strArgs.name ?? '').trim();
      if (!query) return { ok: false, summary: 'Missing query' };
      const network = parseMvrNetwork(strArgs.network);
      const data = await handleMvrResolve(query, network, env);
      const packageId = data.mvr?.packageId;
      const evm = data.ens?.addresses?.['60'];
      const bits = [
        packageId ? `MVR ${data.mvr?.name} -> ${packageId}` : '',
        evm ? `ENS ${data.ens?.name} ETH ${evm}` : '',
      ].filter(Boolean);
      return {
        ok: true,
        summary: bits.length ? bits.join('; ') : `Resolved ${query} (${data.kind}).`,
        data,
      };
    }
    case 'prepare_ambassador_payout': {
      const bountyId = String(strArgs.bountyId ?? strArgs.id ?? '').trim();
      if (!bountyId) return { ok: false, summary: 'Missing bountyId' };
      const { plan, bounty } = await prepareBountyPayout(bountyId, env);
      return {
        ok: true,
        summary: `Prepared unsigned ${plan.amountUsdc} USDC payout to ${plan.resolvedSuiAddress}. Auto-sign is disabled.`,
        plan,
        bounty,
        autoSign: false,
      };
    }
    case 'memory_remember':
    case 'memory_recall':
    case 'memory_forget':
      return callMemoryTool(name, args, request, env);
    case 'shield_mission': {
      const report = await runShieldMission({
        body: args as ShieldMissionRequest,
        request,
        env,
      });
      saveMission(report);
      return {
        ok: true,
        summary: `${report.verdict}: ${report.summary}`,
        report,
        autoSign: false,
      };
    }
    case 'draft_zero_fee_usdc_send': {
      const to = String(strArgs.to ?? '').trim();
      const amount = parseDraftAmount(strArgs.amount);
      if (!to) return { ok: false, summary: 'Missing recipient' };
      if (amount === null || amount < MIN_USDC_BASE_UNITS) {
        return { ok: false, summary: 'Amount must be at least 0.01 USDC for protocol-gasless send_funds.' };
      }
      const preview = {
        to,
        amountUsdcUnits: amount.toString(),
        amountUsdc: (Number(amount) / 1_000_000).toFixed(2),
        method: '0x2::balance::send_funds',
        gasless: true,
        autoSign: false as const,
        note: 'Preview only — the Web3 wallet (passki / Brave Wallet) must confirm. Agents never auto-sign.',
      };
      return { ok: true, summary: `Draft ${preview.amountUsdc} USDC to ${to}, gasless. Unsigned preview only.`, preview };
    }
    default:
      return { ok: false, summary: `Unknown tool ${name}` };
  }
}

function parseDraftAmount(raw: string | undefined): bigint | null {
  if (!raw) return null;
  const text = String(raw).trim();
  if (/^[0-9]+$/.test(text)) {
    const value = BigInt(text);
    return value >= MIN_USDC_BASE_UNITS && text.length >= 5 ? value : value * 1_000_000n;
  }
  if (!/^[0-9]+(\.[0-9]+)?$/.test(text)) return null;
  return BigInt(Math.round(Number(text) * 1_000_000));
}

function jsonRpcResponse(body: unknown, cors: Headers): Response {
  const headers = new Headers(cors);
  headers.set('Content-Type', 'application/json');
  return new Response(JSON.stringify(body), { status: 200, headers });
}
