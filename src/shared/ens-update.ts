/**
 * One-click ENSIP-9 / SLIP-44 record updates for a Sui alias.
 *
 * Builds Public Resolver `setAddr(bytes32,uint256,bytes)` + `multicall(bytes[])`
 * calldata (zero viem) so a single Ethereum transaction can publish the
 * Sui-controlled Ika dWallet addresses (784 / 60 / 0 / 501).
 */
import { keccak_256 } from '@noble/hashes/sha3.js';
import { getConfiguredBridgeUrl, trimTrailingSlash } from './config';
import {
  encodeCoinAddress,
  ENS_COIN_TYPE,
  namehash,
  type EnsChain,
  type EnsMultichainRecord,
  type EnsMultichainRecords,
} from './ens';
import {
  bytesToHex,
  concatBytes,
  encodeBytes32,
  encodeDynamicBytes,
  encodeMulticall,
  encodeUint256,
  hexToBytes,
  SELECTORS,
  strip0x,
} from './ens-abi';

export const SET_ADDR_SELECTOR = '0x8b95dd71'; // setAddr(bytes32,uint256,bytes)
export const ETH_MAINNET_CHAIN_ID = 1;
export const DEFAULT_ENS_GAS_LIMIT = 350_000n;

const SYNCABLE: EnsRecordStatusReady[] = ['ready', 'mismatch'];
type EnsRecordStatusReady = 'ready' | 'mismatch';

export interface EnsSetAddrCall {
  chain: EnsChain;
  coinType: number;
  address: string;
  encoded: string;
  data: Uint8Array;
}

export interface EnsUpdateCalldata {
  node: string;
  name?: string;
  resolver: string;
  calls: EnsSetAddrCall[];
  data: string;
  single: boolean;
}

export interface EnsTxParams {
  chainId: number;
  nonce: number;
  gasLimit: string;
  maxFeePerGas: string;
  maxPriorityFeePerGas: string;
}

export interface EnsUnsignedTx {
  chainId: number;
  nonce: number;
  maxPriorityFeePerGas: bigint;
  maxFeePerGas: bigint;
  gasLimit: bigint;
  to: string;
  value: bigint;
  data: string;
  from?: string;
}

export interface EthSendTransactionPayload {
  from?: string;
  to: string;
  data: string;
  value: '0x0';
  chainId: string;
  nonce?: string;
  gas?: string;
  maxFeePerGas?: string;
  maxPriorityFeePerGas?: string;
  type?: '0x2';
}

export interface EnsSyncPayload {
  name?: string;
  resolver: string;
  calldata: string;
  calls: Array<{ chain: EnsChain; coinType: number; address: string; data: string }>;
  tx: EnsUnsignedTx;
  ethSendTransaction: EthSendTransactionPayload;
  copyText: string;
  unsignedSerialized: string;
  digest: string;
  ika: {
    hashScheme: 'KECCAK256';
    signatureAlgorithm: 'ECDSASecp256k1';
    message: string;
    note: string;
  };
}

/** ENS Public Resolver `setAddr(bytes32 node, uint256 coinType, bytes a)`. */
export function encodeSetAddr(node: string | Uint8Array, coinType: number, addressBytes: Uint8Array): string {
  const body = encodeDynamicBytes(addressBytes);
  return bytesToHex(concatBytes(
    hexToBytes(SET_ADDR_SELECTOR),
    encodeBytes32(node),
    encodeUint256(coinType),
    encodeUint256(96),
    body,
  ));
}

export function encodeSetAddrForChain(node: string | Uint8Array, chain: EnsChain, address: string): EnsSetAddrCall {
  const data = encodeCoinAddress(chain, address);
  const encoded = encodeSetAddr(node, ENS_COIN_TYPE[chain], data);
  return { chain, coinType: ENS_COIN_TYPE[chain], address, encoded, data };
}

export function recordsToSync(records: EnsMultichainRecords | EnsMultichainRecord[]): EnsMultichainRecord[] {
  const list = Array.isArray(records) ? records : records.records;
  return list.filter((record) => record.expected && SYNCABLE.includes(record.status as EnsRecordStatusReady));
}

/**
 * Build a single `multicall` (or a lone `setAddr` when only one coin changed)
 * that writes every missing or mismatched Sui-alias Ika address.
 */
