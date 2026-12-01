import { afterEach, describe, expect, it, vi } from 'vitest';
import { WALRUS_ENDPOINTS, WALRUS_MAX_BYTES } from '../../src/shared/walrus';
import {
  WalrusClientError,
  createFakeWalrusClient,
  createWalrusClient,
  mainnetWritesAllowed,
  parseWalrusNetwork,
} from '../src/walrus-client';

describe('Walrus HTTP client', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('defaults to official testnet publisher and aggregator endpoints', () => {
    const client = createWalrusClient();
    expect(client.network).toBe('testnet');
    expect(client.publisher).toBe(WALRUS_ENDPOINTS.testnet.publisher);
    expect(client.aggregator).toBe(WALRUS_ENDPOINTS.testnet.aggregator);
    expect(parseWalrusNetwork('MAINNET')).toBe('mainnet');
    expect(mainnetWritesAllowed({})).toBe(false);
  });

  it('parses newlyCreated and alreadyCertified publisher responses', async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      expect(url).toContain('/v1/blobs?epochs=5');
      return new Response(JSON.stringify({
        newlyCreated: { blobObject: { blobId: 'blob-created', id: '0xobj' } },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    const client = createWalrusClient({}, fetchImpl as unknown as typeof fetch);
    const created = await client.putBlob(new TextEncoder().encode('hello walrus'));
    expect(created).toMatchObject({ blobId: 'blob-created', objectId: '0xobj', source: 'publisher' });

    const certifiedFetch = vi.fn(async () => new Response(JSON.stringify({
      alreadyCertified: { blobId: 'blob-existing', endEpoch: 35 },
    }), { status: 200 }));
    const certified = await createWalrusClient({}, certifiedFetch as unknown as typeof fetch)
      .putBlob(new TextEncoder().encode('hello walrus'));
    expect(certified.blobId).toBe('blob-existing');
    expect(certified.alreadyCertified).toBe(true);
  });

  it('refuses mainnet writes unless WALRUS_ALLOW_MAINNET is explicitly true', async () => {
    const fetchImpl = vi.fn();
    const denied = createWalrusClient({
      WALRUS_NETWORK: 'mainnet',
      WALRUS_PUBLISHER_URL: 'https://publisher.example.invalid',
    }, fetchImpl as unknown as typeof fetch);
    await expect(denied.putBlob(new TextEncoder().encode('nope'))).rejects.toMatchObject({
      name: 'WalrusClientError',
      status: 403,
    });
    expect(fetchImpl).not.toHaveBeenCalled();

    const allowed = createWalrusClient({
      WALRUS_NETWORK: 'mainnet',
      WALRUS_PUBLISHER_URL: 'https://publisher.example.invalid',
      WALRUS_ALLOW_MAINNET: 'true',
    }, vi.fn(async () => new Response(JSON.stringify({ blobId: 'ok' }), { status: 200 })) as unknown as typeof fetch);
    const result = await allowed.putBlob(new TextEncoder().encode('approved'));
    expect(result.blobId).toBe('ok');
  });

  it('rejects empty and oversized blobs and surfaces publisher errors', async () => {
    const client = createWalrusClient({}, vi.fn() as unknown as typeof fetch);
    await expect(client.putBlob(new Uint8Array())).rejects.toBeInstanceOf(WalrusClientError);
    await expect(client.putBlob(new Uint8Array(WALRUS_MAX_BYTES + 1))).rejects.toMatchObject({ status: 413 });

    const failing = createWalrusClient({}, vi.fn(async () => new Response('quota', { status: 429 })) as unknown as typeof fetch);
    await expect(failing.putBlob(new TextEncoder().encode('x'))).rejects.toMatchObject({ status: 429 });
  });

  it('reads blobs from the aggregator and builds a public URL', async () => {
    const body = new Uint8Array([1, 2, 3]);
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      expect(String(input)).toBe(`${WALRUS_ENDPOINTS.testnet.aggregator}/v1/blobs/abc`);
      return new Response(body, { status: 200 });
    });
    const client = createWalrusClient({}, fetchImpl as unknown as typeof fetch);
    expect(await client.getBlob('abc')).toEqual(body);
    expect(client.blobUrl('abc')).toBe(`${WALRUS_ENDPOINTS.testnet.aggregator}/v1/blobs/abc`);
  });

  it('uses a content-addressed fake client in tests', async () => {
    const fake = createFakeWalrusClient();
    const payload = new TextEncoder().encode('same-bytes');
    const first = await fake.putBlob(payload);
    const second = await fake.putBlob(payload);
    expect(first.blobId).toBe(second.blobId);
    expect(second.alreadyCertified).toBe(true);
    expect(await fake.getBlob(first.blobId)).toEqual(payload);
    await expect(fake.getBlob('missing')).rejects.toMatchObject({ status: 404 });
  });
});
