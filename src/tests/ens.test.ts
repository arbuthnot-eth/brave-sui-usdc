import { afterEach, describe, expect, it, vi } from 'vitest';
import { seedMessageBytes } from '../shared/ika-user-seed';
import {
  base58Encode,
  buildEnsMultichainRecords,
  decodeBtcCoinAddress,
  decodeEvmCoinAddress,
  decodeSolCoinAddress,
  decodeSuiCoinAddress,
  dnsEncodeHex,
  encodeBtcCoinAddress,
  encodeEvmCoinAddress,
  encodeSolCoinAddress,
  encodeSuiCoinAddress,
  ENS_COIN_TYPE,
  EnsResolutionError,
  isEnsName,
  isEthEnsName,
  namehash,
  noSuiRecordMessage,
  normalizeEnsName,
  resolveEnsSuiAddress,
  ZERO_NODE,
} from '../shared/ens';
import {
  bytesToHex,
  decodeOffchainLookup,
  decodeResolveReturn,
  encodeOffchainLookup,
  encodeResolveReturn,
  hexToBytes,
  SELECTORS,
} from '../shared/ens-abi';
import { resolveRecipient } from '../shared/suins';
import { UsdcValidationError } from '../shared/usdc';

const SUI = '0x' + 'ab'.repeat(32);
const EVM = '0x' + '11'.repeat(20);
const BTC = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4';
const SOL = base58Encode(Uint8Array.from({ length: 32 }, (_, i) => i + 1));

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('ENS namehash and DNS encoding', () => {
  it('matches EIP-137 namehash vectors', () => {
    expect(namehash('')).toBe(ZERO_NODE);
    expect(namehash('eth')).toBe('0x93cdeb708b7545dc668eb9280176169d1c33cfd8ed6f04690a0bcc88a93fc4ae');
    expect(namehash('foo.eth')).toBe('0xde9b09fd7c5f901e23a3f19fecc54828e9c848539801e86591bd9801b019f84f');
    expect(namehash('vitalik.eth')).toBe('0xee6c4522aab0003e8d14cd40a6af439055fd2577951148c14b6cea9a53475835');
    expect(namehash('Foo.ETH')).toBe(namehash('foo.eth'));
  });

  it('DNS-encodes RFC 1035 labels including the root', () => {
    expect(dnsEncodeHex('foo.eth')).toBe('0x03666f6f0365746800');
    expect(dnsEncodeHex('my.name.eth')).toBe('0x026d79046e616d650365746800');
  });

  it('accepts ENS names and rejects SuiNS or raw addresses', () => {
    expect(isEnsName('vitalik.eth')).toBe(true);
    expect(isEthEnsName('Alice.ETH')).toBe(true);
    expect(isEnsName('alice.sui')).toBe(false);
    expect(isEnsName('0x' + 'ab'.repeat(32))).toBe(false);
    expect(isEnsName('nope')).toBe(false);
    expect(normalizeEnsName('  Foo.ETH ')).toBe('foo.eth');
  });
});

describe('ENSIP-9 coin types', () => {
  it('encodes and decodes Sui coin type 784 as 32 raw bytes', () => {
    const encoded = encodeSuiCoinAddress('0x1');
    expect(encoded).toHaveLength(32);
    expect(bytesToHex(encoded).endsWith('01')).toBe(true);
    expect(decodeSuiCoinAddress(encoded)).toBe('0x' + '00'.repeat(31) + '01');
    expect(ENS_COIN_TYPE.sui).toBe(784);
  });

  it('encodes and decodes EVM coin type 60', () => {
    expect(decodeEvmCoinAddress(encodeEvmCoinAddress(EVM))).toBe(EVM);
    expect(ENS_COIN_TYPE.eth).toBe(60);
  });

  it('encodes and decodes Bitcoin coin type 0 as P2WPKH scriptPubKey', () => {
    const encoded = encodeBtcCoinAddress(BTC);
    expect(bytesToHex(encoded)).toBe('0x0014751e76e8199196d454941c45d1b3a323f1433bd6');
    expect(decodeBtcCoinAddress(encoded)).toBe(BTC);
    expect(ENS_COIN_TYPE.btc).toBe(0);
  });

  it('encodes and decodes Solana coin type 501 as 32-byte base58', () => {
    expect(decodeSolCoinAddress(encodeSolCoinAddress(SOL))).toBe(SOL);
    expect(ENS_COIN_TYPE.sol).toBe(501);
  });
});

