/**
 * Cloudflare Worker for the Sui USDC Brave extension.
 *
 *   GET  /                  — Brave Shield Agents landing + live sandbox
 *   GET  /shield-console.js — same-origin console JS (no CDN, tight CSP)
 *   GET  /waap-bridge or /auth-bridge — HTTPS sign-in (passkey, Brave Wallet, WaaP)
 *   GET  /bridge.js           — embedded WaaP bridge module (no ASSETS binding required)
 *   GET  /health              — liveness
 *   POST /api/sponsor         — locked-down sponsored-tx gas station
 *   PUT  /api/walrus/publish  — CORS-clean Walrus publisher proxy
 *   GET  /api/walrus/blobs/:id
 *   POST /api/agent/register  — store a disposable strawman key only
 *   DELETE /api/agent/:id     — wipe that key on revoke
 *   POST /api/agent/run       — bounded task under AgentCap policy
 *   GET  /api/ens/resolve     — ENS Universal Username (ENSIP-9 / SLIP-44)
 *   GET  /api/ens/reverse     — ENSIP-19 primary name for EVM, Sui (784), or Solana (501)
 *   GET  /api/ens/lookup      — single-call reverse + forward (primary Solana 501 + multichain)
 *   GET  /api/mvr/resolve     — MVR @org/pkg + ENS contract registry (ENSIP-11 L2s, mvr.* text)
 *   POST /api/tx/inspect      — gasless USDC intent preview (Circle USDC + send_funds + anti-spoof)
 *   GET  /demo/creator        — live creator article with brave-usdc-recipient + x402 meta
 *   GET  /api/creator/discover — SSRF-safe page identity discovery
 *   GET  /pay                 — Brave Pay Link (zero-fee USDC + WaaP)
 *   POST /api/pay-links/verify
 *   POST /api/swarm/lookup    — lookup + optional Walrus snapshot pin
 *   POST /api/swarm/fanout    — scoped strawman agent swarm fan-out
 *   GET  /api/tank/:owner     — Personal Gas & IKA Tank
 *   POST /api/tank/configure  — set monthly USDC budget and split
 *   POST /api/tank/topup-quote
 *   POST /api/tank/link-alias
 *   GET  /api/ens/tx-params   — nonce / gas for an ENS record-update transaction
 *   POST /api/ai/chat         — local-first tool-router; Workers AI / OpenRouter when bound
 *   GET  /api/agents/:id/state
 *   POST /api/agents/:id/chat     — strawman runtime (Durable Object or KV fallback)
 *   POST /api/agents/:id/schedule
 *   GET  /api/x402/resource   — HTTP 402 Payment Required (zero-fee Sui USDC)
 *   POST /api/x402/verify
 *   GET  /api/mcp             — MCP discovery (Streamable HTTP)
 *   POST /api/mcp             — MCP JSON-RPC 2.0 (official AI clients; no subscription proxy)
 *   GET  /api/auth/challenge  — mint a one-time standalone sign-in nonce
 *   GET  /api/auth/session    — current HttpOnly session (no secrets)
 *   POST /api/auth/passkey/options|/verify, /api/auth/siwe/verify,
 *        /api/auth/solana/verify, /api/auth/waap/verify, /api/auth/logout
 *   GET  /api/memory          — Walrus-backed Shield memory agent status
 *   POST /api/memory/remember
 *   POST /api/memory/recall
 *   POST /api/memory/forget
 *   GET  /api/shield/roster   — Director Vale and specialist roster
 *   POST /api/shield/mission  — coordinated Shield mission (never auto-signs)
 *   GET  /api/shield/mission/:id
 *   POST /api/providers/register — self-hosted open-weights x402 hosts (ToS-guarded)
 *   GET  /api/cf/edge-status — colo, SQLite DO, alarms, KV, Workers AI Gemma
 *   GET  /api/v1/flags and /api/flags — feature flags + rollback criteria
 *   GET  /metrics — Prometheus text exposition
 *   GET  /api/v1/slo and /api/slo — availability + p95 latency SLOs/SLIs
 *   GET  /api/v1/models
 *   GET  /api/v1/byo-key      — official client-direct BYO-key policy (keys never stored)
 *   POST /api/v1/chat/completions — 402 / X-PAYMENT to the host payout address
 *   POST /api/inference/quote     — Google Strawman pay-per-inference quote (Gemma / BYO Gemini)
 *   POST /api/rentals/quote       — local compute slot quote (15m / 1h / 4h)
 *   POST /api/rentals/lease       — x402-settled lease + verifiable receipt
 *   GET  /api/rentals             — list receipts by id or owner
 *   POST /api/ambassadors/register
 *   GET  /api/ambassadors
 *   POST /api/bounties/create
 *   POST /api/bounties/:id/prepare-payout
 *   POST /api/bounties/:id/mark-paid
 */



