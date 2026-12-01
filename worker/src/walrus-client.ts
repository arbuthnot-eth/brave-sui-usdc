/**
 * Testnet-first Walrus HTTP client using the official publisher/aggregator
 * APIs documented at https://docs.wal.app/docs/http-api/storing-blobs
 * and https://docs.wal.app/docs/network-reference.
 *
 *   PUT $PUBLISHER/v1/blobs?epochs=N[&permanent=true]
 *   GET $AGGREGATOR/v1/blobs/<BLOB_ID>
 *
 * The public unauthenticated publisher exists on Testnet only. Mainnet
 * writes are refused unless both an authenticated publisher URL and
 * WALRUS_ALLOW_MAINNET=true are set (off by default; never auto-signs,
 * never spends WAL/SUI from a Worker-held wallet).
 */
import {
  WALRUS_ENDPOINTS,
  WALRUS_MAX_BYTES,
  parseWalrusPutResponse,
  type WalrusPutResult,
} from '../../src/shared/walrus';

export type WalrusClientNetwork = 'testnet' | 'mainnet';

export interface WalrusClientEnv {
  WALRUS_NETWORK?: string;
  WALRUS_PUBLISHER_URL?: string;
  WALRUS_AGGREGATOR_URL?: string;
  WALRUS_ALLOW_MAINNET?: string;
}

export interface WalrusPutOptions {
  epochs?: number;
  permanent?: boolean;
  sendObjectTo?: string;
}

export interface WalrusClient {
  readonly network: WalrusClientNetwork;
  readonly publisher?: string;
  readonly aggregator: string;
  putBlob(data: Uint8Array, options?: WalrusPutOptions): Promise<WalrusPutResult>;
  getBlob(blobId: string): Promise<Uint8Array>;
  blobUrl(blobId: string): string;
}

export class WalrusClientError extends Error {
  readonly status: number;
  constructor(message: string, status = 500) {
    super(message);
    this.name = 'WalrusClientError';
    this.status = status;
  }
}

export function parseWalrusNetwork(value?: string | null): WalrusClientNetwork {
  return (value || 'testnet').toLowerCase() === 'mainnet' ? 'mainnet' : 'testnet';
}

export function mainnetWritesAllowed(env?: WalrusClientEnv | null): boolean {
  return (env?.WALRUS_ALLOW_MAINNET || '').trim().toLowerCase() === 'true';
}

export function resolveWalrusEndpoints(network: WalrusClientNetwork, env?: WalrusClientEnv | null): {
  publisher?: string;
  aggregator: string;
  defaultEpochs: number;
} {
  const publisher = (env?.WALRUS_PUBLISHER_URL || WALRUS_ENDPOINTS[network].publisher || '').replace(/\/+$/, '') || undefined;
  const aggregator = (env?.WALRUS_AGGREGATOR_URL || WALRUS_ENDPOINTS[network].aggregator).replace(/\/+$/, '');
  return { publisher, aggregator, defaultEpochs: WALRUS_ENDPOINTS[network].defaultEpochs };
}

export function createWalrusClient(env?: WalrusClientEnv | null, fetchImpl: typeof fetch = fetch): WalrusClient {
  const network = parseWalrusNetwork(env?.WALRUS_NETWORK);
  const endpoints = resolveWalrusEndpoints(network, env);

  return {
    network,
    publisher: endpoints.publisher,
    aggregator: endpoints.aggregator,
    async putBlob(data, options = {}) {
      if (data.byteLength === 0) throw new WalrusClientError('Empty blob.', 400);
      if (data.byteLength > WALRUS_MAX_BYTES) {
        throw new WalrusClientError(`Blob exceeds the ${WALRUS_MAX_BYTES} byte public-publisher limit.`, 413);
      }
      if (network === 'mainnet' && !mainnetWritesAllowed(env)) {
        throw new WalrusClientError(
          'Mainnet Walrus writes are disabled. Use testnet, or set WALRUS_PUBLISHER_URL and WALRUS_ALLOW_MAINNET=true after an explicit approval. This client never auto-signs and never spends WAL/SUI from a Worker wallet.',
          403,
        );
      }
      if (!endpoints.publisher) {
        throw new WalrusClientError('No Walrus publisher configured for this network.', 503);
      }
      const url = new URL(`${endpoints.publisher}/v1/blobs`);
      url.searchParams.set('epochs', String(options.epochs ?? endpoints.defaultEpochs));
      if (options.permanent) url.searchParams.set('permanent', 'true');
      if (options.sendObjectTo) url.searchParams.set('send_object_to', options.sendObjectTo);
      const res = await fetchImpl(url, {
        method: 'PUT',
        headers: { 'content-type': 'application/octet-stream' },
        body: data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer,
      });
      if (!res.ok) {
        const text = await res.text();
        throw new WalrusClientError(text.slice(0, 400) || `Walrus publisher HTTP ${res.status}`, res.status);
      }
      try {
        return { ...parseWalrusPutResponse(await res.json()), source: 'publisher' };
      } catch (err) {
        throw new WalrusClientError(err instanceof Error ? err.message : String(err), 502);
      }
    },
    async getBlob(blobId) {
      const id = blobId.trim();
      if (!id) throw new WalrusClientError('Missing blob ID.', 400);
      const url = `${endpoints.aggregator}/v1/blobs/${encodeURIComponent(id)}`;
      const res = await fetchImpl(url);
      if (!res.ok) {
        throw new WalrusClientError(`Walrus aggregator HTTP ${res.status}`, res.status);
      }
      return new Uint8Array(await res.arrayBuffer());
    },
    blobUrl(blobId) {
      return `${endpoints.aggregator}/v1/blobs/${encodeURIComponent(blobId)}`;
    },
  };
}

export interface FakeWalrusBlob {
  data: Uint8Array;
  result: WalrusPutResult;
}

/** In-memory publisher/aggregator for tests. Blob IDs are SHA-256 (hex), content-addressed. */
export function createFakeWalrusClient(network: WalrusClientNetwork = 'testnet'): WalrusClient & {
  blobs: Map<string, FakeWalrusBlob>;
} {
  const blobs = new Map<string, FakeWalrusBlob>();
  const aggregator = WALRUS_ENDPOINTS[network].aggregator;
  const publisher = WALRUS_ENDPOINTS[network].publisher || undefined;
  return {
    network,
    publisher,
    aggregator,
    blobs,
    async putBlob(data) {
      if (data.byteLength === 0) throw new WalrusClientError('Empty blob.', 400);
      if (data.byteLength > WALRUS_MAX_BYTES) {
        throw new WalrusClientError(`Blob exceeds the ${WALRUS_MAX_BYTES} byte public-publisher limit.`, 413);
      }
      const blobId = await sha256Hex(data);
      const existing = blobs.get(blobId);
      if (existing) {
        return { ...existing.result, alreadyCertified: true };
      }
      const copy = new Uint8Array(data);
      const result: WalrusPutResult = {
        blobId,
        objectId: `0x${blobId.slice(0, 64)}`,
        source: 'publisher',
        alreadyCertified: false,
      };
      blobs.set(blobId, { data: copy, result });
      return result;
    },
    async getBlob(blobId) {
      const row = blobs.get(blobId.trim());
      if (!row) throw new WalrusClientError('Walrus aggregator HTTP 404', 404);
      return new Uint8Array(row.data);
    },
    blobUrl(blobId) {
      return `${aggregator}/v1/blobs/${encodeURIComponent(blobId)}`;
    },
  };
}

async function sha256Hex(data: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}
