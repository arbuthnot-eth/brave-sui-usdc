/**
 * ENS Universal Resolver + ERC-3668 CCIP-Read for the Worker.
 * Lightweight ABI only — no viem in this bundle.
 */
import {
  addressBytesForCoin,
  decodeBtcCoinAddress,
  decodeEvmCoinAddress,
  decodeSolCoinAddress,
  decodeSuiCoinAddress,
  displayAddressForCoin,
  dnsEncode,
  ENS_COIN_TYPE,
  ENS_EVM_L2_COIN_TYPE,
  MVR_ENS_TEXT_KEYS,
  ensip19ReverseName,
  forwardAddressesMatch,
  inferCoinTypeFromAddress,
  isEnsName,
  namehash,
  normalizeEnsName,
  parseCoinType,
  resolvedAddressForCoin,
  type EnsResolveResult,
  type EnsReverseResult,
} from '../../src/shared/ens';
import {
  bytesToHex,
  decodeOffchainLookup,
  decodeResolveReturn,
  decodeReverseReturn,
  encodeAddrCall,
  encodeAddrCoinCall,
  encodeCallbackCall,
  encodeMulticall,
  encodeResolveCall,
  encodeReverseCall,
  encodeTextCall,
  extractRevertData,
  hexToBytes,
  isOffchainLookup,
  readBytesArray,
  readDynamicBytes,
} from '../../src/shared/ens-abi';

/** Official ENS Universal Resolver proxy (docs + current mainnet). */
export const ENS_UNIVERSAL_RESOLVER = '0xeeeeeeee14d718c2b47d9923deab1335e144eeee';
export const ENS_CACHE_TTL_MS = 5 * 60 * 1000;
export const ENS_CCIP_MAX_HOPS = 4;
export const DEFAULT_ETH_RPCS = [
  'https://ethereum-rpc.publicnode.com',
  'https://eth.drpc.org',
  'https://1rpc.io/eth',
] as const;

const memoryCache = new Map<string, { expires: number; body: string }>();

export class EnsHttpError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'EnsHttpError';
    this.status = status;
  }
}

export function ensRpcUrls(env?: Env): string[] {
  const configured = env?.ETH_RPC_URL?.trim();
  const urls = configured ? [configured, ...DEFAULT_ETH_RPCS.filter((u) => u !== configured)] : [...DEFAULT_ETH_RPCS];
  return urls;
}

export function ensResolverAddress(env?: Env): string {
  return (env?.ENS_UNIVERSAL_RESOLVER?.trim() || ENS_UNIVERSAL_RESOLVER).toLowerCase();
}

export function isSafeGatewayUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:') return false;
  if (url.username || url.password) return false;
  if (url.port && url.port !== '443') return false;
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.lan')) {
    return false;
  }
  if (host === 'metadata.google.internal' || host.endsWith('.localdomain')) return false;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return false;
  if (host.includes(':')) return false;
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(host)) return false;
  return true;
}

export function expandGatewayUrl(template: string, sender: string, callData: Uint8Array): string {
  return template
    .replaceAll('{sender}', sender.toLowerCase())
    .replaceAll('{data}', bytesToHex(callData));
}

