import { afterEach, describe, expect, it, vi } from 'vitest';
import { evmChainIdToCoinType, coinTypeToEvmChainId, ENS_EVM_L2_COIN_TYPE } from '../../src/shared/ens';
import worker from '../src/index';
import { clearEnsMemoryCache } from '../src/ens';
import { handleMvrResolve, isMvrName, parseMvrNetwork } from '../src/mvr';

afterEach(() => {
  vi.unstubAllGlobals();
  clearEnsMemoryCache();
});

const PACKAGE = '0x' + 'ab'.repeat(32);

function mvrFetch(packageId = PACKAGE): typeof fetch {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('mainnet.mvr.mystenlabs.com/v1/resolution/bulk') && init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as { names: string[] };
      const name = body.names[0];
      return new Response(JSON.stringify({
        resolution: { [name]: { package_id: packageId } },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('unexpected ' + url, { status: 500 });
  }) as unknown as typeof fetch;
}

describe('MVR resolve', () => {
  it('classifies MVR names and networks', () => {
    expect(isMvrName('@deepbook/core')).toBe(true);
    expect(isMvrName('@suins/core/3')).toBe(true);
    expect(isMvrName('vitalik.eth')).toBe(false);
    expect(isMvrName('pkg.org.eth')).toBe(false);
    expect(parseMvrNetwork('testnet')).toBe('testnet');
    expect(parseMvrNetwork(null)).toBe('mainnet');
  });

  it('maps ENSIP-11 EVM L2 coin types', () => {
    expect(evmChainIdToCoinType(1)).toBe(60);
    expect(evmChainIdToCoinType(8453)).toBe(0x80002105);
    expect(evmChainIdToCoinType(42161)).toBe(0x8000a4b1);
    expect(evmChainIdToCoinType(10)).toBe(0x8000000a);
    expect(evmChainIdToCoinType(137)).toBe(0x80000089);
    expect(coinTypeToEvmChainId(60)).toBe(1);
    expect(coinTypeToEvmChainId(ENS_EVM_L2_COIN_TYPE.base)).toBe(8453);
    expect(coinTypeToEvmChainId(784)).toBeUndefined();
  });

  it('resolves @org/pkg against the Mysten MVR REST API', async () => {
    const result = await handleMvrResolve('@deepbook/core', 'mainnet', undefined, mvrFetch());
    expect(result.ok).toBe(true);
    expect(result.kind).toBe('mvr');
    expect(result.mvr?.packageId).toBe(PACKAGE);
    expect(result.mvr?.source).toBe('mystenlabs');
    expect(result.mvr?.endpoint).toBe('https://mainnet.mvr.mystenlabs.com');
    expect(result.ens).toBeNull();
  });

  it('rejects an empty or unknown query', async () => {
    await expect(handleMvrResolve('  ', 'mainnet', undefined, mvrFetch())).rejects.toMatchObject({ status: 400 });
    await expect(handleMvrResolve('not a name', 'mainnet', undefined, mvrFetch())).rejects.toMatchObject({ status: 400 });
  });

  it('returns 404 when the MVR registry has no package', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ resolution: {} }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })) as unknown as typeof fetch;
    await expect(handleMvrResolve('@missing/pkg', 'mainnet', undefined, fetchImpl)).rejects.toMatchObject({ status: 404 });
  });

  it('serves GET /api/mvr/resolve and requires q', async () => {
    vi.stubGlobal('fetch', mvrFetch());
    const missing = await worker.fetch(new Request('http://localhost:8787/api/mvr/resolve'));
    expect(missing.status).toBe(400);

    const ok = await worker.fetch(new Request('http://localhost:8787/api/mvr/resolve?q=@deepbook/core'));
    expect(ok.status).toBe(200);
    const body = await ok.json() as { ok: boolean; kind: string; mvr: { packageId: string } };
    expect(body.ok).toBe(true);
    expect(body.kind).toBe('mvr');
    expect(body.mvr.packageId).toBe(PACKAGE);
  });
});
