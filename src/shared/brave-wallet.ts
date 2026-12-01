/**
 * Detect Brave Wallet and Wallet Standard Sui wallets.
 * Runs cleanly against a provided window-like object so unit tests do not need a browser.
 */

export interface Eip1193Provider {
  isBraveWallet?: boolean;
  isMetaMask?: boolean;
  request?: (args: { method: string; params?: unknown[] | Record<string, unknown> }) => Promise<unknown>;
  providers?: Eip1193Provider[];
}

export interface BraveProviderWindow {
  ethereum?: Eip1193Provider;
  braveSolana?: unknown;
  solana?: unknown;
  navigator?: { brave?: unknown };
}

/** Prefer Brave's EIP-1193 provider when several wallets are injected. */
export function preferBraveEthereum(root: object = globalThis): Eip1193Provider | undefined {
  const eth = (root as BraveProviderWindow).ethereum;
  if (!eth) return undefined;
  if (eth.isBraveWallet && typeof eth.request === 'function') return eth;
  const brave = eth.providers?.find((provider) => provider.isBraveWallet && typeof provider.request === 'function');
  if (brave) return brave;
  return typeof eth.request === 'function' ? eth : undefined;
}

export interface SuiWalletSummary {
  name: string;
  icon?: string;
  accounts: string[];
  hasSignTransaction: boolean;
  hasSignAndExecute: boolean;
}

export interface BraveWalletDetection {
  hasBraveWallet: boolean;
  hasBraveEthereum: boolean;
  hasBraveSolana: boolean;
  suiWallets: SuiWalletSummary[];
  /** Prefer a detected Sui Wallet Standard wallet; otherwise recommend passkey. */
  recommended: 'sui-wallet-standard' | 'passkey';
  status: string;
}

export function detectBraveProviders(root: object = globalThis): {
  hasBraveWallet: boolean;
  hasBraveEthereum: boolean;
  hasBraveSolana: boolean;
} {
  const r = root as BraveProviderWindow;
  const eth = r.ethereum;
  const hasBraveEthereum = Boolean(
    eth?.isBraveWallet || eth?.providers?.some((provider) => provider.isBraveWallet),
  );
  const hasBraveSolana = r.braveSolana != null;
  const hasBraveNavigator = Boolean(r.navigator?.brave);
  return {
    hasBraveEthereum,
    hasBraveSolana,
    hasBraveWallet: hasBraveEthereum || hasBraveSolana || hasBraveNavigator,
  };
}

export type WalletLike = {
  name?: string;
  icon?: string;
  accounts?: readonly { address?: string; chains?: readonly string[] }[];
  features?: Record<string, unknown>;
};

export function summarizeSuiWallets(wallets: readonly WalletLike[]): SuiWalletSummary[] {
  const out: SuiWalletSummary[] = [];
  for (const wallet of wallets) {
    const features = wallet.features ?? {};
    const hasSignTransaction = 'sui:signTransaction' in features || 'sui:signTransactionBlock' in features;
    const hasSignAndExecute = 'sui:signAndExecuteTransaction' in features || 'sui:signAndExecuteTransactionBlock' in features;
    const looksSui = hasSignTransaction || hasSignAndExecute || 'sui:signPersonalMessage' in features;
    if (!looksSui) continue;
    const accounts = (wallet.accounts ?? [])
      .filter((account) => !account.chains || account.chains.some((chain) => chain.startsWith('sui:')))
      .map((account) => String(account.address ?? ''))
      .filter(Boolean);
    out.push({
      name: wallet.name || 'Sui wallet',
      icon: wallet.icon,
      accounts,
      hasSignTransaction,
      hasSignAndExecute,
    });
  }
  return out;
}

export function detectWalletEnvironment(
  root: object,
  wallets: readonly WalletLike[] = [],
): BraveWalletDetection {
  const providers = detectBraveProviders(root);
  const suiWallets = summarizeSuiWallets(wallets);
  const hasSui = suiWallets.length > 0;
  let status: string;
  if (hasSui) {
    const names = suiWallets.map((wallet) => wallet.name).join(', ');
    status = `Found Sui wallet${suiWallets.length > 1 ? 's' : ''}: ${names}.`;
  } else if (providers.hasBraveWallet) {
    status = 'Brave Wallet is installed, but no Sui Wallet Standard provider was found. Enable Sui in Brave Wallet if available, connect Suiet/Slush/Phantom, or use a Brave passkey.';
  } else {
    status = 'No Sui Wallet Standard wallet detected. You can still sign in with a Brave passkey.';
  }
  return {
    ...providers,
    suiWallets,
    recommended: hasSui ? 'sui-wallet-standard' : 'passkey',
    status,
  };
}
