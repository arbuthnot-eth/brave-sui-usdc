import { describe, expect, it } from 'vitest';
import { keccak_256 } from '@noble/hashes/sha3.js';
import {
  base58Encode,
  buildEnsMultichainRecords,
  encodeBtcCoinAddress,
  encodeEvmCoinAddress,
  encodeSolCoinAddress,
  encodeSuiCoinAddress,
  namehash,
} from '../shared/ens';
import {
  assembleUnsignedEnsTx,
  buildEnsUpdateCalldata,
  eip1559UnsignedDigest,
  encodeSetAddr,
  encodeSetAddrForChain,
  ETH_MAINNET_CHAIN_ID,
  ikaEnsSignMessage,
  recordsToSync,
  rlpEncode,
  serializeEip1559Unsigned,
  SET_ADDR_SELECTOR,
  toEthSendTransaction,
  toHexQty,
} from '../shared/ens-update';
import { bytesToHex, encodeMulticall, hexToBytes, readDynamicBytes, readUint256, SELECTORS, strip0x } from '../shared/ens-abi';

const SUI = '0x' + 'ab'.repeat(32);
const EVM = '0x' + '11'.repeat(20);
const BTC = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4';
const SOL = base58Encode(Uint8Array.from({ length: 32 }, (_, i) => i + 1));
const NODE = namehash('alice.eth');
const RESOLVER = '0x' + '44'.repeat(20);

function decodeSetAddr(encoded: string): { selector: string; node: string; coinType: number; address: Uint8Array } {
  const data = hexToBytes(encoded);
  const selector = bytesToHex(data.slice(0, 4));
  const node = bytesToHex(data.slice(4, 36));
  const coinType = Number(readUint256(data.slice(4), 32));
  const args = data.slice(4);
  const address = readDynamicBytes(args, 64);
  return { selector, node, coinType, address };
}

describe('setAddr(bytes32,uint256,bytes) encoding', () => {
  it('uses selector 0x8b95dd71 and encodes all four ENSIP-9 coin types', () => {
    const cases: Array<{ chain: 'sui' | 'eth' | 'btc' | 'sol'; address: string; coinType: number; expected: Uint8Array }> = [
      { chain: 'sui', address: SUI, coinType: 784, expected: encodeSuiCoinAddress(SUI) },
      { chain: 'eth', address: EVM, coinType: 60, expected: encodeEvmCoinAddress(EVM) },
      { chain: 'btc', address: BTC, coinType: 0, expected: encodeBtcCoinAddress(BTC) },
      { chain: 'sol', address: SOL, coinType: 501, expected: encodeSolCoinAddress(SOL) },
    ];
    for (const item of cases) {
      const call = encodeSetAddrForChain(NODE, item.chain, item.address);
      expect(call.encoded.startsWith(SET_ADDR_SELECTOR)).toBe(true);
      expect(call.coinType).toBe(item.coinType);
      const decoded = decodeSetAddr(call.encoded);
      expect(decoded.selector).toBe('0x8b95dd71');
      expect(decoded.node).toBe(NODE);
      expect(decoded.coinType).toBe(item.coinType);
      expect(bytesToHex(decoded.address)).toBe(bytesToHex(item.expected));
    }
    expect(bytesToHex(encodeBtcCoinAddress(BTC))).toBe('0x0014751e76e8199196d454941c45d1b3a323f1433bd6');
    expect(encodeSuiCoinAddress(SUI)).toHaveLength(32);
    expect(encodeEvmCoinAddress(EVM)).toHaveLength(20);
    expect(encodeSolCoinAddress(SOL)).toHaveLength(32);
  });

  it('places the dynamic bytes offset at 0x60', () => {
    const encoded = encodeSetAddr(NODE, 784, encodeSuiCoinAddress(SUI));
    const args = hexToBytes(encoded).slice(4);
    expect(Number(readUint256(args, 64))).toBe(96);
  });
});

