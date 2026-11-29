/**
 * Walrus upload / download for PersonalVault.
 * Prefers the Worker proxy, then the official HTTP publisher/aggregator,
 * then (optionally) the @mysten/walrus SDK writeBlob path.
 */
import { getBridgeUrl, type SuiNetwork } from './config';
import { envString, trimTrailingSlash } from './config';

export const WALRUS_ENDPOINTS = {
  testnet: {
    aggregator: 'https://aggregator.walrus-testnet.walrus.space',
    publisher: 'https://publisher.walrus-testnet.walrus.space',
    relay: 'https://upload-relay.testnet.walrus.space',
    defaultEpochs: 5,
  },
  mainnet: {
    aggregator: 'https://aggregator.walrus-mainnet.walrus.space',
    publisher: '', // no public unauthenticated publisher
    relay: 'https://upload-relay.mainnet.walrus.space',
    defaultEpochs: 3,
  },
} as const;

export const WALRUS_MAX_BYTES = 10 * 1024 * 1024;

export interface WalrusPutResult {
  blobId: string;
  objectId?: string;
  source: 'worker' | 'publisher' | 'sdk';
  alreadyCertified?: boolean;
}

export function walrusEpochs(network: SuiNetwork): number {
  const override = envString('VITE_WALRUS_EPOCHS');
  if (override && /^\d+$/.test(override)) return Number(override);
  return WALRUS_ENDPOINTS[network].defaultEpochs;
}

export function walrusAggregator(network: SuiNetwork): string {
  return envString('VITE_WALRUS_AGGREGATOR') ?? WALRUS_ENDPOINTS[network].aggregator;
}

export function walrusPublisher(network: SuiNetwork): string | undefined {
  const explicit = envString('VITE_WALRUS_PUBLISHER');
  if (explicit) return explicit;
  return WALRUS_ENDPOINTS[network].publisher || undefined;
}

export function parseWalrusPutResponse(payload: unknown): WalrusPutResult {
  const body = payload as {
    newlyCreated?: { blobObject?: { blobId?: string; id?: string | { id?: string } } };
    alreadyCertified?: { blobId?: string; blobObject?: { id?: string | { id?: string } } };
    blobId?: string;
    objectId?: string;
    source?: WalrusPutResult['source'];
  };
  const objectIdOf = (value: unknown): string | undefined => {
    if (!value) return undefined;
    if (typeof value === 'string') return value;
    if (typeof value === 'object' && value && 'id' in value && typeof (value as { id: unknown }).id === 'string') {
      return (value as { id: string }).id;
    }
    return undefined;
  };
  const blobId =
    body.newlyCreated?.blobObject?.blobId ??
    body.alreadyCertified?.blobId ??
    body.blobId;
  if (!blobId) throw new Error('Walrus upload returned no blob ID.');
  const objectId =
    objectIdOf(body.newlyCreated?.blobObject?.id) ??
    objectIdOf(body.alreadyCertified?.blobObject?.id) ??
    body.objectId;
  return {
    blobId,
    objectId,
    source: body.source ?? 'publisher',
    alreadyCertified: Boolean(body.alreadyCertified),
  };
}

function workerWalrusBase(bridgeUrl?: string): string | undefined {
  const explicit = envString('VITE_WALRUS_PROXY_URL');
  if (explicit) return trimTrailingSlash(explicit);
  const bridge = getBridgeUrl(bridgeUrl);
  return bridge ? `${bridge}/api/walrus` : undefined;
}

export async function putWalrusBlob(
  data: Uint8Array,
  opts: {
    network: SuiNetwork;
    epochs?: number;
    deletable?: boolean;
    sendObjectTo?: string;
    bridgeUrl?: string;
  },
): Promise<WalrusPutResult> {
  if (data.byteLength > WALRUS_MAX_BYTES) {
    throw new Error(`Blob exceeds the ${WALRUS_MAX_BYTES} byte public-publisher limit.`);
  }
  const epochs = opts.epochs ?? walrusEpochs(opts.network);
  const errors: string[] = [];

  const worker = workerWalrusBase(opts.bridgeUrl);
  if (worker) {
    try {
      const url = new URL(`${worker}/publish`);
      url.searchParams.set('epochs', String(epochs));
      url.searchParams.set('network', opts.network);
      if (opts.deletable === false) url.searchParams.set('permanent', 'true');
      if (opts.sendObjectTo) url.searchParams.set('send_object_to', opts.sendObjectTo);
      const res = await fetch(url, {
        method: 'PUT',
        headers: { 'content-type': 'application/octet-stream' },
        body: data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer,
      });
      if (res.ok) {
        const parsed = parseWalrusPutResponse(await res.json());
        return { ...parsed, source: 'worker' };
      }
      errors.push(`worker: HTTP ${res.status}`);
    } catch (err) {
      errors.push(`worker: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const publisher = walrusPublisher(opts.network);
  if (publisher) {
    try {
      const url = new URL(`${trimTrailingSlash(publisher)}/v1/blobs`);
      url.searchParams.set('epochs', String(epochs));
      if (opts.deletable === false) url.searchParams.set('permanent', 'true');
      if (opts.sendObjectTo) url.searchParams.set('send_object_to', opts.sendObjectTo);
      const res = await fetch(url, { method: 'PUT', body: data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer });
      if (res.ok) return { ...parseWalrusPutResponse(await res.json()), source: 'publisher' };
      errors.push(`${publisher}: HTTP ${res.status}`);
    } catch (err) {
      errors.push(`publisher: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  throw new Error(`Walrus upload failed: ${errors.join('; ') || 'no publisher configured for this network.'}`);
}

export async function fetchWalrusBlob(
  blobId: string,
  opts: { network: SuiNetwork; bridgeUrl?: string } = { network: 'testnet' },
): Promise<Uint8Array> {
  const errors: string[] = [];
  const worker = workerWalrusBase(opts.bridgeUrl);
  const urls: string[] = [];
  if (worker) urls.push(`${worker}/blobs/${encodeURIComponent(blobId)}`);
  urls.push(`${trimTrailingSlash(walrusAggregator(opts.network))}/v1/blobs/${encodeURIComponent(blobId)}`);

  for (const url of urls) {
    try {
      const res = await fetch(url);
      if (!res.ok) {
        errors.push(`${url}: HTTP ${res.status}`);
        continue;
      }
      return new Uint8Array(await res.arrayBuffer());
    } catch (err) {
      errors.push(`${url}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  throw new Error(`Walrus download failed: ${errors.join('; ')}`);
}

export function walrusBlobUrl(blobId: string, network: SuiNetwork): string {
  return `${trimTrailingSlash(walrusAggregator(network))}/v1/blobs/${encodeURIComponent(blobId)}`;
}
