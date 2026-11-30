import { describe, expect, it } from 'vitest';
import {
  AUTH_METHOD_LABELS,
  authMethodLabel,
  isAuthMethod,
  normalizeAuthMethod,
  publicAuthRecord,
  sessionAuthMethod,
} from '../shared/auth';
import { detectBraveProviders, detectWalletEnvironment, summarizeSuiWallets } from '../shared/brave-wallet';
import { toWalletSession, type StoredSession } from '../shared/session';

describe('auth-method state', () => {
  it('accepts the supported methods and aliases', () => {
    expect(isAuthMethod('passkey')).toBe(true);
    expect(isAuthMethod('brave-wallet')).toBe(true);
    expect(isAuthMethod('waap')).toBe(true);
    expect(isAuthMethod('brave-solana')).toBe(true);
    expect(isAuthMethod('seed')).toBe(false);
    expect(normalizeAuthMethod('webauthn')).toBe('passkey');
    expect(normalizeAuthMethod('wallet-standard')).toBe('brave-wallet');
    expect(normalizeAuthMethod('solana')).toBe('brave-solana');
    expect(normalizeAuthMethod('nope', 'waap')).toBe('waap');
    expect(authMethodLabel('passkey')).toBe('Passkey');
    expect(authMethodLabel('brave-wallet')).toBe('Brave Wallet');
    expect(authMethodLabel('waap')).toBe(AUTH_METHOD_LABELS.waap);
    expect(authMethodLabel('brave-solana')).toBe(AUTH_METHOD_LABELS['brave-solana']);
    expect(sessionAuthMethod({ authMethod: 'passkey' })).toBe('passkey');
    expect(sessionAuthMethod({})).toBe('waap');
  });

  it('stores only public auth fields (never a private key)', () => {
    const passkey = publicAuthRecord({
      authMethod: 'passkey',
      address: '0xabc',
      passkeyPublicKeyB64: 'QkFB',
      passkeyCredentialIdB64: 'Y3JlZA==',
      walletName: 'should-not-keep',
    });
    expect(passkey).toEqual({
      authMethod: 'passkey',
      address: '0xabc',
      label: undefined,
      accounts: ['0xabc'],
      passkeyPublicKeyB64: 'QkFB',
      passkeyCredentialIdB64: 'Y3JlZA==',
      walletName: undefined,
    });
    expect(JSON.stringify(passkey)).not.toMatch(/private|secret|seed/i);

    const wallet = publicAuthRecord({
      authMethod: 'brave-wallet',
      address: '0xdef',
      walletName: 'Slush',
      passkeyPublicKeyB64: 'should-not-keep',
    });
    expect(wallet.walletName).toBe('Slush');
    expect(wallet.passkeyPublicKeyB64).toBeUndefined();
  });

  it('exposes authMethod on the wallet session used by the popup', () => {
    const stored: StoredSession = {
      authMethod: 'passkey',
      account: {
        address: '0x' + 'ab'.repeat(32),
        authMethod: 'passkey',
        passkeyPublicKeyB64: 'QkFB',
      },
      network: 'mainnet',
    };
    const session = toWalletSession(stored, { waapReady: true, usdcBalanceUnits: 1_000_000n });
    expect(session.connected).toBe(true);
    expect(session.authMethod).toBe('passkey');
    expect(session.account?.passkeyPublicKeyB64).toBe('QkFB');
    expect(session.usdcBalanceUnits).toBe('1000000');
  });
});

describe('Brave Wallet / Wallet Standard detection', () => {
  it('detects Brave providers and recommends a Sui standard wallet when present', () => {
    const braveOnly = detectBraveProviders({
      ethereum: { isBraveWallet: true },
      braveSolana: { isBraveWallet: true },
    });
    expect(braveOnly.hasBraveWallet).toBe(true);
    expect(braveOnly.hasBraveEthereum).toBe(true);
    expect(braveOnly.hasBraveSolana).toBe(true);

    const none = detectWalletEnvironment({}, []);
    expect(none.recommended).toBe('passkey');
    expect(none.status).toMatch(/passkey/i);

    const withBraveNoSui = detectWalletEnvironment({ ethereum: { isBraveWallet: true } }, []);
    expect(withBraveNoSui.hasBraveWallet).toBe(true);
    expect(withBraveNoSui.recommended).toBe('passkey');
    expect(withBraveNoSui.status).toMatch(/no Sui Wallet Standard/i);

    const wallets = summarizeSuiWallets([
      {
        name: 'Slush',
        accounts: [{ address: '0x1', chains: ['sui:mainnet'] }],
        features: { 'sui:signTransaction': {}, 'sui:signAndExecuteTransaction': {} },
      },
      {
        name: 'MetaMask',
        features: { 'eth:sign': {} },
      },
    ]);
    expect(wallets).toHaveLength(1);
    expect(wallets[0].name).toBe('Slush');
    const detected = detectWalletEnvironment({ ethereum: { isBraveWallet: true } }, [
      { name: 'Slush', features: { 'sui:signTransaction': {} } },
    ]);
    expect(detected.recommended).toBe('sui-wallet-standard');
    expect(detected.suiWallets[0].name).toBe('Slush');
  });
});
