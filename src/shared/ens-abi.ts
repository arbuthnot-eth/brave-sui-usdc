/**
 * Minimal ABI encode/decode for ENS Universal Resolver + ERC-3668.
 * No viem / ethers — keeps the MV3 and Worker bundles lean.
 */
export const SELECTORS = {
  resolve: '0x9061b923', // resolve(bytes,bytes)
  reverse: '0x5d78a217', // reverse(bytes,uint256)
  addr: '0x3b3b57de', // addr(bytes32)
  addrCoin: '0xf1cb7e06', // addr(bytes32,uint256)
  text: '0x59d1d43c', // text(bytes32,string)
  multicall: '0xac9650d8', // multicall(bytes[])
  offchainLookup: '0x556f1830',
  resolveCallback: '0xb4a85801',
  reverseCallback: '0x6dc4fb73',
} as const;

export function strip0x(hex: string): string {
  const v = hex.trim().toLowerCase();
  return v.startsWith('0x') ? v.slice(2) : v;
}

export function bytesToHex(bytes: Uint8Array): string {
  return '0x' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function hexToBytes(hex: string): Uint8Array {
  const raw = strip0x(hex);
  if (raw.length % 2 !== 0 || (raw.length > 0 && !/^[0-9a-f]*$/.test(raw))) {
    throw new Error('Invalid hex.');
  }
  const out = new Uint8Array(raw.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(raw.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export function padRight32(bytes: Uint8Array): Uint8Array {
  const padded = Math.ceil(bytes.length / 32) * 32;
  const out = new Uint8Array(padded || 32);
  out.set(bytes, 0);
  if (bytes.length === 0) return new Uint8Array(0);
  return out;
}

export function encodeUint256(value: bigint | number): Uint8Array {
  const v = BigInt(value);
  if (v < 0n) throw new Error('uint256 cannot be negative.');
  const hex = v.toString(16).padStart(64, '0');
  return hexToBytes(hex);
}

export function encodeAddress(address: string): Uint8Array {
  const raw = strip0x(address);
  if (raw.length !== 40 || !/^[0-9a-f]+$/.test(raw)) throw new Error('Expected a 20-byte EVM address.');
  return encodeUint256(BigInt('0x' + raw));
}

export function encodeBytes32(value: string | Uint8Array): Uint8Array {
  const bytes = typeof value === 'string' ? hexToBytes(value) : value;
  if (bytes.length !== 32) throw new Error('Expected 32 bytes.');
  return bytes;
}

export function encodeDynamicBytes(data: Uint8Array): Uint8Array {
  return concatBytes(encodeUint256(data.length), data.length === 0 ? new Uint8Array(0) : padRight32(data));
}

export function encodeString(value: string): Uint8Array {
  return encodeDynamicBytes(new TextEncoder().encode(value));
}

export function encodeBytesPairCall(selector: string, first: Uint8Array, second: Uint8Array): string {
  const a = encodeDynamicBytes(first);
  const b = encodeDynamicBytes(second);
  const head = concatBytes(encodeUint256(64), encodeUint256(64 + a.length));
  return bytesToHex(concatBytes(hexToBytes(selector), head, a, b));
}

export function encodeAddrCoinCall(node: string | Uint8Array, coinType: number): string {
  return bytesToHex(concatBytes(hexToBytes(SELECTORS.addrCoin), encodeBytes32(node), encodeUint256(coinType)));
}

export function encodeAddrCall(node: string | Uint8Array): string {
  return bytesToHex(concatBytes(hexToBytes(SELECTORS.addr), encodeBytes32(node)));
}

export function encodeTextCall(node: string | Uint8Array, key: string): string {
  const body = encodeString(key);
  return bytesToHex(concatBytes(hexToBytes(SELECTORS.text), encodeBytes32(node), encodeUint256(64), body));
}

export function encodeMulticall(calls: string[]): string {
  const items = calls.map((call) => encodeDynamicBytes(hexToBytes(call)));
  const headSize = 32 + calls.length * 32;
  const offsets: Uint8Array[] = [];
  let cursor = headSize;
  for (const item of items) {
    offsets.push(encodeUint256(cursor));
    cursor += item.length;
  }
  return bytesToHex(concatBytes(
    hexToBytes(SELECTORS.multicall),
    encodeUint256(32),
    encodeUint256(calls.length),
    ...offsets,
    ...items,
  ));
}

export function encodeResolveCall(dnsName: Uint8Array, data: Uint8Array): string {
  return encodeBytesPairCall(SELECTORS.resolve, dnsName, data);
}

export function encodeReverseCall(lookupAddress: Uint8Array, coinType: number): string {
  const body = encodeDynamicBytes(lookupAddress);
  return bytesToHex(concatBytes(hexToBytes(SELECTORS.reverse), encodeUint256(64), encodeUint256(coinType), body));
}

export function encodeCallbackCall(selector: string, response: Uint8Array, extraData: Uint8Array): string {
  return encodeBytesPairCall(selector, response, extraData);
}

export function readUint256(data: Uint8Array, offset: number): bigint {
  if (offset + 32 > data.length) throw new Error('ABI read out of range.');
  let value = 0n;
  for (let i = 0; i < 32; i++) value = (value << 8n) | BigInt(data[offset + i]);
  return value;
}

export function readAddress(data: Uint8Array, offset: number): string {
  const word = data.slice(offset, offset + 32);
  return bytesToHex(word.slice(12));
}

export function readBytes4(data: Uint8Array, offset: number): string {
  return bytesToHex(data.slice(offset, offset + 4));
}

export function readDynamicBytes(data: Uint8Array, offset: number): Uint8Array {
  const rel = Number(readUint256(data, offset));
  const start = rel;
  const length = Number(readUint256(data, start));
  if (!Number.isSafeInteger(length) || start + 32 + length > data.length) throw new Error('ABI bytes length out of range.');
  return data.slice(start + 32, start + 32 + length);
}

export function readString(data: Uint8Array, offset: number): string {
  return new TextDecoder().decode(readDynamicBytes(data, offset));
}

export function readBytesArray(data: Uint8Array, offset: number): Uint8Array[] {
  const rel = Number(readUint256(data, offset));
  const start = rel;
  const count = Number(readUint256(data, start));
  if (!Number.isSafeInteger(count) || count < 0 || count > 32) throw new Error('ABI array length out of range.');
  const out: Uint8Array[] = [];
  for (let i = 0; i < count; i++) {
    const itemOffset = start + 32 + i * 32;
    const itemRel = Number(readUint256(data, itemOffset));
    const itemStart = start + itemRel;
    const length = Number(readUint256(data, itemStart));
    if (!Number.isSafeInteger(length) || itemStart + 32 + length > data.length) throw new Error('ABI array item out of range.');
    out.push(data.slice(itemStart + 32, itemStart + 32 + length));
  }
  return out;
}

export function decodeResolveReturn(data: Uint8Array): { result: Uint8Array; resolver: string } {
  if (data.length < 64) throw new Error('resolve() returned no data.');
  const result = readDynamicBytes(data, 0);
  const resolver = readAddress(data, 32);
  return { result, resolver };
}

export function decodeReverseReturn(data: Uint8Array): { name: string; resolver: string; reverseResolver: string } {
  if (data.length < 96) throw new Error('reverse() returned no data.');
  return {
    name: readString(data, 0),
    resolver: readAddress(data, 32),
    reverseResolver: readAddress(data, 64),
  };
}

export interface OffchainLookup {
  sender: string;
  urls: string[];
  callData: Uint8Array;
  callbackFunction: string;
  extraData: Uint8Array;
}

export function isOffchainLookup(data: Uint8Array | string): boolean {
  const bytes = typeof data === 'string' ? hexToBytes(data) : data;
  return bytes.length >= 4 && bytesToHex(bytes.slice(0, 4)) === SELECTORS.offchainLookup;
}

export function decodeOffchainLookup(data: Uint8Array | string): OffchainLookup {
  const bytes = typeof data === 'string' ? hexToBytes(data) : data;
  if (!isOffchainLookup(bytes)) throw new Error('Not an OffchainLookup error.');
  const body = bytes.slice(4);
  const sender = readAddress(body, 0);
  const urlsRel = Number(readUint256(body, 32));
  const callData = readDynamicBytes(body, 64);
  const callbackFunction = readBytes4(body, 96);
  const extraData = readDynamicBytes(body, 128);
  const urlsStart = urlsRel;
  const urlCount = Number(readUint256(body, urlsStart));
  if (!Number.isSafeInteger(urlCount) || urlCount < 0 || urlCount > 16) throw new Error('OffchainLookup URL list is invalid.');
  const urls: string[] = [];
  for (let i = 0; i < urlCount; i++) {
    // Solidity ABI: string[] is `len` followed by a tuple of strings whose
    // head offsets are relative to the first word after `len`.
    const itemsBase = urlsStart + 32;
    const itemRel = Number(readUint256(body, itemsBase + i * 32));
    const itemStart = itemsBase + itemRel;
    if (!Number.isSafeInteger(itemStart) || itemStart + 32 > body.length) throw new Error('OffchainLookup URL offset is out of range.');
    const length = Number(readUint256(body, itemStart));
    if (!Number.isSafeInteger(length) || itemStart + 32 + length > body.length) throw new Error('OffchainLookup URL is truncated.');
    urls.push(new TextDecoder().decode(body.slice(itemStart + 32, itemStart + 32 + length)));
  }
  return { sender, urls, callData, callbackFunction, extraData };
}

export function extractRevertData(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const rec = error as Record<string, unknown>;
  const data = rec.data ?? rec.result;
  if (typeof data === 'string' && data.startsWith('0x')) return data;
  if (data && typeof data === 'object') {
    const inner = (data as Record<string, unknown>).data ?? (data as Record<string, unknown>).originalError;
    if (typeof inner === 'string' && inner.startsWith('0x')) return inner;
    if (inner && typeof inner === 'object' && typeof (inner as Record<string, unknown>).data === 'string') {
      return (inner as Record<string, unknown>).data as string;
    }
  }
  if (typeof rec.message === 'string') {
    const match = rec.message.match(/0x[0-9a-fA-F]{8,}/);
    if (match) return match[0];
  }
  return undefined;
}


export function encodeBytesArray(items: Uint8Array[]): Uint8Array {
  const encoded = items.map((item) => encodeDynamicBytes(item));
  const headSize = 32 + items.length * 32;
  const offsets: Uint8Array[] = [];
  let cursor = headSize;
  for (const item of encoded) {
    offsets.push(encodeUint256(cursor));
    cursor += item.length;
  }
  return concatBytes(encodeUint256(32), encodeUint256(items.length), ...offsets, ...encoded);
}

export function encodeResolveReturn(result: Uint8Array, resolver: string): Uint8Array {
  const body = encodeDynamicBytes(result);
  return concatBytes(encodeUint256(64), encodeAddress(resolver), body);
}

export function encodeReverseReturn(name: string, resolver: string, reverseResolver: string): Uint8Array {
  const body = encodeString(name);
  return concatBytes(encodeUint256(96), encodeAddress(resolver), encodeAddress(reverseResolver), body);
}

export function encodeOffchainLookup(lookup: OffchainLookup): string {
  const urls = lookup.urls.map((url) => encodeString(url));
  // Offsets are relative to the word after the array length (Solidity ABI).
  const urlsHead = lookup.urls.length * 32;
  const urlOffsets: Uint8Array[] = [];
  let urlCursor = urlsHead;
  for (const item of urls) {
    urlOffsets.push(encodeUint256(urlCursor));
    urlCursor += item.length;
  }
  const urlsEncoded = concatBytes(encodeUint256(lookup.urls.length), ...urlOffsets, ...urls);
  const callData = encodeDynamicBytes(lookup.callData);
  const extra = encodeDynamicBytes(lookup.extraData);
  const staticSize = 160;
  const urlsOffset = staticSize;
  const callOffset = urlsOffset + urlsEncoded.length;
  const extraOffset = callOffset + callData.length;
  const callbackWord = concatBytes(hexToBytes(lookup.callbackFunction), new Uint8Array(28));
  const body = concatBytes(
    encodeAddress(lookup.sender),
    encodeUint256(urlsOffset),
    encodeUint256(callOffset),
    callbackWord,
    encodeUint256(extraOffset),
    urlsEncoded,
    callData,
    extra,
  );
  return bytesToHex(concatBytes(hexToBytes(SELECTORS.offchainLookup), body));
}
