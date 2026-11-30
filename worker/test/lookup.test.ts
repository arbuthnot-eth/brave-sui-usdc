import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  encodeSuiCoinAddress,
  encodeEvmCoinAddress,
  encodeBtcCoinAddress,
  encodeSolCoinAddress,
  base58Encode,
} from '../../src/shared/ens';
import {
  bytesToHex,
  concatBytes,
  encodeBytesArray,
  encodeDynamicBytes,
  encodeResolveReturn,
  encodeReverseReturn,
  encodeUint256,
  SELECTORS,
} from '../../src/shared/ens-abi';
import { generateNautilusKeypair, toHex, verifyNautilusEnvelope } from '../../src/shared/nautilus';
import worker from '../src/index';
import { clearEnsMemoryCache } from '../src/ens';

const EVM = '0xd8da6bf26964af9d7eed9e03e53415d37aa96045';
const SUI = '0x' + 'ab'.repeat(32);
const BTC = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4';
const SOL = base58Encode(Uint8Array.from({ length: 32 }, (_, i) => i + 1));
const RESOLVER = '0x' + '44'.repeat(20);
const { secretKey: enclaveSecret, publicKey: enclavePublic } = generateNautilusKeypair();

afterEach(() => {
  clearEnsMemoryCache();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('GET /api/ens/lookup', () => {
  it('auto-detects an EVM address and returns the verified ENS name plus primary Solana address', async () => {
    stubLookupFetch('blob-lookup-1');
    const res = await worker.fetch(new Request(`https://bridge.test/api/ens/lookup?address=${EVM}&walrus=true`), env());
    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(body.kind).toBe('evm');
    expect(body.coinType).toBe(60);
    expect(body.name).toBe('vitalik.eth');
    expect(body.verified).toBe(true);
    expect(body.primarySolanaAddress).toBe(SOL);
    expect(body.solAddress).toBe(SOL);
    expect(body.suiAddress).toBe(SUI);
    expect(body.evmAddress).toBe(EVM);
    expect(body.btcAddress).toBe(BTC);
    expect(body.avatar).toBe('https://example.com/alice.png');
    expect(body.description).toBe('Alice on Sui');
    expect(body.resolver).toBe(RESOLVER);
    expect(body.walrusBlobId).toBe('blob-lookup-1');
    expect(body.attested).toBe(true);
    expect(verifyNautilusEnvelope(body.attestation as never, {
      now: (body.attestation as { timestampMs: number }).timestampMs,
      expectedPublicKeyHex: toHex(enclavePublic),
    }).ok).toBe(true);
  });

  it('auto-detects a Solana pubkey (coin type 501) and a 64-hex Sui address (784)', async () => {
    stubLookupFetch();
    const solRes = await worker.fetch(new Request(`https://bridge.test/api/ens/lookup?address=${SOL}`), env());
    expect(solRes.status).toBe(200);
    const solBody = await solRes.json() as Record<string, unknown>;
    expect(solBody.kind).toBe('sol');
    expect(solBody.coinType).toBe(501);
    expect(solBody.primarySolanaAddress).toBe(SOL);

    const suiRes = await worker.fetch(new Request(`https://bridge.test/api/ens/lookup?address=${SUI}`), env());
    expect(suiRes.status).toBe(200);
    const suiBody = await suiRes.json() as Record<string, unknown>;
    expect(suiBody.kind).toBe('sui');
    expect(suiBody.coinType).toBe(784);
    expect(suiBody.suiAddress).toBe(SUI);
  });

  it('accepts an ENS name directly and still returns primarySolanaAddress', async () => {
    stubLookupFetch();
    const res = await worker.fetch(new Request('https://bridge.test/api/ens/lookup?address=vitalik.eth'), env());
    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>;
    expect(body.kind).toBe('ens');
    expect(body.name).toBe('vitalik.eth');
    expect(body.primarySolanaAddress).toBe(SOL);
    expect(body.verified).toBe(true);
  });
});

function env(): Env {
  const store = new Map<string, string>();
  return {
    AGENT_STORE: {
      get: async (k: string) => store.get(k) ?? null,
      put: async (k: string, v: string) => { store.set(k, v); },
    },
    NAUTILUS_ENCLAVE_SECRET_KEY: toHex(enclaveSecret),
  } as unknown as Env;
}

function stubLookupFetch(blobId = 'blob-lookup-1') {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(typeof input === 'string' || input instanceof URL ? input : input.url);
    const method = (init?.method ?? (typeof input === 'object' && 'method' in input ? input.method : 'GET') ?? 'GET').toUpperCase();
    if (url.includes('/v1/blobs') && method === 'PUT') {
      return new Response(JSON.stringify({ newlyCreated: { blobObject: { blobId } } }), { status: 200 });
    }
    if (isRpc(url)) {
      const raw = init?.body ? String(init.body) : '{}';
      const body = JSON.parse(raw || '{}') as { params?: Array<{ data?: string }> };
      const data = String(body.params?.[0]?.data ?? '');
      if (data.startsWith(SELECTORS.reverse)) return jsonRpc(encodeReverseSuccess());
      if (data.startsWith(SELECTORS.resolve)) return jsonRpc(encodeResolveSuccess());
      return jsonRpcError('0x');
    }
    return new Response('not found', { status: 404 });
  }));
}

function isRpc(url: string): boolean {
  return url.includes('publicnode') || url.includes('drpc.org') || url.includes('1rpc.io') || url.includes('ethereum');
}

function jsonRpc(data: string): Response {
  return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: data }), { status: 200 });
}

function jsonRpcError(data: string): Response {
  return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: 3, message: 'execution reverted', data } }), { status: 200 });
}

function encodeBytesReturn(data: Uint8Array): Uint8Array {
  return concatBytes(encodeUint256(32), encodeDynamicBytes(data));
}

function encodeResolveSuccess(): string {
  const items = [
    encodeBytesReturn(encodeSuiCoinAddress(SUI)),
    encodeBytesReturn(encodeEvmCoinAddress(EVM)),
    encodeBytesReturn(encodeBtcCoinAddress(BTC)),
    encodeBytesReturn(encodeSolCoinAddress(SOL)),
    encodeBytesReturn(new TextEncoder().encode('https://example.com/alice.png')),
    encodeBytesReturn(new TextEncoder().encode('Alice on Sui')),
    concatBytes(encodeUint256(BigInt(EVM))),
  ];
  return bytesToHex(encodeResolveReturn(encodeBytesArray(items), RESOLVER));
}

function encodeReverseSuccess(): string {
  return bytesToHex(encodeReverseReturn('vitalik.eth', RESOLVER, RESOLVER));
}
