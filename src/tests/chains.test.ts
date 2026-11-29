import { describe, expect, it } from 'vitest';
import { compressedSecp256k1FromOutput, evmAddress } from '../shared/chains';

describe('Ika address derivation helpers', () => {
  it('extracts a compressed secp256k1 key from a public-output prefix', () => {
    const key = new Uint8Array(33);
    key[0] = 2;
    key[32] = 7;
    const prefixed = new Uint8Array([1, 33, ...key]);
    const extracted = compressedSecp256k1FromOutput(prefixed);
    expect(extracted).toEqual(key);
  });

  it('derives a checksummed Ethereum address from a valid compressed key', () => {
    // Generator point compressed (secp256k1 G).
    const hex = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';
    const key = new Uint8Array(hex.length / 2);
    for (let i = 0; i < key.length; i++) key[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    const addr = evmAddress(key);
    expect(addr.startsWith('0x')).toBe(true);
    expect(addr).toHaveLength(42);
  });
});
