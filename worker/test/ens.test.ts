import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  encodeSuiCoinAddress,
  encodeEvmCoinAddress,
  encodeBtcCoinAddress,
  encodeSolCoinAddress,
  base58Encode,
  ENS_COIN_TYPE,
} from '../../src/shared/ens';
import {
  bytesToHex,
  concatBytes,
  encodeBytesArray,
  encodeDynamicBytes,
  encodeOffchainLookup,
  encodeResolveReturn,
  encodeReverseReturn,
  encodeUint256,
  hexToBytes,
  SELECTORS,
} from '../../src/shared/ens-abi';
import worker from '../src/index';
import {
  clearEnsMemoryCache,
  ENS_UNIVERSAL_RESOLVER,
  handleEnsResolve,
  handleEnsReverse,
  handleEnsTxParams,
  isSafeGatewayUrl,
  parseReverseAddress,
} from '../src/ens';

const SUI = '0x' + 'ab'.repeat(32);
const EVM = '0x' + '11'.repeat(20);
const BTC = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4';
const SOL = base58Encode(Uint8Array.from({ length: 32 }, (_, i) => i + 1));
const RESOLVER = '0x' + '44'.repeat(20);

afterEach(() => {
  clearEnsMemoryCache();
  vi.unstubAllGlobals();
});

describe('ENS gateway SSRF guard', () => {
  it('allows public HTTPS hostnames and rejects private or non-HTTPS targets', () => {
    expect(isSafeGatewayUrl('https://ccip.example.com/{sender}/{data}')).toBe(true);
    expect(isSafeGatewayUrl('http://ccip.example.com/path')).toBe(false);
    expect(isSafeGatewayUrl('https://127.0.0.1/path')).toBe(false);
    expect(isSafeGatewayUrl('https://10.0.0.8/path')).toBe(false);
    expect(isSafeGatewayUrl('https://169.254.169.254/latest/meta-data')).toBe(false);
    expect(isSafeGatewayUrl('https://localhost/path')).toBe(false);
    expect(isSafeGatewayUrl('https://ccip.example.com:8080/path')).toBe(false);
    expect(isSafeGatewayUrl('https://user:pass@ccip.example.com/path')).toBe(false);
  });
});

describe('ENS reverse address parsing', () => {
  it('uses coin type 60 for EVM, 784 for Sui, and 501 for Solana', () => {
    expect(parseReverseAddress(EVM).coinType).toBe(ENS_COIN_TYPE.eth);
    expect(parseReverseAddress(SUI).coinType).toBe(ENS_COIN_TYPE.sui);
    expect(parseReverseAddress(SOL).coinType).toBe(ENS_COIN_TYPE.sol);
    expect(parseReverseAddress(SOL, 501).reverseName.endsWith('.1f5.reverse')).toBe(true);
    expect(parseReverseAddress(SUI, 784).reverseName.endsWith('.310.reverse')).toBe(true);
    expect(() => parseReverseAddress('alice.eth')).toThrow(/EVM/);
  });
});