describe('Sui alias → Ika dWallet → ENS record mapping', () => {
  it('builds the ENSIP-9 / SLIP-44 set and marks matches against live ENS', () => {
    const records = buildEnsMultichainRecords({
      suiAddress: SUI,
      alias: 'alice.eth',
      ika: { ethAddress: EVM, btcAddress: BTC, solAddress: SOL },
      ens: { name: 'alice.eth', suiAddress: SUI, evmAddress: EVM, btcAddress: BTC, solAddress: SOL },
    });
    expect(records.owner).toBe(SUI);
    expect(records.alias).toBe('alice.eth');
    expect(records.records.map((r) => r.coinType)).toEqual([784, 60, 0, 501]);
    expect(records.records.every((r) => r.status === 'match')).toBe(true);
    expect(records.allMatch).toBe(true);
    expect(records.readyToPublish).toBe(false);
  });

  it('marks missing live records as ready to publish and mismatches as such', () => {
    const ready = buildEnsMultichainRecords({
      suiAddress: SUI,
      alias: 'alice.eth',
      ika: { ethAddress: EVM, btcAddress: BTC, solAddress: SOL },
      ens: { name: 'alice.eth', evmAddress: EVM },
    });
    expect(ready.records.find((r) => r.chain === 'eth')?.status).toBe('match');
    expect(ready.records.find((r) => r.chain === 'sui')?.status).toBe('ready');
    expect(ready.records.find((r) => r.chain === 'btc')?.status).toBe('ready');
    expect(ready.readyToPublish).toBe(true);
    expect(ready.allMatch).toBe(false);

    const mismatch = buildEnsMultichainRecords({
      suiAddress: SUI,
      alias: 'alice.eth',
      ika: { ethAddress: EVM },
      ens: { evmAddress: '0x' + '22'.repeat(20), suiAddress: '0x' + 'cd'.repeat(32) },
    });
    expect(mismatch.records.find((r) => r.chain === 'eth')?.status).toBe('mismatch');
    expect(mismatch.records.find((r) => r.chain === 'sui')?.status).toBe('mismatch');
    expect(mismatch.readyToPublish).toBe(true);
  });

  it('keeps the Ika user-share seed scoped to the Sui alias owner address, not the ENS label', () => {
    const message = new TextDecoder().decode(seedMessageBytes(SUI));
    expect(message).toContain(SUI);
    expect(message).not.toContain('.eth');
    expect(message).not.toContain('.sui');
  });
});

describe('ENS ABI helpers', () => {
  it('round-trips OffchainLookup and resolve() return data', () => {
    const encoded = encodeOffchainLookup({
      sender: '0xeeeeeeee14d718c2b47d9923deab1335e144eeee',
      urls: ['https://ccip.example.com/{sender}/{data}', 'x-batch-gateway:true'],
      callData: hexToBytes('0x1234'),
      callbackFunction: SELECTORS.resolveCallback,
      extraData: hexToBytes('0xabcd'),
    });
    expect(encoded.startsWith(SELECTORS.offchainLookup)).toBe(true);
    const decoded = decodeOffchainLookup(encoded);
    expect(decoded.sender).toBe('0xeeeeeeee14d718c2b47d9923deab1335e144eeee');
    expect(decoded.urls).toEqual(['https://ccip.example.com/{sender}/{data}', 'x-batch-gateway:true']);
    expect(bytesToHex(decoded.callData)).toBe('0x1234');
    expect(decoded.callbackFunction).toBe(SELECTORS.resolveCallback);
    expect(bytesToHex(decoded.extraData)).toBe('0xabcd');

    const ret = encodeResolveReturn(hexToBytes('0x1122'), '0x' + '33'.repeat(20));
    const decodedRet = decodeResolveReturn(ret);
    expect(bytesToHex(decodedRet.result)).toBe('0x1122');
    expect(decodedRet.resolver).toBe('0x' + '33'.repeat(20));
  });
});

