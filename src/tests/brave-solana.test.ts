import { describe, expect, it } from 'vitest';
import { domainSeparatedSeed } from '../shared/ika-user-seed';
import { isAuthMethod, normalizeAuthMethod, publicAuthRecord } from '../shared/auth';
import {
  BRAVE_SOLANA_SEED_PREFIX,
  connectBraveSolana,
  deriveIkaSolanaUserShareSeed,
  detectBraveSolana,
  pairBraveSolanaWithIkaDwallet,
  solanaSeedMessage,
} from '../shared/brave-solana';
import { base58Encode } from '../shared/ens';

const pubkey = Uint8Array.from({ length: 32 }, (_, i) => i + 3);
const address = base58Encode(pubkey);
const signature = Uint8Array.from({ length: 64 }, (_, i) => (i * 3) & 0xff);

describe('Brave Wallet Solana + Ika seed derivation', () => {
  it('detects window.braveSolana and Wallet Standard Solana providers', () => {
    const none = detectBraveSolana({});
    expect(none.available).toBe(false);
    const detected = detectBraveSolana({
      braveSolana: { isBraveWallet: true, connect: async () => ({ publicKey: address }), signMessage: async () => signature },
    });
    expect(detected.available).toBe(true);
    expect(detected.isBraveWallet).toBe(true);
  });

  it('connects and derives a memory-only Ika user-share seed from the domain-separated message', async () => {
    const provider = {
      isBraveWallet: true,
      connect: async () => ({ publicKey: address }),
      signMessage: async (message: Uint8Array) => {
        expect(new TextDecoder().decode(message)).toBe(`${BRAVE_SOLANA_SEED_PREFIX}:${address}`);
        return { signature };
      },
    };
    const connected = await connectBraveSolana(provider);
    expect(connected.address).toBe(address);
    const derived = await deriveIkaSolanaUserShareSeed(provider, address);
    expect(derived.message).toBe(solanaSeedMessage(address));
    expect(derived.seed).toEqual(domainSeparatedSeed(signature, derived.message));
    expect(JSON.stringify(derived)).not.toMatch(/private|secret/i);
  });

  it('pairs the Brave Solana address with an Ika Solana dWallet and rejects a mismatch', () => {
    expect(pairBraveSolanaWithIkaDwallet(address, address).paired).toBe(true);
    expect(pairBraveSolanaWithIkaDwallet('0x' + Buffer.from(pubkey).toString('hex'), address).paired).toBe(true);
    const other = base58Encode(Uint8Array.from({ length: 32 }, (_, i) => 32 - i));
    expect(pairBraveSolanaWithIkaDwallet(address, other).paired).toBe(false);
  });
});

describe('brave-solana auth method', () => {
  it('is a supported seed-signer and stores only the public Solana address', () => {
    expect(isAuthMethod('brave-solana')).toBe(true);
    expect(normalizeAuthMethod('solana')).toBe('brave-solana');
    const record = publicAuthRecord({
      authMethod: 'brave-solana',
      address: '0x' + 'ab'.repeat(32),
      solanaAddress: address,
      walletName: 'Brave Wallet',
    });
    expect(record.solanaAddress).toBe(address);
    expect(record.walletName).toBe('Brave Wallet');
    expect(JSON.stringify(record)).not.toMatch(/private|secret|seed/i);
  });
});
