import { WALRUS_ENDPOINTS, WALRUS_MAX_BYTES, parseWalrusPutResponse } from '../../src/shared/walrus';

export type WalrusNetwork = 'mainnet' | 'testnet';

export function publisherFor(network: WalrusNetwork, env: Env): string | undefined {
  if (env.WALRUS_PUBLISHER_URL) return env.WALRUS_PUBLISHER_URL.replace(/\/+$/, '');
  return WALRUS_ENDPOINTS[network].publisher || undefined;
}

export function aggregatorFor(network: WalrusNetwork, env: Env): string {
  if (env.WALRUS_AGGREGATOR_URL) return env.WALRUS_AGGREGATOR_URL.replace(/\/+$/, '');
  return WALRUS_ENDPOINTS[network].aggregator;
}

export async function proxyPublish(
  body: Uint8Array,
  query: { network: WalrusNetwork; epochs?: string; permanent?: string; send_object_to?: string },
  env: Env,
): Promise<{ status: number; payload: unknown }> {
  if (body.byteLength === 0) return { status: 400, payload: { ok: false, error: 'Empty blob.' } };
  if (body.byteLength > WALRUS_MAX_BYTES) {
    return { status: 413, payload: { ok: false, error: 'Blob exceeds the 10 MiB limit.' } };
  }
  const publisher = publisherFor(query.network, env);
  if (!publisher) {
    return {
      status: 503,
      payload: { ok: false, error: 'No Walrus publisher configured for this network. Set WALRUS_PUBLISHER_URL for mainnet.' },
    };
  }
  const url = new URL(`${publisher}/v1/blobs`);
  url.searchParams.set('epochs', query.epochs || String(WALRUS_ENDPOINTS[query.network].defaultEpochs));
  if (query.permanent === 'true') url.searchParams.set('permanent', 'true');
  if (query.send_object_to) url.searchParams.set('send_object_to', query.send_object_to);
  const res = await fetch(url, { method: 'PUT', body });
  if (!res.ok) {
    const text = await res.text();
    return { status: res.status, payload: { ok: false, error: text.slice(0, 400) || `HTTP ${res.status}` } };
  }
  const json = await res.json();
  try {
    return { status: 200, payload: { ok: true, ...parseWalrusPutResponse(json), source: 'publisher' } };
  } catch (err) {
    return { status: 502, payload: { ok: false, error: err instanceof Error ? err.message : String(err) } };
  }
}

export async function proxyGetBlob(blobId: string, network: WalrusNetwork, env: Env): Promise<Response> {
  const url = `${aggregatorFor(network, env)}/v1/blobs/${encodeURIComponent(blobId)}`;
  const res = await fetch(url);
  return new Response(res.body, {
    status: res.status,
    headers: {
      'content-type': res.headers.get('content-type') ?? 'application/octet-stream',
      'cache-control': res.ok ? 'public, max-age=60' : 'no-store',
    },
  });
}