import { isAllowedBridgeOrigin, isValidExtensionId } from '../../src/shared/bridge-auth';
import { AgentPolicyError } from '../../src/shared/strawman';
import { agentStoreMode, publicAgentView, registerAgent, revokeAgent, runAgentTask } from './agent';
import { BRIDGE_JS_GZIP_B64 } from './bridge-bundle.generated';

let cachedBridgeJs: string | undefined;

function gzipBytesFromB64(value: string): Uint8Array {
  const bin = atob(value);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

async function decodeBridgeJs(): Promise<string> {
  if (cachedBridgeJs) return cachedBridgeJs;
  const stream = new Blob([gzipBytesFromB64(BRIDGE_JS_GZIP_B64)]).stream().pipeThrough(new DecompressionStream('gzip'));
  cachedBridgeJs = await new Response(stream).text();
  return cachedBridgeJs;
}

import { bridgePageHtml } from './bridge-html';
import { errorStatus, sponsorTransaction, type SponsorRequestBody } from './sponsor';
import { EnsHttpError, handleEnsResolve, handleEnsReverse, handleEnsTxParams } from './ens';
import { handleEnsLookup } from './lookup';
import { handleSwarmFanout, swarmErrorStatus } from './swarm';
import {
  applyTankTopUp,
  configureTank,
  getPublicTank,
  linkTankAlias,
  quoteTankTopUp,
  tankErrorStatus,
} from './gas-tank';
import { proxyGetBlob, proxyPublish, type WalrusNetwork } from './walrus-proxy';
import { aiBackendMode, handleAiChat } from './ai-chat';
import { handleX402 } from './x402';
import { routeStrawmanAgent, strawmanRuntimeEnabled, StrawmanAgentDO } from './strawman-agent-do';
import { ShieldDirectorDO } from './shield-director-do';
import { handleShieldRoutes } from './shield-mission';
import { handleEdgeStatus } from './edge-plane';
import {
  attachAtlasHeaders,
  flagsFromEnv,
  loadFlagOverrides,
  prometheusBody,
  sloReport,
} from './atlas-observability';
import { handleMcp } from './mcp';
import { handleAuthRoutes } from './auth-session';
import { handleMemoryRoutes } from './memory-agent';
import { handleByoKey, handleChatCompletions, handleModelsList, handleProviderRegister } from './model-router';
import { handleInferenceQuote, handleRentalLease, handleRentalList, handleRentalQuote } from './rentals';
import { handleAmbassadorRoutes } from './ambassadors';
import { handleMvrResolve, MvrHttpError, parseMvrNetwork } from './mvr';
import { handleTxInspect, TxInspectHttpError } from './tx-inspect';
import {
  creatorDemoHtml,
  handleCreatorDiscover,
  handlePayLinkVerify,
  handlePayPage,
  PublicPageError,
} from './public-pages';
import { braveShieldAgentsLandingHtml, LANDING_HEADERS, SHIELD_CONSOLE_HEADERS, shieldConsoleJs } from './landing';
import { UnsafeUrlError } from '../../src/shared/safe-https';
import { ATLAS_API_VERSION, ATLAS_LEGACY_SERVICE, ATLAS_NAME, ATLAS_SERVICE } from '../../src/shared/atlas';

export { StrawmanAgentDO, ShieldDirectorDO };

const PAGE_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'content-security-policy': [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: https:",
    "frame-src https://waap.xyz https://*.waap.xyz https://staging.waap.xyz https://silksecure.net https://*.silksecure.net https://silk-wallet.com https://*.silk-wallet.com https://auth.waap.xyz",
    "connect-src 'self' https://waap.xyz https://*.waap.xyz https://staging.waap.xyz https://auth.waap.xyz https://silksecure.net https://*.silksecure.net https://silk-wallet.com https://*.silk-wallet.com https://prod-waap-ws-relay.fly.dev wss://prod-waap-ws-relay.fly.dev",
    "worker-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
  ].join('; '),
  'permissions-policy': 'publickey-credentials-get=(self), publickey-credentials-create=(self)',
};