export async function handleEnsResolve(nameInput: string, env?: Env, fetchImpl: typeof fetch = fetch): Promise<EnsResolveResult> {
  let name: string;
  try {
    name = normalizeEnsName(nameInput);
  } catch (error) {
    throw new EnsHttpError(error instanceof Error ? error.message : 'Invalid ENS name.', 400);
  }
  if (!isEnsName(name)) throw new EnsHttpError('Enter a valid ENS name.', 400);

  const cached = await cacheGet(`resolve:${name}`, env);
  if (cached) return JSON.parse(cached) as EnsResolveResult;

  const node = namehash(name);
  const dnsName = dnsEncode(name);
  const resolver = ensResolverAddress(env);
  const calls = [
    encodeAddrCoinCall(node, ENS_COIN_TYPE.sui),
    encodeAddrCoinCall(node, ENS_COIN_TYPE.eth),
    encodeAddrCoinCall(node, ENS_COIN_TYPE.btc),
    encodeAddrCoinCall(node, ENS_COIN_TYPE.sol),
    encodeTextCall(node, 'avatar'),
    encodeTextCall(node, 'description'),
    encodeAddrCall(node),
  ];

  let resolvedResolver: string | undefined;
  let results: Uint8Array[] | undefined;
  try {
    const batch = await universalCall(resolver, encodeResolveCall(dnsName, hexToBytes(encodeMulticall(calls))), env, fetchImpl);
    resolvedResolver = batch.resolver;
    results = readBytesArray(batch.result, 0);
  } catch {
    results = [];
    for (const call of calls) {
      try {
        const single = await universalCall(resolver, encodeResolveCall(dnsName, hexToBytes(call)), env, fetchImpl);
        resolvedResolver = resolvedResolver ?? single.resolver;
        results.push(single.result);
      } catch {
        results.push(new Uint8Array());
      }
    }
  }

  const evmFromCoin = optionalDecode(() => decodeEvmCoinAddress(decodeInnerBytes(results[1] ?? new Uint8Array())));
  const evmLegacy = optionalDecode(() => decodeEvmCoinAddress(decodeInnerBytes(results[6] ?? new Uint8Array())));
  const payload: EnsResolveResult = {
    ok: true,
    name,
    suiAddress: optionalDecode(() => decodeSuiCoinAddress(decodeInnerBytes(results[0] ?? new Uint8Array()))),
    evmAddress: evmFromCoin ?? evmLegacy,
    btcAddress: optionalDecode(() => decodeBtcCoinAddress(decodeInnerBytes(results[2] ?? new Uint8Array()))),
    solAddress: optionalDecode(() => decodeSolCoinAddress(decodeInnerBytes(results[3] ?? new Uint8Array()))),
    avatar: optionalText(decodeInnerBytes(results[4] ?? new Uint8Array())),
    description: optionalText(decodeInnerBytes(results[5] ?? new Uint8Array())),
    resolver: resolvedResolver,
    coinTypes: ENS_COIN_TYPE,
  };
  if (!payload.suiAddress && !payload.evmAddress && !payload.btcAddress && !payload.solAddress && !payload.avatar && !resolvedResolver) {
    throw new EnsHttpError(`No resolver found for ${name}.`, 404);
  }
  await cacheSet(`resolve:${name}`, JSON.stringify(payload), env);
  return payload;
}


export const MVR_ENS_COIN_TYPES = {
  sui: ENS_COIN_TYPE.sui,
  eth: ENS_COIN_TYPE.eth,
  base: ENS_EVM_L2_COIN_TYPE.base,
  arbitrum: ENS_EVM_L2_COIN_TYPE.arbitrum,
  optimism: ENS_EVM_L2_COIN_TYPE.optimism,
  polygon: ENS_EVM_L2_COIN_TYPE.polygon,
  sol: ENS_COIN_TYPE.sol,
  btc: ENS_COIN_TYPE.btc,
} as const;

export interface EnsContractRegistry {
  name: string;
  resolver?: string;
  addresses: Record<string, string>;
  text: Record<string, string>;
  coinTypes: typeof MVR_ENS_COIN_TYPES;
}

