import { describe, expect, it } from 'vitest';
import { assembleLookupResult, detectLookupInput } from '../shared/ens-lookup';
import { base58Encode, ENS_COIN_TYPE } from '../shared/ens';

const EVM = '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045';
const SUI = '0x' + 'ab'.repeat(32);
const SOL = base58Encode(Uint8Array.from({ length: 32 }, (_, i) => i + 1));

describe('Address lookup auto-detection', () => {
  it('detects EVM, Sui, Solana, ENS, and SuiNS inputs', () => {
    expect(detectLookupInput(EVM)).toMatchObject({ kind: 'evm', coinType: 60 });
    expect(detectLookupInput(SUI)).toMatchObject({ kind: 'sui', coinType: 784 });
    expect(detectLookupInput(SOL)).toMatchObject({ kind: 'sol', coinType: 501 });
    expect(detectLookupInput('vitalik.eth')).toMatchObject({ kind: 'ens' });
    expect(detectLookupInput('alice.sui')).toMatchObject({ kind: 'suins', coinType: 784 });
    expect(detectLookupInput(SUI, 501).coinType).toBe(501);
    expect(() => detectLookupInput('')).toThrow(/Enter an address/);
  });

  it('assembles a verified lookup with the primary Solana address and other coin records', () => {
    const result = assembleLookupResult({
      detected: detectLookupInput(EVM),
      reverse: {
        ok: true,
        address: EVM.toLowerCase(),
        name: 'vitalik.eth',
        coinType: 60,
        reverseName: 'd8da6bf26964af9d7eed9e03e53415d37aa96045.addr.reverse',
        verified: true,
        source: 'ens',
      },
      forward: {
        ok: true,
        name: 'vitalik.eth',
        evmAddress: EVM.toLowerCase(),
        solAddress: SOL,
        suiAddress: SUI,
        btcAddress: 'bc1qexample',
        avatar: 'https://example.com/a.png',
        description: 'demo',
        resolver: '0x' + '11'.repeat(20),
        coinTypes: { btc: 0, eth: 60, sol: 501, sui: 784 },
      },
    });
    expect(result.verified).toBe(true);
    expect(result.name).toBe('vitalik.eth');
    expect(result.primarySolanaAddress).toBe(SOL);
    expect(result.solAddress).toBe(SOL);
    expect(result.suiAddress).toBe(SUI);
    expect(result.evmAddress).toBe(EVM.toLowerCase());
    expect(result.btcAddress).toBe('bc1qexample');
    expect(result.coinType).toBe(ENS_COIN_TYPE.eth);
  });
});
