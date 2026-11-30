/**
 * Multi-chain address derivation from an Ika dWallet public key.
 * Adapted from passki `src/client/chains.ts` (itself adapted from
 * inkwell-finance/ows-ika, MIT). A secp256k1 dWallet covers BTC + EVM;
 * an ed25519 dWallet covers Solana. These addresses are controlled by the
 * signed-in Sui alias: the Sui address that owns DWalletCap (and any
 * resolved .sui / .eth universal username for that address).
 */
import { sha256 } from '@noble/hashes/sha2.js';
import { ripemd160 } from '@noble/hashes/legacy.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { bech32, base58 } from '@scure/base';

export enum IkaCurve {
  SECP256K1 = 0,
  SECP256R1 = 1,
  ED25519 = 2,
}

export interface DerivedAddress {
  chain: string;
  name: string;
  address: string;
}

function btcP2wpkhAddress(pubkey: Uint8Array): string {
  const hash160 = ripemd160(sha256(pubkey));
  const words = bech32.toWords(hash160);
  words.unshift(0);
  return bech32.encode('bc', words);
}

function evmAddress(compressedPubkey: Uint8Array): string {
  const point = secp256k1.Point.fromBytes(compressedPubkey);
  const uncompressed = point.toBytes(false);
  const hash = keccak_256(uncompressed.slice(1));
  const addrBytes = hash.slice(12);
  const addrHex = Array.from(addrBytes, (b) => b.toString(16).padStart(2, '0')).join('');
  const checksumHash = Array.from(keccak_256(new TextEncoder().encode(addrHex)), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('');
  let checksummed = '';
  for (let i = 0; i < addrHex.length; i++) {
    checksummed += Number.parseInt(checksumHash[i], 16) >= 8 ? addrHex[i].toUpperCase() : addrHex[i];
  }
  return '0x' + checksummed;
}

function solanaAddress(pubkey: Uint8Array): string {
  if (pubkey.length !== 32) {
    throw new Error(`Expected 32-byte ed25519 pubkey, got ${pubkey.length}`);
  }
  return base58.encode(pubkey);
}

export function compressedSecp256k1FromOutput(publicOutput: Uint8Array): Uint8Array | null {
  if (publicOutput.length >= 35 && publicOutput[1] === 33 && (publicOutput[2] === 2 || publicOutput[2] === 3)) {
    return publicOutput.slice(2, 35);
  }
  if (publicOutput.length === 33 && (publicOutput[0] === 2 || publicOutput[0] === 3)) {
    return publicOutput;
  }
  if (publicOutput.length > 33) {
    const tail = publicOutput.slice(publicOutput.length - 33);
    if (tail[0] === 2 || tail[0] === 3) return tail;
  }
  return null;
}

export function deriveSecp256k1Addresses(publicOutput: Uint8Array): DerivedAddress[] {
  const key = compressedSecp256k1FromOutput(publicOutput);
  if (!key) throw new Error('Could not extract a secp256k1 public key.');
  return [
    { chain: 'bip122:000000000019d6689c085ae165831e93', name: 'Bitcoin', address: btcP2wpkhAddress(key) },
    { chain: 'eip155:1', name: 'Ethereum', address: evmAddress(key) },
  ];
}

export function deriveEd25519Addresses(publicKey: Uint8Array): DerivedAddress[] {
  return [
    {
      chain: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
      name: 'Solana',
      address: solanaAddress(publicKey),
    },
  ];
}

export { evmAddress, btcP2wpkhAddress, solanaAddress };