/** Resolve coin types 784, 60, ENSIP-11 L2s, 501, 0, and `mvr.*` text records. */
export async function handleEnsContractRegistry(
  nameInput: string,
  env?: Env,
  fetchImpl: typeof fetch = fetch,
): Promise<EnsContractRegistry> {
  let name: string;
  try {
    name = normalizeEnsName(nameInput);
  } catch (error) {
    throw new EnsHttpError(error instanceof Error ? error.message : 'Invalid ENS name.', 400);
  }
  if (!isEnsName(name)) throw new EnsHttpError('Enter a valid ENS name.', 400);

  const cacheKey = `mvr-ens:${name}`;
  const cached = await cacheGet(cacheKey, env);
  if (cached) return JSON.parse(cached) as EnsContractRegistry;

  const node = namehash(name);
  const dnsName = dnsEncode(name);
  const resolver = ensResolverAddress(env);
  const coinEntries = Object.entries(MVR_ENS_COIN_TYPES) as Array<[string, number]>;
  const calls = [
    ...coinEntries.map(([, coinType]) => encodeAddrCoinCall(node, coinType)),
    ...MVR_ENS_TEXT_KEYS.map((key) => encodeTextCall(node, key)),
  ];

  let resolvedResolver: string | undefined;
  let results: Uint8Array[] = [];
  try {
    const batch = await universalCall(resolver, encodeResolveCall(dnsName, hexToBytes(encodeMulticall(calls))), env, fetchImpl);
    resolvedResolver = batch.resolver;
    results = readBytesArray(batch.result, 0);
  } catch {
    for (const call of calls) {
      try {
        const single = await universalCall(resolver, encodeResolveCall(dnsName, hexToBytes(call)), env, fetchImpl);
        resolvedResolver = resolvedResolver ?? single.resolver;
        results.push(single.result);
      } catch {
        results.push(new Uint8Array());
      }
    }
  }

  const addresses: Record<string, string> = {};
  for (let i = 0; i < coinEntries.length; i++) {
    const coinType = coinEntries[i][1];
    const raw = decodeInnerBytes(results[i] ?? new Uint8Array());
    const decoded = optionalDecode(() => {
      if (coinType === ENS_COIN_TYPE.sui) return decodeSuiCoinAddress(raw);
      if (coinType === ENS_COIN_TYPE.sol) return decodeSolCoinAddress(raw);
      if (coinType === ENS_COIN_TYPE.btc) return decodeBtcCoinAddress(raw);
      return decodeEvmCoinAddress(raw);
    });
    if (decoded) addresses[String(coinType)] = decoded;
  }

  const text: Record<string, string> = {};
  for (let i = 0; i < MVR_ENS_TEXT_KEYS.length; i++) {
    const value = optionalText(decodeInnerBytes(results[coinEntries.length + i] ?? new Uint8Array()));
    if (value) text[MVR_ENS_TEXT_KEYS[i]] = value;
  }

  if (!resolvedResolver && Object.keys(addresses).length === 0 && Object.keys(text).length === 0) {
    throw new EnsHttpError(`No resolver found for ${name}.`, 404);
  }

  const payload: EnsContractRegistry = {
    name,
    resolver: resolvedResolver,
    addresses,
    text,
    coinTypes: MVR_ENS_COIN_TYPES,
  };
  await cacheSet(cacheKey, JSON.stringify(payload), env);
  return payload;
}

export async function handleEnsReverse(
  addressInput: string,
  env?: Env,
  fetchImpl: typeof fetch = fetch,
  coinTypeInput?: string | number | null,
): Promise<EnsReverseResult> {
  const parsed = parseReverseAddress(addressInput, coinTypeInput);
  const reverseName = ensip19ReverseName(parsed.bytes, parsed.coinType);
  const cacheKey = `reverse:${parsed.coinType}:${parsed.address.toLowerCase()}`;
  const cached = await cacheGet(cacheKey, env);
  if (cached) return JSON.parse(cached) as EnsReverseResult;

  const resolver = ensResolverAddress(env);
  let ensName = '';
  try {
    const data = await ethCallWithCcip(resolver, encodeReverseCall(parsed.bytes, parsed.coinType), env, fetchImpl);
    ensName = decodeReverseReturn(data).name;
  } catch (error) {
    if (error instanceof EnsHttpError && error.status >= 500) throw error;
    ensName = '';
  }

  if (ensName) {
    let forward;
    try {
      forward = await handleEnsResolve(ensName, env, fetchImpl);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new EnsHttpError(
        `Reverse record ${ensName} failed forward verification: ${message}`,
        error instanceof EnsHttpError ? error.status : 404,
      );
    }
    const resolvedAddr = resolvedAddressForCoin(forward, parsed.coinType);
    if (!forwardAddressesMatch(parsed.bytes, resolvedAddr, parsed.coinType)) {
      throw new EnsHttpError(
        'Reverse record for this address did not forward-resolve to the same address.',
        404,
      );
    }
    const payload: EnsReverseResult = {
      ok: true,
      address: parsed.address,
      name: ensName,
      coinType: parsed.coinType,
      reverseName,
      verified: true,
      source: 'ens',
    };
    await cacheSet(cacheKey, JSON.stringify(payload), env);
    return payload;
  }

  if (parsed.coinType === ENS_COIN_TYPE.sui) {
    const suins = await reverseResolveSuins(parsed.address, env, fetchImpl);
    if (suins) {
      const payload: EnsReverseResult = {
        ok: true,
        address: parsed.address,
        name: suins,
        coinType: parsed.coinType,
        reverseName,
        verified: true,
        source: 'suins',
      };
      await cacheSet(cacheKey, JSON.stringify(payload), env);
      return payload;
    }
  }

  throw new EnsHttpError('No primary ENS name for that address.', 404);
}