export function buildEnsUpdateCalldata(input: {
  name?: string;
  node?: string;
  resolver?: string;
  records: EnsMultichainRecords | EnsMultichainRecord[];
}): EnsUpdateCalldata {
  const node = input.node ?? (input.name ? namehash(input.name) : undefined);
  if (!node) throw new Error('ENS name or namehash is required to sync records.');
  const resolver = (Array.isArray(input.records) ? undefined : input.records.resolver) ?? input.resolver;
  if (!resolver) throw new Error('The ENS resolver address is required to sync records.');
  const pending = recordsToSync(input.records);
  if (pending.length === 0) throw new Error('ENS records already match the Sui-controlled Ika dWallets.');
  const calls = pending.map((record) => encodeSetAddrForChain(node, record.chain, record.expected!));
  const data = calls.length === 1 ? calls[0].encoded : encodeMulticall(calls.map((call) => call.encoded));
  return { node, name: input.name, resolver, calls, data, single: calls.length === 1 };
}

export function ensTxParamsUrl(workerBaseUrl: string, query: { from?: string; to: string; data?: string }): string {
  const params = new URLSearchParams({ to: query.to });
  if (query.from) params.set('from', query.from);
  if (query.data) params.set('data', query.data);
  return `${trimTrailingSlash(workerBaseUrl)}/api/ens/tx-params?${params.toString()}`;
}

export async function fetchEnsTxParams(
  input: { from?: string; to: string; data?: string; workerBaseUrl?: string },
): Promise<EnsTxParams> {
  const base = input.workerBaseUrl ?? getConfiguredBridgeUrl();
  if (!base) throw new Error('Set the HTTPS Worker URL to fetch ENS transaction parameters.');
  const response = await fetch(ensTxParamsUrl(base, input));
  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok || body.ok === false) {
    throw new Error(typeof body.error === 'string' ? body.error : 'Could not fetch ENS transaction parameters.');
  }
  return body as unknown as EnsTxParams;
}

export function assembleUnsignedEnsTx(input: {
  to: string;
  data: string;
  from?: string;
  params?: Partial<EnsTxParams>;
}): EnsUnsignedTx {
  const chainId = input.params?.chainId ?? ETH_MAINNET_CHAIN_ID;
  const nonce = Number(input.params?.nonce ?? 0);
  const gasLimit = toBigInt(input.params?.gasLimit, DEFAULT_ENS_GAS_LIMIT);
  const maxFeePerGas = toBigInt(input.params?.maxFeePerGas, 1_000_000_000n);
  const maxPriorityFeePerGas = toBigInt(input.params?.maxPriorityFeePerGas, 100_000_000n);
  return {
    chainId,
    nonce,
    maxPriorityFeePerGas,
    maxFeePerGas,
    gasLimit,
    to: '0x' + strip0x(input.to),
    value: 0n,
    data: input.data,
    from: input.from ? '0x' + strip0x(input.from) : undefined,
  };
}

export function toEthSendTransaction(tx: EnsUnsignedTx): EthSendTransactionPayload {
  return {
    from: tx.from,
    to: tx.to,
    data: tx.data,
    value: '0x0',
    chainId: toHexQty(BigInt(tx.chainId)),
    nonce: toHexQty(BigInt(tx.nonce)),
    gas: toHexQty(tx.gasLimit),
    maxFeePerGas: toHexQty(tx.maxFeePerGas),
    maxPriorityFeePerGas: toHexQty(tx.maxPriorityFeePerGas),
    type: '0x2',
  };
}

/** EIP-2718 type-2 payload: `0x02 || rlp([chainId, nonce, priority, fee, gas, to, value, data, []])`. */
export function serializeEip1559Unsigned(tx: EnsUnsignedTx): Uint8Array {
  const payload = rlpEncode([
    rlpUint(BigInt(tx.chainId)),
    rlpUint(BigInt(tx.nonce)),
    rlpUint(tx.maxPriorityFeePerGas),
    rlpUint(tx.maxFeePerGas),
    rlpUint(tx.gasLimit),
    hexToBytes(tx.to),
    rlpUint(tx.value),
    tx.data && strip0x(tx.data) ? hexToBytes(tx.data) : new Uint8Array(),
    [],
  ]);
  return concatBytes(Uint8Array.of(0x02), payload);
}

export function eip1559UnsignedDigest(tx: EnsUnsignedTx): Uint8Array {
  return keccak_256(serializeEip1559Unsigned(tx));
}

