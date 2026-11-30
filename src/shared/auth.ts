/**
 * Sign-in methods for the Sui USDC extension.
 * Only public data is stored — never a private key or seed.
 */
export const AUTH_METHODS = ['passkey', 'brave-wallet', 'brave-solana', 'waap'] as const;

export type AuthMethod = (typeof AUTH_METHODS)[number];

export const AUTH_METHOD_LABELS: Record<AuthMethod, string> = {
  passkey: 'Passkey',
  'brave-wallet': 'Brave Wallet',
  'brave-solana': 'Brave Wallet Solana',
  waap: 'WaaP',
};

export interface AuthAccount {
  authMethod: AuthMethod;
  address: string;
  label?: string;
  accounts?: string[];
  /** Compressed secp256r1 public key (33 bytes), standard base64. Never a private key. */
  passkeyPublicKeyB64?: string;
  /** WebAuthn credential id, standard base64. */
  passkeyCredentialIdB64?: string;
  /** Wallet Standard wallet name when authMethod is brave-wallet or brave-solana. */
  walletName?: string;
  /** Public Brave Wallet Solana address used as an Ika seed-signer. Never a private key. */
  solanaAddress?: string;
}

export function isAuthMethod(value: unknown): value is AuthMethod {
  return value === 'passkey' || value === 'brave-wallet' || value === 'brave-solana' || value === 'waap';
}

export function normalizeAuthMethod(value: unknown, fallback?: AuthMethod): AuthMethod | undefined {
  if (isAuthMethod(value)) return value;
  if (value === 'brave' || value === 'wallet' || value === 'wallet-standard') return 'brave-wallet';
  if (value === 'solana' || value === 'brave-wallet-solana' || value === 'braveSolana') return 'brave-solana';
  if (value === 'webauthn' || value === 'sui-passkey') return 'passkey';
  return fallback;
}

export function authMethodLabel(method?: AuthMethod | null): string {
  return method && isAuthMethod(method) ? AUTH_METHOD_LABELS[method] : 'Signed in';
}

export function sessionAuthMethod(session: { authMethod?: unknown } | null | undefined): AuthMethod {
  return normalizeAuthMethod(session?.authMethod, 'waap') ?? 'waap';
}

/** Public session fields persisted in chrome.storage.local. No private key material. */
export function publicAuthRecord(account: AuthAccount): AuthAccount {
  return {
    authMethod: account.authMethod,
    address: account.address,
    label: account.label,
    accounts: account.accounts ?? [account.address],
    passkeyPublicKeyB64: account.authMethod === 'passkey' ? account.passkeyPublicKeyB64 : undefined,
    passkeyCredentialIdB64: account.authMethod === 'passkey' ? account.passkeyCredentialIdB64 : undefined,
    walletName: account.authMethod === 'brave-wallet' || account.authMethod === 'brave-solana' ? account.walletName : undefined,
    ...(account.solanaAddress ? { solanaAddress: account.solanaAddress } : {}),
  };
}