describe('OffchainLookup ABI golden vectors (viem encodeErrorResult)', () => {
  // Byte-for-byte output of viem `encodeErrorResult` for
  // OffchainLookup(0x1111…, urls, 0xaabb, 0xb4a85801, 0xcc). Shared with
  // native/ens_multichain_cpp/tests so TS and C++ agree with real gateways.
  const ONE_URL =
    '0x556f1830000000000000000000000000111111111111111111111111111111111111111100000000000000000000000000000000000000000000000000000000000000a00000000000000000000000000000000000000000000000000000000000000140b4a8580100000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000018000000000000000000000000000000000000000000000000000000000000000010000000000000000000000000000000000000000000000000000000000000020000000000000000000000000000000000000000000000000000000000000002868747470733a2f2f636369702e6578616d706c652e636f6d2f7b73656e6465727d2f7b646174617d0000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000002aabb0000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000001cc00000000000000000000000000000000000000000000000000000000000000';
  const TWO_URLS =
    '0x556f1830000000000000000000000000111111111111111111111111111111111111111100000000000000000000000000000000000000000000000000000000000000a00000000000000000000000000000000000000000000000000000000000000180b4a858010000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000001c0000000000000000000000000000000000000000000000000000000000000000200000000000000000000000000000000000000000000000000000000000000400000000000000000000000000000000000000000000000000000000000000080000000000000000000000000000000000000000000000000000000000000001e68747470733a2f2f612e6578616d706c652e636f6d2f7b73656e6465727d0000000000000000000000000000000000000000000000000000000000000000001a68747470733a2f2f622e6578616d706c652e636f6d2f706f73740000000000000000000000000000000000000000000000000000000000000000000000000002aabb0000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000001cc00000000000000000000000000000000000000000000000000000000000000';

  it('decodes a real single-URL revert (urls[0] offset 0x20)', () => {
    const decoded = decodeOffchainLookup(ONE_URL);
    expect(decoded.sender).toBe('0x' + '11'.repeat(20));
    expect(decoded.urls).toEqual(['https://ccip.example.com/{sender}/{data}']);
    expect(bytesToHex(decoded.callData)).toBe('0xaabb');
    expect(bytesToHex(decoded.extraData)).toBe('0xcc');
  });

  it('decodes a real two-URL revert (offsets 0x40, 0x80)', () => {
    expect(decodeOffchainLookup(TWO_URLS).urls).toEqual([
      'https://a.example.com/{sender}',
      'https://b.example.com/post',
    ]);
  });

  it('encodes byte-for-byte like viem', () => {
    expect(encodeOffchainLookup({
      sender: '0x' + '11'.repeat(20),
      urls: ['https://ccip.example.com/{sender}/{data}'],
      callData: hexToBytes('0xaabb'),
      callbackFunction: '0xb4a85801',
      extraData: hexToBytes('0xcc'),
    })).toBe(ONE_URL);
    expect(encodeOffchainLookup({
      sender: '0x' + '11'.repeat(20),
      urls: ['https://a.example.com/{sender}', 'https://b.example.com/post'],
      callData: hexToBytes('0xaabb'),
      callbackFunction: '0xb4a85801',
      extraData: hexToBytes('0xcc'),
    })).toBe(TWO_URLS);
  });

  it('rejects out-of-range URL offsets instead of reading garbage', () => {
    const corrupt = ONE_URL.slice(0, 2 + 8 + 64 * 6) + 'ff'.repeat(32) + ONE_URL.slice(2 + 8 + 64 * 7);
    expect(() => decodeOffchainLookup(corrupt)).toThrow();
  });
});

describe('Send recipient routing', () => {
  it('normalizes a raw Sui address without a network call', async () => {
    await expect(resolveRecipient('0x1', 'mainnet')).resolves.toBe('0x' + '00'.repeat(31) + '01');
  });

  it('resolves a .eth name through the Worker when coin type 784 is set', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      ok: true,
      name: 'alice.eth',
      suiAddress: SUI,
      evmAddress: EVM,
      coinTypes: ENS_COIN_TYPE,
    }), { status: 200 })));
    await expect(resolveRecipient('Alice.ETH', 'mainnet', { workerBaseUrl: 'https://worker.example' })).resolves.toBe(SUI);
    expect(fetch).toHaveBeenCalledWith('https://worker.example/api/ens/resolve?name=alice.eth');
  });

  it('explains when a .eth name has EVM records but no Sui 784 record', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      ok: true,
      name: 'vitalik.eth',
      evmAddress: EVM,
      coinTypes: ENS_COIN_TYPE,
    }), { status: 200 })));
    await expect(resolveEnsSuiAddress('vitalik.eth', 'https://worker.example')).rejects.toThrow(noSuiRecordMessage('vitalik.eth'));
    await expect(resolveRecipient('vitalik.eth', 'mainnet', { workerBaseUrl: 'https://worker.example' })).rejects.toBeInstanceOf(UsdcValidationError);
    await expect(resolveRecipient('vitalik.eth', 'mainnet', { workerBaseUrl: 'https://worker.example' })).rejects.toThrow(
      'vitalik.eth has no Sui (coin type 784) record set in ENS yet',
    );
  });

  it('rejects a missing ENS name with a resolution error', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      ok: false,
      error: 'No resolver found for missing.eth.',
    }), { status: 404 })));
    await expect(resolveEnsSuiAddress('missing.eth', 'https://worker.example')).rejects.toBeInstanceOf(EnsResolutionError);
  });
});
