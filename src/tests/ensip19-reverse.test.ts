import { describe, expect, it } from 'vitest';
import {
  addressAsHex,
  addressBytesForCoin,
  base58Encode,
  coinTypeAsHex,
  ENS_COIN_TYPE,
  ensip19ReverseName,
  ensip19ReverseNode,
  forwardAddressesMatch,
  inferCoinTypeFromAddress,
  namehash,
  parseCoinType,
  solanaPublicKeyBytes,
} from '../shared/ens';

const SUI = '0x' + 'ab'.repeat(32);
const EVM = '0x' + '11'.repeat(20);
const SOL_BYTES = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const SOL = base58Encode(SOL_BYTES);
const SOL_HEX = '0x' + addressAsHex(SOL_BYTES);

describe('ENSIP-19 reverse node derivation', () => {
  it('uses addr.reverse for ETH and coinTypeAsHex namespaces for Sui 784 and Solana 501', () => {
    expect(coinTypeAsHex(60)).toBe('3c');
    expect(coinTypeAsHex(784)).toBe('310');
    expect(coinTypeAsHex(501)).toBe('1f5');

    const evmBytes = addressBytesForCoin(EVM, 60);
    expect(ensip19ReverseName(evmBytes, 60)).toBe(`${addressAsHex(evmBytes)}.addr.reverse`);
    expect(ensip19ReverseNode(evmBytes, 60)).toBe(namehash(`${addressAsHex(evmBytes)}.addr.reverse`));

    const suiBytes = addressBytesForCoin(SUI, 784);
    expect(suiBytes.length).toBe(32);
    expect(ensip19ReverseName(suiBytes, 784)).toBe(`${'ab'.repeat(32)}.310.reverse`);
    expect(ensip19ReverseNode(suiBytes, 784)).toBe(namehash(`${'ab'.repeat(32)}.310.reverse`, { allowLongLabels: true }));

    expect(solanaPublicKeyBytes(SOL)).toEqual(SOL_BYTES);
    expect(solanaPublicKeyBytes(SOL_HEX)).toEqual(SOL_BYTES);
    expect(ensip19ReverseName(SOL_BYTES, 501)).toBe(`${addressAsHex(SOL_BYTES)}.1f5.reverse`);
    expect(inferCoinTypeFromAddress(SOL)).toBe(ENS_COIN_TYPE.sol);
    expect(parseCoinType('solana')).toBe(501);
    expect(parseCoinType('784')).toBe(784);
  });

  it('accepts a matching forward record and rejects a spoofed mismatch', () => {
    const suiBytes = addressBytesForCoin(SUI, 784);
    expect(forwardAddressesMatch(suiBytes, SUI, 784)).toBe(true);
    expect(forwardAddressesMatch(suiBytes, '0x' + 'cd'.repeat(32), 784)).toBe(false);
    expect(forwardAddressesMatch(SOL_BYTES, SOL, 501)).toBe(true);
    expect(forwardAddressesMatch(SOL_BYTES, base58Encode(Uint8Array.from({ length: 32 }, () => 9)), 501)).toBe(false);
    expect(forwardAddressesMatch(addressBytesForCoin(EVM, 60), EVM, 60)).toBe(true);
    expect(forwardAddressesMatch(addressBytesForCoin(EVM, 60), '0x' + '22'.repeat(20), 60)).toBe(false);
  });
});