function extraOrigins(env: Env): string[] {
  return (env.EXTRA_BRIDGE_ORIGINS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function isAllowedApiOrigin(origin: string | null, env: Env): boolean {
  if (!origin) return true;
  if (isAllowedBridgeOrigin(origin, extraOrigins(env))) return true;
  try {
    const url = new URL(origin);
    if (url.protocol === 'chrome-extension:' && isValidExtensionId(url.hostname)) return true;
  } catch {
    return false;
  }
  return false;
}

function corsHeaders(origin: string | null, env: Env, methods: string): Headers {
  const headers = new Headers({
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  if (origin && isAllowedApiOrigin(origin, env)) {
    headers.set('access-control-allow-origin', origin);
    headers.set('access-control-allow-headers', 'content-type, authorization, x-agent-cap, x-payment, payment-required, x-payment-response, payment-response, mcp-session-id');
    headers.set('access-control-expose-headers', 'x-payment, payment-required, x-payment-response, payment-response');
    headers.set('access-control-allow-methods', methods);
    headers.set('vary', 'origin');
  }
  return headers;
}

function json(data: unknown, status: number, origin: string | null, env: Env, methods = 'GET, PUT, POST, DELETE, OPTIONS'): Response {
  return new Response(JSON.stringify(data), { status, headers: corsHeaders(origin, env, methods) });
}

function clientIp(request: Request): string | undefined {
  return request.headers.get('cf-connecting-ip') ?? request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ?? undefined;
}

function parseNetwork(value: string | null, env: Env): WalrusNetwork {
  const raw = (value || env.WALRUS_NETWORK || 'testnet').toLowerCase();
  return raw === 'mainnet' ? 'mainnet' : 'testnet';
}

async function handleFetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const origin = request.headers.get('origin');

    if (request.method === 'OPTIONS' && url.pathname.startsWith('/api/')) {
      return json({ ok: true }, 204, origin, env);
    }

    if ((request.method === 'GET' || request.method === 'HEAD') && (url.pathname === '/health' || url.pathname === '/api/health')) {
      const body = JSON.stringify({
        ok: true,
        name: ATLAS_NAME,
        service: ATLAS_SERVICE,
        legacyService: ATLAS_LEGACY_SERVICE,
        agentStore: agentStoreMode(env),
        ai: aiBackendMode(env),
        durableObjects: strawmanRuntimeEnabled(env),
        x402: true,
        mcp: true,
        walrusMemory: true,
        standaloneAuth: true,
        modelRouter: true,
        ambassadors: true,
        mvr: true,
        txInspect: true,
        creatorDiscovery: true,
        payLinks: true,
        walletFirewall: true,
        waapOfficialSdk: true,
        googleStrawman: true,
        cloudflareEdge: true,
        workersAi: Boolean(env.AI),
        sqliteDo: Boolean(env.STRAWMAN_AGENTS),
        alarms: true,
      });
      const headers = corsHeaders(origin, env, 'GET, HEAD, OPTIONS');
      return new Response(request.method === 'HEAD' ? null : body, { status: 200, headers });
    }

    const flagsPath = url.pathname === '/api/v1/flags' || url.pathname === '/api/flags';
    if ((request.method === 'GET' || request.method === 'HEAD') && flagsPath) {
      const flags = flagsFromEnv(env, await loadFlagOverrides(env));
      const body = {
        ok: true,
        name: ATLAS_NAME,
        service: ATLAS_SERVICE,
        apiVersion: ATLAS_API_VERSION,
        flags,
        killSwitch: 'Disable a flag instantly with ATLAS_DISABLED_FLAGS or a StrawmanAgentDO feature_flags override. Each flag ships rollback criteria and a rollback action.',
      };
      const headers = corsHeaders(origin, env, 'GET, HEAD, OPTIONS');
      return new Response(request.method === 'HEAD' ? null : JSON.stringify(body), { status: 200, headers });
    }

    const metricsPath = url.pathname === '/metrics' || url.pathname === '/api/v1/metrics' || url.pathname === '/api/metrics';
    if ((request.method === 'GET' || request.method === 'HEAD') && metricsPath) {
      const headers = corsHeaders(origin, env, 'GET, HEAD, OPTIONS');
      headers.set('content-type', 'text/plain; version=0.0.4; charset=utf-8');
      const body = prometheusBody();
      return new Response(request.method === 'HEAD' ? null : body, { status: 200, headers });
    }

    const sloPath = url.pathname === '/api/v1/slo' || url.pathname === '/api/slo';
    if ((request.method === 'GET' || request.method === 'HEAD') && sloPath) {
      return new Response(JSON.stringify(sloReport()), { status: 200, headers: corsHeaders(origin, env, 'GET, HEAD, OPTIONS') });
    }

    if ((request.method === 'GET' || request.method === 'HEAD') && url.pathname === '/api/v1/health') {
      const healthUrl = new URL(request.url);
      healthUrl.pathname = '/health';
      return handleFetch(new Request(healthUrl, request), env);
    }

    if ((request.method === 'GET' || request.method === 'HEAD') && url.pathname === '/api/v1/cf/edge-status') {
      const statusUrl = new URL(request.url);
      statusUrl.pathname = '/api/cf/edge-status';
      return handleFetch(new Request(statusUrl, request), env);
    }

    if ((request.method === 'GET' || request.method === 'HEAD') && url.pathname === '/api/cf/edge-status') {
      const status = await handleEdgeStatus(request, env);
      const headers = corsHeaders(origin, env, 'GET, HEAD, OPTIONS');
      for (const [key, value] of status.headers) headers.set(key, value);
      return new Response(request.method === 'HEAD' ? null : status.body, { status: 200, headers });
    }

    if ((request.method === 'GET' || request.method === 'HEAD') && url.pathname === '/') {
      return new Response(request.method === 'HEAD' ? null : braveShieldAgentsLandingHtml(), { status: 200, headers: LANDING_HEADERS });
    }

    if ((request.method === 'GET' || request.method === 'HEAD') && url.pathname === '/shield-console.js') {
      return new Response(request.method === 'HEAD' ? null : shieldConsoleJs(), { status: 200, headers: SHIELD_CONSOLE_HEADERS });
    }

    if ((request.method === 'GET' || request.method === 'HEAD') && (url.pathname === '/waap-bridge' || url.pathname === '/auth-bridge')) {
      return new Response(request.method === 'HEAD' ? null : bridgePageHtml(), { status: 200, headers: PAGE_HEADERS });
    }

    if ((request.method === 'GET' || request.method === 'HEAD') && url.pathname === '/demo/creator') {
      return new Response(request.method === 'HEAD' ? null : creatorDemoHtml(url.origin), { status: 200, headers: PAGE_HEADERS });
    }

    if ((request.method === 'GET' || request.method === 'HEAD') && url.pathname === '/pay') {
      const page = await handlePayPage(url, env);
      return new Response(request.method === 'HEAD' ? null : page.html, { status: page.status, headers: PAGE_HEADERS });
    }

    if (request.method === 'GET' && url.pathname === '/api/creator/discover') {
      try {
        const target = url.searchParams.get('url') ?? '';
        return json(await handleCreatorDiscover(target, env, url.origin), 200, origin, env, 'GET, OPTIONS');
      } catch (error) {
        if (error instanceof UnsafeUrlError) {
          return json({ ok: false, error: error.message, code: 'UNSAFE_URL' }, 400, origin, env, 'GET, OPTIONS');
        }
        if (error instanceof PublicPageError) {
          return json({ ok: false, error: error.message, code: error.code }, error.status, origin, env, 'GET, OPTIONS');
        }
        return json({ ok: false, error: error instanceof Error ? error.message : 'Discovery failed.' }, 500, origin, env, 'GET, OPTIONS');
      }
    }

    if (request.method === 'POST' && url.pathname === '/api/pay-links/verify') {
      try {
        const body = await request.json();
        return json(await handlePayLinkVerify(body, url.origin, env), 200, origin, env, 'POST, OPTIONS');
      } catch (error) {
        if (error instanceof PublicPageError) {
          return json({ ok: false, error: error.message, code: error.code }, error.status, origin, env, 'POST, OPTIONS');
        }
        const message = error instanceof Error ? error.message : 'Pay link verification failed.';
        return json({ ok: false, error: message, code: 'INVALID_ARGUMENT' }, 400, origin, env, 'POST, OPTIONS');
      }
    }

    if ((request.method === 'GET' || request.method === 'HEAD') && url.pathname === '/bridge.js') {
      const headers = new Headers({
        'content-type': 'application/javascript; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      return new Response(request.method === 'HEAD' ? null : await decodeBridgeJs(), { status: 200, headers });
    }

    if (request.method === 'GET' && url.pathname === '/api/ens/resolve') {
      try {
        const name = url.searchParams.get('name') ?? '';
        return json(await handleEnsResolve(name, env), 200, origin, env, 'GET, OPTIONS');
      } catch (error) {
        const status = error instanceof EnsHttpError ? error.status : 500;
        return json({ ok: false, error: error instanceof Error ? error.message : String(error) }, status, origin, env, 'GET, OPTIONS');
      }
    }

    if (request.method === 'GET' && url.pathname === '/api/ens/reverse') {
      try {
        const address = url.searchParams.get('address') ?? '';
        const coinType = url.searchParams.get('coinType');
        return json(await handleEnsReverse(address, env, fetch, coinType), 200, origin, env, 'GET, OPTIONS');
      } catch (error) {
        const status = error instanceof EnsHttpError ? error.status : 500;
        return json({ ok: false, error: error instanceof Error ? error.message : String(error) }, status, origin, env, 'GET, OPTIONS');
      }
    }

    if (request.method === 'GET' && url.pathname === '/api/ens/lookup') {
      try {
        const address = url.searchParams.get('address') ?? url.searchParams.get('name') ?? '';
        const walrus = url.searchParams.get('walrus') === 'true' || url.searchParams.get('walrus') === '1';
        const network = (url.searchParams.get('network') === 'mainnet' ? 'mainnet' : 'testnet') as 'mainnet' | 'testnet';
        return json(await handleEnsLookup(address, env, fetch, {
          coinType: url.searchParams.get('coinType'),
          walrus,
          network,
        }), 200, origin, env, 'GET, OPTIONS');
      } catch (error) {
        const status = error instanceof EnsHttpError ? error.status : 500;
        return json({ ok: false, error: error instanceof Error ? error.message : String(error) }, status, origin, env, 'GET, OPTIONS');
      }
    }

    if (request.method === 'GET' && url.pathname === '/api/ens/tx-params') {
      try {
        return json(await handleEnsTxParams({
          from: url.searchParams.get('from') ?? undefined,
          to: url.searchParams.get('to') ?? undefined,
          data: url.searchParams.get('data') ?? undefined,
        }, env), 200, origin, env, 'GET, OPTIONS');
      } catch (error) {
        const status = error instanceof EnsHttpError ? error.status : 500;
        return json({ ok: false, error: error instanceof Error ? error.message : String(error) }, status, origin, env, 'GET, OPTIONS');
      }
    }

    if (request.method === 'POST' && url.pathname === '/api/sponsor') {
      try {
        const body = (await request.json()) as SponsorRequestBody;
        const result = await sponsorTransaction(body, env, { clientIp: clientIp(request) });
        return json({ ok: true, ...result }, 200, origin, env, 'POST, OPTIONS');
      } catch (error) {
        const status = errorStatus(error);
        const message = error instanceof Error ? error.message : String(error);
        console.error(JSON.stringify({ event: 'sponsor_error', status, message }));
        return json({ ok: false, error: message }, status, origin, env, 'POST, OPTIONS');
      }
    }

    if (request.method === 'PUT' && url.pathname === '/api/walrus/publish') {
      if (origin && !isAllowedApiOrigin(origin, env)) return json({ ok: false, error: 'Origin not allowed.' }, 403, origin, env);
      const bytes = new Uint8Array(await request.arrayBuffer());
      const result = await proxyPublish(bytes, {
        network: parseNetwork(url.searchParams.get('network'), env),
        epochs: url.searchParams.get('epochs') ?? undefined,
        permanent: url.searchParams.get('permanent') ?? undefined,
        send_object_to: url.searchParams.get('send_object_to') ?? undefined,
      }, env);
      return json(result.payload, result.status, origin, env);
    }

    const blobMatch = url.pathname.match(/^\/api\/walrus\/blobs\/([^/]+)$/);
    if (request.method === 'GET' && blobMatch) {
      if (origin && !isAllowedApiOrigin(origin, env)) return json({ ok: false, error: 'Origin not allowed.' }, 403, origin, env);
      const upstream = await proxyGetBlob(
        decodeURIComponent(blobMatch[1]),
        parseNetwork(url.searchParams.get('network'), env),
        env,
      );
      const headers = new Headers(upstream.headers);
      if (origin && isAllowedApiOrigin(origin, env)) {
        headers.set('access-control-allow-origin', origin);
        headers.set('vary', 'origin');
      }
      return new Response(upstream.body, { status: upstream.status, headers });
    }

    const authResponse = await handleAuthRoutes(request, env, corsHeaders(origin, env, 'GET, HEAD, POST, OPTIONS'));
    if (authResponse) return authResponse;

    const memoryResponse = await handleMemoryRoutes(request, env, corsHeaders(origin, env, 'GET, HEAD, POST, OPTIONS'));
    if (memoryResponse) return memoryResponse;

    const shieldResponse = await handleShieldRoutes(request, env, corsHeaders(origin, env, 'GET, HEAD, POST, OPTIONS'));
    if (shieldResponse) return shieldResponse;

    if (request.method === 'POST' && url.pathname === '/api/agent/register') {
      if (origin && !isAllowedApiOrigin(origin, env)) return json({ ok: false, error: 'Origin not allowed.' }, 403, origin, env);
      try {
        const body = (await request.json()) as {
          secretKey?: string;
          agentCapId?: string;
          vaultId?: string;
          agentAddress?: string;
          scopes?: number;
          expiresMs?: number;
          label?: string;
          owner?: string;
        };
        const result = await registerAgent({
          secretKey: body.secretKey ?? '',
          agentCapId: body.agentCapId ?? '',
          vaultId: body.vaultId ?? '',
          agentAddress: body.agentAddress ?? '',
          scopes: Number(body.scopes ?? 0),
          expiresMs: Number(body.expiresMs ?? 0),
          label: body.label,
          owner: body.owner,
        }, env);
        return json(result, 200, origin, env);
      } catch (error) {
        return json({ ok: false, error: error instanceof Error ? error.message : String(error) }, 400, origin, env);
      }
    }

    const agentMatch = url.pathname.match(/^\/api\/agent\/([^/]+)$/);
    if (request.method === 'DELETE' && agentMatch && agentMatch[1] !== 'register' && agentMatch[1] !== 'run') {
      if (origin && !isAllowedApiOrigin(origin, env)) return json({ ok: false, error: 'Origin not allowed.' }, 403, origin, env);
      return json(await revokeAgent(decodeURIComponent(agentMatch[1]), env), 200, origin, env);
    }

    if (request.method === 'GET' && agentMatch && agentMatch[1] !== 'register' && agentMatch[1] !== 'run') {
      const view = await publicAgentView(decodeURIComponent(agentMatch[1]), env);
      if (!view) return json({ ok: false, error: 'Unknown strawman agent.' }, 404, origin, env);
      return json({ ok: true, agent: view }, 200, origin, env);
    }

    if (request.method === 'POST' && url.pathname === '/api/agent/run') {
      if (origin && !isAllowedApiOrigin(origin, env)) return json({ ok: false, error: 'Origin not allowed.' }, 403, origin, env);
      try {
        const body = (await request.json()) as {
          agentCapId?: string;
          task?: 'append_note' | 'summarize' | 'read_memory';
          note?: string;
          vaultRecordText?: string;
          sourceDomain?: 'vault' | 'memory';
        };
        if (!body.agentCapId || !body.task) {
          return json({ ok: false, error: 'agentCapId and task are required.' }, 400, origin, env);
        }
        const result = await runAgentTask({
          agentCapId: body.agentCapId,
          task: body.task,
          note: body.note,
          vaultRecordText: body.vaultRecordText,
          sourceDomain: body.sourceDomain,
        }, env);
        return json({
          ok: true,
          result: result.result,
          memoryEntry: result.memoryEntry,
          memoryHead: {
            contentHash: result.memoryEntry.contentHash,
            at: result.memoryEntry.at,
            task: result.memoryEntry.task,
          },
          policy: result.policy,
        }, 200, origin, env);
      } catch (error) {
        const status = error instanceof AgentPolicyError ? 403 : 400;
        return json({ ok: false, error: error instanceof Error ? error.message : String(error) }, status, origin, env);
      }
    }

    if (request.method === 'POST' && (url.pathname === '/api/swarm/lookup' || url.pathname === '/api/ens/lookup')) {
      try {
        const body = (await request.json()) as { address?: string; name?: string; coinType?: number | string; walrus?: boolean; network?: 'mainnet' | 'testnet' };
        const address = body.address ?? body.name ?? '';
        return json(await handleEnsLookup(address, env, fetch, {
          coinType: body.coinType,
          walrus: body.walrus !== false,
          network: body.network === 'mainnet' ? 'mainnet' : 'testnet',
        }), 200, origin, env, 'POST, OPTIONS');
      } catch (error) {
        const status = error instanceof EnsHttpError ? error.status : 500;
        return json({ ok: false, error: error instanceof Error ? error.message : String(error) }, status, origin, env, 'POST, OPTIONS');
      }
    }

    if (request.method === 'POST' && url.pathname === '/api/swarm/fanout') {
      try {
        const body = (await request.json()) as Parameters<typeof handleSwarmFanout>[0];
        return json(await handleSwarmFanout(body, env), 200, origin, env, 'POST, OPTIONS');
      } catch (error) {
        return json({ ok: false, error: error instanceof Error ? error.message : String(error) }, swarmErrorStatus(error), origin, env, 'POST, OPTIONS');
      }
    }

    const tankOwnerMatch = url.pathname.match(/^\/api\/tank\/([^/]+)$/);
    if (request.method === 'GET' && tankOwnerMatch && !['configure', 'topup-quote', 'link-alias', 'apply-topup'].includes(tankOwnerMatch[1])) {
      try {
        const owner = decodeURIComponent(tankOwnerMatch[1]);
        const tank = await getPublicTank(owner, env);
        if (!tank) return json({ ok: false, error: 'No Gas & IKA Tank is configured for this owner.' }, 404, origin, env, 'GET, OPTIONS');
        return json({ ok: true, tank, store: env.AGENT_STORE ? 'kv' : 'memory' }, 200, origin, env, 'GET, OPTIONS');
      } catch (error) {
        return json({ ok: false, error: error instanceof Error ? error.message : String(error) }, tankErrorStatus(error), origin, env, 'GET, OPTIONS');
      }
    }

    if (request.method === 'POST' && url.pathname === '/api/tank/configure') {
      try {
        const body = (await request.json()) as Parameters<typeof configureTank>[0];
        const tank = await configureTank(body, env);
        return json({ ok: true, tank }, 200, origin, env, 'POST, OPTIONS');
      } catch (error) {
        return json({ ok: false, error: error instanceof Error ? error.message : String(error) }, tankErrorStatus(error), origin, env, 'POST, OPTIONS');
      }
    }

    if (request.method === 'POST' && url.pathname === '/api/tank/topup-quote') {
      try {
        const body = (await request.json()) as Parameters<typeof quoteTankTopUp>[0];
        return json(await quoteTankTopUp(body, env), 200, origin, env, 'POST, OPTIONS');
      } catch (error) {
        return json({ ok: false, error: error instanceof Error ? error.message : String(error) }, tankErrorStatus(error), origin, env, 'POST, OPTIONS');
      }
    }

    if (request.method === 'POST' && url.pathname === '/api/tank/link-alias') {
      try {
        const body = (await request.json()) as Parameters<typeof linkTankAlias>[0];
        const tank = await linkTankAlias(body, env);
        return json({ ok: true, tank }, 200, origin, env, 'POST, OPTIONS');
      } catch (error) {
        return json({ ok: false, error: error instanceof Error ? error.message : String(error) }, tankErrorStatus(error), origin, env, 'POST, OPTIONS');
      }
    }

    if (request.method === 'POST' && url.pathname === '/api/tank/apply-topup') {
      try {
        const body = (await request.json()) as Parameters<typeof applyTankTopUp>[0];
        const tank = await applyTankTopUp(body, env);
        return json({ ok: true, tank }, 200, origin, env, 'POST, OPTIONS');
      } catch (error) {
        return json({ ok: false, error: error instanceof Error ? error.message : String(error) }, tankErrorStatus(error), origin, env, 'POST, OPTIONS');
      }
    }

    if (request.method === 'POST' && url.pathname === '/api/ai/chat') {
      return handleAiChat(request, env, corsHeaders(origin, env, 'POST, OPTIONS'));
    }

    if (url.pathname === '/api/x402/resource' || url.pathname === '/api/x402/verify') {
      if (request.method !== 'GET' && request.method !== 'POST' && request.method !== 'HEAD') {
        return json({ ok: false, error: 'Method not allowed' }, 405, origin, env, 'GET, POST, OPTIONS');
      }
      return handleX402(request, env, corsHeaders(origin, env, 'GET, POST, OPTIONS'));
    }

    if (request.method === 'GET' && url.pathname === '/api/mvr/resolve') {
      try {
        const q = url.searchParams.get('q') ?? url.searchParams.get('name') ?? '';
        return json(await handleMvrResolve(q, parseMvrNetwork(url.searchParams.get('network')), env), 200, origin, env, 'GET, OPTIONS');
      } catch (error) {
        const status = error instanceof MvrHttpError ? error.status : 500;
        return json({ ok: false, error: error instanceof Error ? error.message : 'MVR resolve failed.' }, status, origin, env, 'GET, OPTIONS');
      }
    }

    if (request.method === 'POST' && url.pathname === '/api/tx/inspect') {
      try {
        const body = await request.json();
        return json(handleTxInspect(body), 200, origin, env, 'POST, OPTIONS');
      } catch (error) {
        if (error instanceof TxInspectHttpError) {
          return json(error.body, error.status, origin, env, 'POST, OPTIONS');
        }
        const message = error instanceof Error ? error.message : 'Transaction inspection failed.';
        return json({ ok: false, error: message, code: 'INVALID_ARGUMENT' }, 400, origin, env, 'POST, OPTIONS');
      }
    }

    if (url.pathname === '/api/mcp') {
      return handleMcp(request, env, corsHeaders(origin, env, 'GET, POST, OPTIONS'));
    }

    if (request.method === 'POST' && url.pathname === '/api/providers/register') {
      return handleProviderRegister(request, env, corsHeaders(origin, env, 'POST, OPTIONS'));
    }

    if ((request.method === 'GET' || request.method === 'HEAD') && url.pathname === '/api/v1/models') {
      return handleModelsList(env, corsHeaders(origin, env, 'GET, OPTIONS'));
    }

    if ((request.method === 'GET' || request.method === 'HEAD') && url.pathname === '/api/v1/byo-key') {
      return handleByoKey(corsHeaders(origin, env, 'GET, OPTIONS'));
    }

    if (url.pathname === '/api/v1/chat/completions') {
      return handleChatCompletions(request, env, corsHeaders(origin, env, 'POST, OPTIONS'));
    }

    if (request.method === 'POST' && url.pathname === '/api/inference/quote') {
      return handleInferenceQuote(request, env, corsHeaders(origin, env, 'POST, OPTIONS'));
    }

    if (request.method === 'POST' && url.pathname === '/api/rentals/quote') {
      return handleRentalQuote(request, env, corsHeaders(origin, env, 'POST, OPTIONS'));
    }

    if (request.method === 'POST' && url.pathname === '/api/rentals/lease') {
      return handleRentalLease(request, env, corsHeaders(origin, env, 'POST, OPTIONS'));
    }

    if (request.method === 'GET' && url.pathname === '/api/rentals') {
      return handleRentalList(request, env, corsHeaders(origin, env, 'GET, OPTIONS'));
    }

    const ambassadorResponse = await handleAmbassadorRoutes(request, env, corsHeaders(origin, env, 'GET, POST, OPTIONS'));
    if (ambassadorResponse) return ambassadorResponse;

    if (url.pathname.startsWith('/api/agents/')) {
      const routed = await routeStrawmanAgent(request, env, corsHeaders(origin, env, 'GET, POST, PUT, OPTIONS'));
      if (routed) return routed;
    }

    if (request.method === 'GET' && env.ASSETS) {
      return env.ASSETS.fetch(request);
    }
    return json({ ok: false, error: 'Not found.' }, 404, origin, env);
}

export default {
  async fetch(request: Request, env: Env = {} as Env): Promise<Response> {
    const started = Date.now();
    return attachAtlasHeaders(await handleFetch(request, env), request, env, started);
  },
} satisfies ExportedHandler<Env>;
