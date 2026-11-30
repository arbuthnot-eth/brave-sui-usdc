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
import { generateStrawmanKeypair, READ_MEMORY, SPEND_USDC, WRITE_STORAGE } from '../../src/shared/strawman';
import worker from '../src/index';
import { createMemoryKv, registerAgent, resetAgentStore } from '../src/agent';
import { resetMemoryTanks } from '../src/gas-tank';
import { clearEnsMemoryCache } from '../src/ens';

const OWNER = '0x' + 'aa'.repeat(32);
const EVM = '0xd8da6bf26964af9d7eed9e03e53415d37aa96045';
const SUI = '0x' + 'ab'.repeat(32);
const BTC = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4';
const SOL = base58Encode(Uint8Array.from({ length: 32 }, (_, i) => i + 1));
const RESOLVER = '0x' + '44'.repeat(20);
const { secretKey: enclaveSecret, publicKey: enclavePublic } = generateNautilusKeypair();

afterEach(() => {
  clearEnsMemoryCache();
  resetAgentStore();
  resetMemoryTanks();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('POST /api/swarm/fanout', () => {
  it('fans out address_lookup + tank_quote, verifies Nautilus, and pins a Walrus snapshot', async () => {
    stubFanoutFetch('blob-swarm-1');
    const env = testEnv();
    const key = generateStrawmanKeypair();
    const agentCapId = '0xswarmcap1';
    await registerAgent({
      secretKey: key.secretKey,
      agentCapId,
      vaultId: '0xvault',
      agentAddress: key.address,
      scopes: READ_MEMORY | WRITE_STORAGE,
      expiresMs: Date.now() + 86_400_000,
      label: 'swarm-reader',
      owner: OWNER,
    }, env);

    await post('/api/tank/configure', {
      ownerSuiAddress: OWNER,
      monthlyBudgetUsdcUnits: '50000000',
      suiBps: 3000,
      ikaBps: 7000,
    }, env);
    await post('/api/tank/apply-topup', { ownerSuiAddress: OWNER, usdcUnits: '10000000' }, env);
    await post('/api/tank/link-alias', {
      ownerSuiAddress: OWNER,
      kind: 'agent',
      id: agentCapId,
      spendCapUsdcUnits: '5000000',
    }, env);

    const res = await worker.fetch(new Request('https://bridge.test/api/swarm/fanout', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        owner: OWNER,
        agentCapIds: [agentCapId],
        pinWalrus: true,
        network: 'testnet',
        tasks: [
          { type: 'address_lookup', address: EVM },
          { type: 'tank_quote', usdcUnits: '1000000' },
          { type: 'walrus_snapshot_verify', walrusBlobId: 'blob-lookup-1' },
        ],
      }),
    }), env);
    expect(res.status).toBe(200);
    const body = await res.json() as {
      ok: boolean;
      succeeded: number;
      failed: number;
      attested: boolean;
      walrusBlobId?: string;
      results: Array<{
        ok: boolean;
        type: string;
        lookup?: { primarySolanaAddress?: string };
        quote?: { suiOutMist?: string };
      }>;
      attestation?: { timestampMs: number };
    };
    expect(body.ok).toBe(true);
    expect(body.succeeded).toBe(3);
    expect(body.failed).toBe(0);
    expect(body.walrusBlobId).toBe('blob-swarm-1');
    expect(body.attested).toBe(true);
    const lookup = body.results.find((row) => row.type === 'address_lookup');
    expect(lookup?.ok).toBe(true);
    expect(lookup?.lookup?.primarySolanaAddress).toBe(SOL);
    const quote = body.results.find((row) => row.type === 'tank_quote');
    expect(quote?.ok).toBe(true);
    expect(quote?.quote?.suiOutMist).toBeTruthy();
    expect(verifyNautilusEnvelope(body.attestation as never, {
      now: body.attestation!.timestampMs,
      expectedPublicKeyHex: toHex(enclavePublic),
    }).ok).toBe(true);
  });

  it('rejects a spend-only agent from running an address lookup', async () => {
    stubFanoutFetch();
    const env = testEnv();
    const key = generateStrawmanKeypair();
    const agentCapId = '0xspendcap1';
    await registerAgent({
      secretKey: key.secretKey,
      agentCapId,
      vaultId: '0xvault',
      agentAddress: key.address,
      scopes: SPEND_USDC,
      expiresMs: Date.now() + 86_400_000,
      label: 'spender',
      owner: OWNER,
    }, env);
    const res = await worker.fetch(new Request('https://bridge.test/api/swarm/fanout', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        owner: OWNER,
        agentCapIds: [agentCapId],
        tasks: [{ type: 'address_lookup', address: EVM }],
      }),
    }), env);
    const body = await res.json() as { ok: boolean; failed: number; results: Array<{ ok: boolean; error?: string }> };
    expect(body.ok).toBe(false);
    expect(body.failed).toBe(1);
    expect(body.results[0]?.error).toMatch(/allowed to run this task/);
  });
});

function testEnv(): Env {
  return {
    AGENT_STORE: createMemoryKv(),
    NAUTILUS_ENCLAVE_SECRET_KEY: toHex(enclaveSecret),
  } as unknown as Env;
}

async function post(path: string, body: unknown, env: Env): Promise<Response> {
  return worker.fetch(new Request(`https://bridge.test${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }), env);
}

function stubFanoutFetch(blobId = 'blob-swarm-1') {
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