describe('Worker ENS resolve + CCIP-Read', () => {
  it('resolves ENSIP-9 coin records from a Universal Resolver eth_call', async () => {
    const payload = encodeResolveSuccess();
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (isRpc(url)) {
        const body = JSON.parse(String(init?.body)) as { method: string; params: Array<{ to: string; data: string }> };
        expect(body.method).toBe('eth_call');
        expect(body.params[0].to.toLowerCase()).toBe(ENS_UNIVERSAL_RESOLVER);
        expect(body.params[0].data.startsWith(SELECTORS.resolve)).toBe(true);
        return jsonRpc(payload);
      }
      throw new Error(`unexpected fetch ${url}`);
    }));

    const result = await handleEnsResolve('alice.eth');
    expect(result.ok).toBe(true);
    expect(result.name).toBe('alice.eth');
    expect(result.suiAddress).toBe(SUI);
    expect(result.evmAddress).toBe(EVM);
    expect(result.btcAddress).toBe(BTC);
    expect(result.solAddress).toBe(SOL);
    expect(result.avatar).toBe('https://example.com/alice.png');
    expect(result.coinTypes.sui).toBe(784);
  });

  it('follows a single OffchainLookup hop over a safe HTTPS gateway', async () => {
    const finalPayload = encodeResolveSuccess();
    const lookup = encodeOffchainLookup({
      sender: ENS_UNIVERSAL_RESOLVER,
      urls: ['x-batch-gateway:true', 'https://ccip.example.com/{sender}/{data}'],
      callData: hexToBytes('0xaaaa'),
      callbackFunction: SELECTORS.resolveCallback,
      extraData: hexToBytes('0xbbbb'),
    });
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (isRpc(url)) {
        const body = JSON.parse(String(init?.body)) as { params: Array<{ data: string }> };
        const data = body.params[0].data;
        if (data.startsWith(SELECTORS.resolve) && !data.startsWith(SELECTORS.resolveCallback)) {
          calls.push('lookup');
          return jsonRpcError(lookup);
        }
        expect(data.startsWith(SELECTORS.resolveCallback)).toBe(true);
        calls.push('callback');
        return jsonRpc(finalPayload);
      }
      expect(url.startsWith('https://ccip.example.com/')).toBe(true);
      expect(url.includes(ENS_UNIVERSAL_RESOLVER)).toBe(true);
      expect(url.includes('aaaa')).toBe(true);
      calls.push('gateway');
      return new Response(JSON.stringify({ data: '0xcccc' }), { status: 200 });
    }));

    const result = await handleEnsResolve('alice.eth');
    expect(result.suiAddress).toBe(SUI);
    expect(calls).toEqual(['lookup', 'gateway', 'callback']);
  });

  it('rejects an invalid name and serves routes over the Worker fetch handler', async () => {
    const invalid = await worker.fetch(new Request('https://sui-usdc-worker.test/api/ens/resolve?name=alice.sui'), {} as Env);
    expect(invalid.status).toBe(400);
    const invalidBody = await invalid.json() as { ok: boolean; error: string };
    expect(invalidBody.ok).toBe(false);

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (isRpc(String(input))) {
        const body = JSON.parse(String(init?.body)) as { params: Array<{ data: string }> };
        const data = body.params[0].data;
        if (data.startsWith(SELECTORS.reverse)) return jsonRpc(encodeReverseSuccess());
        if (data.startsWith(SELECTORS.resolve)) return jsonRpc(encodeResolveSuccess());
      }
      throw new Error(`unexpected fetch ${input}`);
    }));
    const reversed = await handleEnsReverse(EVM);
    expect(reversed).toMatchObject({ ok: true, address: EVM, name: 'alice.eth', coinType: 60, verified: true, source: 'ens' });
    expect(reversed.reverseName).toMatch(/\.addr\.reverse$/);

    const route = await worker.fetch(new Request('https://sui-usdc-worker.test/api/ens/reverse?address=' + EVM), {} as Env);
    expect(route.status).toBe(200);
    const body = await route.json() as { name: string };
    expect(body.name).toBe('alice.eth');
  });
});

describe('ENS tx-params', () => {
  it('returns nonce, fees, and an estimated gas limit for a resolver update', async () => {
    vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { method: string };
      if (body.method === 'eth_chainId') return jsonRpc('0x1');
      if (body.method === 'eth_getTransactionCount') return jsonRpc('0x4');
      if (body.method === 'eth_gasPrice') return jsonRpc('0x3b9aca00');
      if (body.method === 'eth_maxPriorityFeePerGas') return jsonRpc('0x5f5e100');
      if (body.method === 'eth_estimateGas') return jsonRpc('0x30d40');
      throw new Error(body.method);
    }));
    const params = await handleEnsTxParams({ from: EVM, to: RESOLVER, data: '0xac9650d8' });
    expect(params).toMatchObject({ ok: true, chainId: 1, nonce: 4 });
    expect(BigInt(params.gasLimit)).toBe(BigInt('0x30d40') + BigInt('0x30d40') / 5n);
    const route = await worker.fetch(new Request(
      `https://sui-usdc-worker.test/api/ens/tx-params?from=${EVM}&to=${RESOLVER}&data=0xac9650d8`,
    ), {} as Env);
    expect(route.status).toBe(200);
    const body = await route.json() as { nonce: number; chainId: number };
    expect(body.nonce).toBe(4);
    expect(body.chainId).toBe(1);
  });
});