/**
 * Message bytes Ika should sign with Hash.KECCAK256 + ECDSA secp256k1.
 * Ika hashes these bytes; pass the typed-tx preimage, not the digest.
 */
export function ikaEnsSignMessage(tx: EnsUnsignedTx): Uint8Array {
  return serializeEip1559Unsigned(tx);
}

export function formatEnsSyncCopyText(payload: {
  name?: string;
  resolver: string;
  calldata: string;
  tx?: EnsUnsignedTx;
  calls?: Array<{ chain: EnsChain; coinType: number; address: string }>;
}): string {
  const lines = [
    `ENS sync${payload.name ? ` for ${payload.name}` : ''}`,
    `to (Public Resolver): ${payload.resolver}`,
    `data: ${payload.calldata}`,
  ];
  if (payload.tx) {
    lines.push(`chainId: ${payload.tx.chainId}`, `value: 0`);
    if (payload.tx.from) lines.push(`from: ${payload.tx.from}`);
  }
  for (const call of payload.calls ?? []) {
    lines.push(`${call.chain} (${call.coinType}): ${call.address}`);
  }
  return lines.join('\n');
}

export async function prepareEnsSyncPayload(input: {
  records: EnsMultichainRecords;
  name?: string;
  resolver?: string;
  from?: string;
  workerBaseUrl?: string;
}): Promise<EnsSyncPayload> {
  const name = input.name ?? input.records.alias;
  const built = buildEnsUpdateCalldata({
    name,
    resolver: input.resolver ?? input.records.resolver,
    records: input.records,
  });
  let params: EnsTxParams | undefined;
  try {
    params = await fetchEnsTxParams({
      from: input.from,
      to: built.resolver,
      data: built.data,
      workerBaseUrl: input.workerBaseUrl,
    });
  } catch {
    /* Popup can still copy calldata / hand a typeless payload to Brave Wallet. */
  }
  const tx = assembleUnsignedEnsTx({ to: built.resolver, data: built.data, from: input.from, params });
  const unsigned = serializeEip1559Unsigned(tx);
  const digest = bytesToHex(eip1559UnsignedDigest(tx));
  const ethSendTransaction = toEthSendTransaction(tx);
  return {
    name,
    resolver: built.resolver,
    calldata: built.data,
    calls: built.calls.map(({ chain, coinType, address, encoded }) => ({ chain, coinType, address, data: encoded })),
    tx,
    ethSendTransaction,
    copyText: formatEnsSyncCopyText({ name, resolver: built.resolver, calldata: built.data, tx, calls: built.calls }),
    unsignedSerialized: bytesToHex(unsigned),
    digest,
    ika: {
      hashScheme: 'KECCAK256',
      signatureAlgorithm: 'ECDSASecp256k1',
      message: bytesToHex(ikaEnsSignMessage(tx)),
      note: 'Ika hashes this typed EIP-1559 preimage with KECCAK256. The Ika EVM dWallet must hold ETH for gas, or approve the same payload in Brave Wallet instead.',
    },
  };
}

export function toHexQty(value: bigint): string {
  if (value === 0n) return '0x0';
  return '0x' + value.toString(16);
}

function toBigInt(value: string | number | bigint | undefined, fallback: bigint): bigint {
  if (value === undefined || value === '') return fallback;
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') return BigInt(value);
  return BigInt(value);
}

function rlpUint(value: bigint): Uint8Array {
  if (value === 0n) return new Uint8Array();
  let hex = value.toString(16);
  if (hex.length % 2) hex = '0' + hex;
  return hexToBytes(hex);
}

type RlpItem = Uint8Array | RlpItem[];

export function rlpEncode(item: RlpItem): Uint8Array {
  if (item instanceof Uint8Array) {
    if (item.length === 1 && item[0] < 0x80) return item;
    return concatBytes(rlpLength(item.length, 0x80), item);
  }
  const body = concatBytes(...item.map((child) => rlpEncode(child)));
  return concatBytes(rlpLength(body.length, 0xc0), body);
}

function rlpLength(length: number, offset: number): Uint8Array {
  if (length < 56) return Uint8Array.of(offset + length);
  let hex = length.toString(16);
  if (hex.length % 2) hex = '0' + hex;
  const lenBytes = hexToBytes(hex);
  return concatBytes(Uint8Array.of(offset + 55 + lenBytes.length), lenBytes);
}

export { SELECTORS };