describe('ENS update multicall and diffing', () => {
  it('batches only missing or mismatched Ika records into one multicall', () => {
    const records = buildEnsMultichainRecords({
      suiAddress: SUI,
      alias: 'alice.eth',
      ika: { ethAddress: EVM, btcAddress: BTC, solAddress: SOL },
      ens: { name: 'alice.eth', evmAddress: EVM, resolver: RESOLVER },
    });
    expect(records.resolver).toBe(RESOLVER);
    expect(recordsToSync(records).map((r) => r.chain)).toEqual(['sui', 'btc', 'sol']);
    const built = buildEnsUpdateCalldata({ name: 'alice.eth', records });
    expect(built.single).toBe(false);
    expect(built.data.startsWith(SELECTORS.multicall)).toBe(true);
    expect(built.calls.map((c) => c.coinType)).toEqual([784, 0, 501]);
    const expected = encodeMulticall(built.calls.map((c) => c.encoded));
    expect(built.data).toBe(expected);
  });

  it('uses a lone setAddr when only one coin needs a sync', () => {
    const records = buildEnsMultichainRecords({
      suiAddress: SUI,
      alias: 'alice.eth',
      ika: { ethAddress: EVM },
      ens: { name: 'alice.eth', evmAddress: '0x' + '22'.repeat(20), suiAddress: SUI, resolver: RESOLVER },
    });
    const pending = recordsToSync(records);
    expect(pending).toHaveLength(1);
    expect(pending[0].chain).toBe('eth');
    expect(pending[0].status).toBe('mismatch');
    const built = buildEnsUpdateCalldata({ name: 'alice.eth', records });
    expect(built.single).toBe(true);
    expect(built.data.startsWith(SET_ADDR_SELECTOR)).toBe(true);
    expect(decodeSetAddr(built.data).coinType).toBe(60);
  });

  it('refuses to build a transaction when everything already matches', () => {
    const records = buildEnsMultichainRecords({
      suiAddress: SUI,
      alias: 'alice.eth',
      ika: { ethAddress: EVM, btcAddress: BTC, solAddress: SOL },
      ens: { suiAddress: SUI, evmAddress: EVM, btcAddress: BTC, solAddress: SOL, resolver: RESOLVER },
    });
    expect(recordsToSync(records)).toHaveLength(0);
    expect(() => buildEnsUpdateCalldata({ name: 'alice.eth', records })).toThrow(/already match/);
  });
});

describe('unsigned EIP-1559 payload', () => {
  it('serializes a type-2 transaction and exposes an eth_sendTransaction object', () => {
    const built = buildEnsUpdateCalldata({
      name: 'alice.eth',
      records: buildEnsMultichainRecords({
        suiAddress: SUI,
        ika: { ethAddress: EVM },
        ens: { evmAddress: '0x' + '22'.repeat(20), resolver: RESOLVER },
      }),
    });
    const tx = assembleUnsignedEnsTx({
      to: built.resolver,
      data: built.data,
      from: EVM,
      params: {
        chainId: ETH_MAINNET_CHAIN_ID,
        nonce: 7,
        gasLimit: '0x53020',
        maxFeePerGas: '0x3b9aca00',
        maxPriorityFeePerGas: '0x5f5e100',
      },
    });
    const raw = serializeEip1559Unsigned(tx);
    expect(raw[0]).toBe(0x02);
    expect(bytesToHex(eip1559UnsignedDigest(tx))).toBe(bytesToHex(keccak_256(raw)));
    expect(bytesToHex(ikaEnsSignMessage(tx))).toBe(bytesToHex(raw));
    const payload = toEthSendTransaction(tx);
    expect(payload).toMatchObject({
      from: EVM,
      to: RESOLVER,
      data: built.data,
      value: '0x0',
      chainId: '0x1',
      type: '0x2',
      nonce: '0x7',
    });
    expect(payload.gas).toBe(toHexQty(tx.gasLimit));
    // RLP of an empty list is 0xc0; payload should include the access list.
    expect(bytesToHex(rlpEncode([])).endsWith('c0')).toBe(true);
    expect(strip0x(bytesToHex(raw)).includes('c0')).toBe(true);
  });
});
