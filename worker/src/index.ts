/**
 * Cloudflare Worker for the Sui USDC Brave extension.
 *
 *   GET  /  or  /waap-bridge  — HTTPS page that runs initWaaPSui (the
 *                                chrome-extension:// origin cannot ping
 *                                waap.xyz; see worker/README.md).
 *   GET  /health              — liveness
 *   POST /api/sponsor         — locked-down sponsored-tx gas station
 */
import { isAllowedBridgeOrigin } from '../../src/shared/bridge-auth';
import { bridgePageHtml } from './bridge-html';
import { errorStatus, sponsorTransaction, type SponsorRequestBody } from './sponsor';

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
};

function json(data: unknown, status = 200, origin?: string | null): Response {
  const headers = new Headers({
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  if (origin && isAllowedBridgeOrigin(origin)) {
    headers.set('access-control-allow-origin', origin);
    headers.set('access-control-allow-headers', 'content-type');
    headers.set('access-control-allow-methods', 'POST, OPTIONS');
    headers.set('vary', 'origin');
  }
  return new Response(JSON.stringify(data), { status, headers });
}

function clientIp(request: Request): string | undefined {
  return request.headers.get('cf-connecting-ip') ?? request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ?? undefined;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === 'OPTIONS' && url.pathname === '/api/sponsor') {
      return json({ ok: true }, 204, request.headers.get('origin'));
    }

    if (request.method === 'GET' && (url.pathname === '/health' || url.pathname === '/api/health')) {
      return json({ ok: true, service: 'sui-usdc-worker' });
    }

    if (request.method === 'GET' && (url.pathname === '/' || url.pathname === '/waap-bridge')) {
      return new Response(bridgePageHtml(), { status: 200, headers: PAGE_HEADERS });
    }

    if (request.method === 'POST' && url.pathname === '/api/sponsor') {
      try {
        const body = (await request.json()) as SponsorRequestBody;
        const result = await sponsorTransaction(body, env, { clientIp: clientIp(request) });
        return json({ ok: true, ...result }, 200, request.headers.get('origin'));
      } catch (error) {
        const status = errorStatus(error);
        const message = error instanceof Error ? error.message : String(error);
        console.error(JSON.stringify({ event: 'sponsor_error', status, message }));
        return json({ ok: false, error: message }, status, request.headers.get('origin'));
      }
    }

    if (request.method === 'GET' && env.ASSETS) {
      return env.ASSETS.fetch(request);
    }
    return json({ ok: false, error: 'Not found.' }, 404);
  },
} satisfies ExportedHandler<Env>;