export function parseReverseAddress(
  input: string,
  coinTypeInput?: string | number | null,
): { bytes: Uint8Array; coinType: number; address: string; reverseName: string } {
  const trimmed = input.trim();
  if (!trimmed) throw new EnsHttpError('Enter an address to reverse-resolve.', 400);
  if (trimmed.includes('.')) {
    throw new EnsHttpError('Reverse lookup expects an EVM, Sui, or Solana address, not a name.', 400);
  }
  let coinType: number;
  try {
    coinType = parseCoinType(coinTypeInput) ?? inferCoinTypeFromAddress(trimmed);
  } catch (error) {
    throw new EnsHttpError(error instanceof Error ? error.message : String(error), 400);
  }
  try {
    const bytes = addressBytesForCoin(trimmed, coinType);
    const address = displayAddressForCoin(bytes, coinType);
    return { bytes, coinType, address, reverseName: ensip19ReverseName(bytes, coinType) };
  } catch (error) {
    throw new EnsHttpError(
      error instanceof Error ? error.message : 'Enter an EVM (20-byte), Sui (32-byte), or Solana address to reverse-resolve.',
      400,
    );
  }
}

const SUI_GRAPHQL = {
  mainnet: 'https://graphql.mainnet.sui.io/graphql',
  testnet: 'https://graphql.testnet.sui.io/graphql',
} as const;

export async function reverseResolveSuins(
  address: string,
  _env?: Env,
  fetchImpl: typeof fetch = fetch,
): Promise<string | undefined> {
  const query = `query ($address: SuiAddress!) { address(address: $address) { defaultSuinsName } }`;
  for (const url of [SUI_GRAPHQL.mainnet, SUI_GRAPHQL.testnet]) {
    try {
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ query, variables: { address } }),
        signal: AbortSignal.timeout(8_000),
      });
      if (!response.ok) continue;
      const body = (await response.json()) as { data?: { address?: { defaultSuinsName?: string | null } } };
      const name = body.data?.address?.defaultSuinsName?.trim();
      if (name) return name;
    } catch {
      /* optional SuiNS fallback */
    }
  }
  return undefined;
}

async function universalCall(
  resolver: string,
  data: string,
  env: Env | undefined,
  fetchImpl: typeof fetch,
): Promise<{ result: Uint8Array; resolver: string }> {
  const raw = await ethCallWithCcip(resolver, data, env, fetchImpl);
  return decodeResolveReturn(raw);
}

async function ethCallWithCcip(
  to: string,
  data: string,
  env: Env | undefined,
  fetchImpl: typeof fetch,
  hops = 0,
): Promise<Uint8Array> {
  const result = await ethCall(to, data, env, fetchImpl);
  if (result.ok) {
    if (!result.data || result.data === '0x') throw new EnsHttpError('ENS call returned empty data.', 404);
    return hexToBytes(result.data);
  }
  const revert = result.revert;
  if (!revert || !isOffchainLookup(revert)) {
    throw new EnsHttpError(result.error ?? 'ENS call reverted.', 404);
  }
  if (hops >= ENS_CCIP_MAX_HOPS) throw new EnsHttpError('ENS CCIP-Read exceeded the hop limit.', 502);
  const lookup = decodeOffchainLookup(revert);
  const response = await fetchOffchain(lookup, fetchImpl);
  const callback = encodeCallbackCall(lookup.callbackFunction, response, lookup.extraData);
  return ethCallWithCcip(lookup.sender, callback, env, fetchImpl, hops + 1);
}