describe('ENSIP-19 reverse forward-verification', () => {
  it('accepts a Sui 784 reverse record whose forward addr matches, and rejects a spoof', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!isRpc(String(input))) throw new Error(`unexpected fetch ${input}`);
      const body = JSON.parse(String(init?.body)) as { params: Array<{ data: string }> };
      const data = body.params[0].data;
      if (data.startsWith(SELECTORS.reverse)) return jsonRpc(encodeReverseSuccess());
      if (data.startsWith(SELECTORS.resolve)) return jsonRpc(encodeResolveSuccess());
      throw new Error(data.slice(0, 10));
    }));
    const ok = await handleEnsReverse(SUI, undefined, fetch, 784);
    expect(ok).toMatchObject({ ok: true, name: 'alice.eth', coinType: 784, verified: true, source: 'ens' });
    expect(ok.reverseName).toBe(SUI.slice(2) + '.310.reverse');
  });

  it('rejects a spoofed reverse whose forward coin address does not match', async () => {
    const spoof = encodeResolveSuccessAt({ evm: '0x' + '22'.repeat(20), sui: '0x' + 'ee'.repeat(32), sol: SOL });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!isRpc(String(input))) throw new Error(`unexpected fetch ${input}`);
      const body = JSON.parse(String(init?.body)) as { params: Array<{ data: string }> };
      const data = body.params[0].data;
      if (data.startsWith(SELECTORS.reverse)) return jsonRpc(encodeReverseSuccess());
      if (data.startsWith(SELECTORS.resolve)) return jsonRpc(spoof);
      throw new Error(data.slice(0, 10));
    }));
    await expect(handleEnsReverse(EVM)).rejects.toThrow(/forward-resolve/);
    await expect(handleEnsReverse(SUI, undefined, fetch, 784)).rejects.toThrow(/forward-resolve/);
  });

  it('reverse-resolves a Solana pubkey over the Worker route when the forward record matches', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!isRpc(String(input))) throw new Error(`unexpected fetch ${input}`);
      const body = JSON.parse(String(init?.body)) as { params: Array<{ data: string }> };
      const data = body.params[0].data;
      if (data.startsWith(SELECTORS.reverse)) return jsonRpc(encodeReverseSuccess());
      if (data.startsWith(SELECTORS.resolve)) return jsonRpc(encodeResolveSuccess());
      throw new Error(data.slice(0, 10));
    }));
    const route = await worker.fetch(new Request(
      `https://sui-usdc-worker.test/api/ens/reverse?address=${SOL}&coinType=501`,
    ), {} as Env);
    expect(route.status).toBe(200);
    const body = await route.json() as { name: string; coinType: number; verified: boolean; reverseName: string };
    expect(body.name).toBe('alice.eth');
    expect(body.coinType).toBe(501);
    expect(body.verified).toBe(true);
    expect(body.reverseName.endsWith('.1f5.reverse')).toBe(true);
  });
});

function isRpc(url: string): boolean {
  return url.includes('publicnode') || url.includes('drpc.org') || url.includes('1rpc.io') || url.includes('ethereum');
}

function jsonRpc(data: string): Response {
  return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: data }), { status: 200 });
}

function jsonRpcError(data: string): Response {
  return new Response(JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    error: { code: 3, message: 'execution reverted', data },
  }), { status: 200 });
}

function encodeBytesReturn(data: Uint8Array): Uint8Array {
  return concatBytes(encodeUint256(32), encodeDynamicBytes(data));
}

function encodeResolveSuccessAt(addrs: { evm?: string; sui?: string; sol?: string } = {}): string {
  const items = [
    encodeBytesReturn(encodeSuiCoinAddress(addrs.sui ?? SUI)),
    encodeBytesReturn(encodeEvmCoinAddress(addrs.evm ?? EVM)),
    encodeBytesReturn(encodeBtcCoinAddress(BTC)),
    encodeBytesReturn(encodeSolCoinAddress(addrs.sol ?? SOL)),
    encodeBytesReturn(new TextEncoder().encode('https://example.com/alice.png')),
    encodeBytesReturn(new TextEncoder().encode('Alice on Sui')),
    concatBytes(encodeUint256(BigInt(EVM))),
  ];
  return bytesToHex(encodeResolveReturn(encodeBytesArray(items), RESOLVER));
}

function encodeResolveSuccess(): string {
  return encodeResolveSuccessAt();
}

function encodeReverseSuccess(): string {
  return bytesToHex(encodeReverseReturn('alice.eth', RESOLVER, RESOLVER));
}