async function fetchOffchain(lookup: ReturnType<typeof decodeOffchainLookup>, fetchImpl: typeof fetch): Promise<Uint8Array> {
  const errors: string[] = [];
  for (const template of lookup.urls) {
    if (template === 'x-batch-gateway:true' || template.startsWith('x-batch-gateway:')) continue;
    const expanded = expandGatewayUrl(template, lookup.sender, lookup.callData);
    if (!isSafeGatewayUrl(expanded)) {
      errors.push(`skipped unsafe gateway ${template}`);
      continue;
    }
    try {
      const useGet = template.includes('{data}');
      const response = await fetchImpl(expanded, {
        method: useGet ? 'GET' : 'POST',
        headers: useGet ? { accept: 'application/json' } : { accept: 'application/json', 'content-type': 'application/json' },
        body: useGet ? undefined : JSON.stringify({ data: bytesToHex(lookup.callData), sender: lookup.sender }),
        redirect: 'error',
        signal: AbortSignal.timeout(12_000),
      });
      if (!response.ok) {
        errors.push(`${expanded} HTTP ${response.status}`);
        continue;
      }
      const length = Number(response.headers.get('content-length') ?? 0);
      if (length > 1_000_000) throw new Error('CCIP-Read response too large.');
      const body = (await response.json()) as { data?: string };
      if (typeof body.data !== 'string' || !body.data.startsWith('0x')) {
        errors.push(`${expanded} returned no data`);
        continue;
      }
      const bytes = hexToBytes(body.data);
      if (bytes.byteLength > 1_000_000) throw new Error('CCIP-Read response too large.');
      return bytes;
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }
  throw new EnsHttpError(`ENS CCIP-Read gateway failed: ${errors.join('; ') || 'no usable URLs'}.`, 502);
}

async function ethCall(
  to: string,
  data: string,
  env: Env | undefined,
  fetchImpl: typeof fetch,
): Promise<{ ok: true; data: string } | { ok: false; revert?: string; error?: string }> {
  let lastError = 'No Ethereum RPC responded.';
  for (const rpc of ensRpcUrls(env)) {
    try {
      const response = await fetchImpl(rpc, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'eth_call',
          params: [{ to, data }, 'latest'],
        }),
        signal: AbortSignal.timeout(12_000),
      });
      if (!response.ok) {
        lastError = `${rpc} HTTP ${response.status}`;
        continue;
      }
      const body = (await response.json()) as {
        result?: string;
        error?: { message?: string; data?: unknown };
      };
      if (typeof body.result === 'string') return { ok: true, data: body.result };
      const revert = extractRevertData(body.error);
      if (revert && isOffchainLookup(revert)) return { ok: false, revert };
      if (revert) return { ok: false, revert, error: body.error?.message };
      lastError = body.error?.message ?? 'eth_call failed.';
      if (body.error) return { ok: false, error: lastError };
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
  }
  return { ok: false, error: lastError };
}

function decodeInnerBytes(encoded: Uint8Array): Uint8Array {
  if (encoded.length === 0) return encoded;
  try {
    if (encoded.length >= 64) {
      const maybe = readDynamicBytes(encoded, 0);
      return maybe;
    }
  } catch {
    /* raw payload */
  }
  return encoded;
}

function optionalDecode<T>(fn: () => T | undefined): T | undefined {
  try {
    return fn();
  } catch {
    return undefined;
  }
}

function optionalText(encoded: Uint8Array): string | undefined {
  if (encoded.length === 0) return undefined;
  try {
    const raw = encoded.length >= 64 ? readDynamicBytes(encoded, 0) : encoded;
    const text = new TextDecoder().decode(raw).replace(/\0/g, '').trim();
    return text || undefined;
  } catch {
    return undefined;
  }
}

async function cacheGet(key: string, env?: Env): Promise<string | undefined> {
  const memory = memoryCache.get(key);
  if (memory && memory.expires > Date.now()) return memory.body;
  if (memory) memoryCache.delete(key);
  try {
    const cached = await env?.AGENT_STORE?.get(`ens:${key}`);
    if (cached) {
      memoryCache.set(key, { expires: Date.now() + ENS_CACHE_TTL_MS, body: cached });
      return cached;
    }
  } catch {
    /* tests or missing binding */
  }
  try {
    if (typeof caches !== 'undefined') {
      const match = await caches.default.match(new Request(`https://ens.cache/${key}`));
      if (match?.ok) return await match.text();
    }
  } catch {
    /* Cache API optional */
  }
  return undefined;
}

async function cacheSet(key: string, body: string, env?: Env): Promise<void> {
  memoryCache.set(key, { expires: Date.now() + ENS_CACHE_TTL_MS, body });
  try {
    await env?.AGENT_STORE?.put(`ens:${key}`, body, { expirationTtl: Math.floor(ENS_CACHE_TTL_MS / 1000) });
  } catch {
    /* optional */
  }
  try {
    if (typeof caches !== 'undefined') {
      await caches.default.put(
        new Request(`https://ens.cache/${key}`),
        new Response(body, { headers: { 'cache-control': `public, max-age=${Math.floor(ENS_CACHE_TTL_MS / 1000)}` } }),
      );
    }
  } catch {
    /* optional */
  }
}

export function clearEnsMemoryCache(): void {
  memoryCache.clear();
}


export interface EnsTxParamsResponse {
  ok: true;
  chainId: number;
  nonce: number;
  gasLimit: string;
  maxFeePerGas: string;
  maxPriorityFeePerGas: string;
}

export async function handleEnsTxParams(
  query: { from?: string; to?: string; data?: string },
  env?: Env,
  fetchImpl: typeof fetch = fetch,
): Promise<EnsTxParamsResponse> {
  const to = query.to?.trim();
  if (to && !/^0x[0-9a-fA-F]{40}$/.test(to)) throw new EnsHttpError('Enter a valid resolver address.', 400);
  const from = query.from?.trim();
  if (from && !/^0x[0-9a-fA-F]{40}$/.test(from)) throw new EnsHttpError('Enter a valid sender address.', 400);

  const chainHex = await ethRpcString('eth_chainId', [], env, fetchImpl) ?? '0x1';
  const chainId = Number.parseInt(chainHex, 16) || 1;
  let nonce = 0;
  if (from) {
    const count = await ethRpcString('eth_getTransactionCount', [from, 'pending'], env, fetchImpl);
    if (count) nonce = Number.parseInt(count, 16) || 0;
  }
  const gasPrice = await ethRpcString('eth_gasPrice', [], env, fetchImpl) ?? '0x3b9aca00';
  const priority = (await ethRpcString('eth_maxPriorityFeePerGas', [], env, fetchImpl)) ?? '0x5f5e100';
  const gasPriceWei = BigInt(gasPrice);
  const priorityWei = BigInt(priority);
  const maxFee = gasPriceWei > priorityWei ? gasPriceWei * 2n : priorityWei + gasPriceWei;

  let gasLimit = 350000n;
  if (to && query.data) {
    const estimate = await ethRpcString('eth_estimateGas', [{
      from: from ?? undefined,
      to,
      data: query.data,
      value: '0x0',
    }], env, fetchImpl);
    if (estimate) {
      const estimated = BigInt(estimate);
      gasLimit = estimated + estimated / 5n;
      if (gasLimit < 100000n) gasLimit = 100000n;
    }
  }

  return {
    ok: true,
    chainId,
    nonce,
    gasLimit: '0x' + gasLimit.toString(16),
    maxFeePerGas: '0x' + maxFee.toString(16),
    maxPriorityFeePerGas: '0x' + priorityWei.toString(16),
  };
}

async function ethRpcString(
  method: string,
  params: unknown[],
  env: Env | undefined,
  fetchImpl: typeof fetch,
): Promise<string | undefined> {
  let lastError = 'No Ethereum RPC responded.';
  for (const rpc of ensRpcUrls(env)) {
    try {
      const response = await fetchImpl(rpc, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        signal: AbortSignal.timeout(12_000),
      });
      if (!response.ok) {
        lastError = `${rpc} HTTP ${response.status}`;
        continue;
      }
      const body = (await response.json()) as { result?: string; error?: { message?: string } };
      if (typeof body.result === 'string') return body.result;
      lastError = body.error?.message ?? `${method} failed.`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
  }
  if (method === 'eth_chainId' || method === 'eth_gasPrice') {
    throw new EnsHttpError(lastError, 502);
  }
  return undefined;
}
