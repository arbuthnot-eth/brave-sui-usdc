/**
 * Brave Wallet Solana (`window.braveSolana`) + Wallet Standard Solana
 * providers, used as an Ika user-share seed-signer.
 *
 * The seed is sha256(domain ‖ signatureBytes) from a domain-separated
 * `signMessage` and is held only in memory — never written to disk,
 * extension storage, or the Worker.
 */
import { domainSeparatedSeed, IKA_SEED_BYTES } from './ika-user-seed';
import { base58Decode, base58Encode, solanaPublicKeyBytes } from './ens';

export const BRAVE_SOLANA_SEED_PREFIX = 'brave-sui-usdc-ika-solana-user-share-seed:v1';

export function solanaSeedMessage(solanaAddress: string): string {
  return `${BRAVE_SOLANA_SEED_PREFIX}:${solanaAddress}`;
}

export interface BraveSolanaProvider {
  isBraveWallet?: boolean;
  publicKey?: unknown;
  isConnected?: boolean;
  connect?: (opts?: { onlyIfTrusted?: boolean }) => Promise<{ publicKey?: unknown } | unknown>;
  signMessage?: (message: Uint8Array, display?: string) => Promise<Uint8Array | { signature: Uint8Array | number[] }>;
}

export interface WalletStandardSolana {
  name?: string;
  accounts?: Array<{ address?: string; publicKey?: Uint8Array; chains?: readonly string[] }>;
  features?: Record<string, { connect?: (opts?: unknown) => Promise<unknown>; signMessage?: (opts: { account?: unknown; message: Uint8Array }) => Promise<{ signature?: Uint8Array } | Uint8Array> }>;
}

export interface BraveSolanaDetection {
  available: boolean;
  isBraveWallet: boolean;
  provider?: BraveSolanaProvider;
  standardWallets: WalletStandardSolana[];
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined;
}

export function publicKeyToBase58(value: unknown): string {
  if (typeof value === 'string' && value.trim()) {
    const bytes = solanaPublicKeyBytes(value.trim());
    return base58Encode(bytes);
  }
  const rec = asRecord(value);
  if (!rec) throw new Error('Brave Solana did not return a public key.');
  if (typeof rec.toBase58 === 'function') return String((rec.toBase58 as () => string)());
  if (typeof rec.toString === 'function') {
    const text = String((rec.toString as () => string)());
    if (text && text !== '[object Object]') return base58Encode(solanaPublicKeyBytes(text));
  }
  if (typeof rec.toBytes === 'function') {
    return base58Encode((rec.toBytes as () => Uint8Array)());
  }
  throw new Error('Brave Solana did not return a public key.');
}

export function listSolanaStandardWallets(win: unknown = globalThis): WalletStandardSolana[] {
  const g = asRecord(win);
  const nav = asRecord(g?.navigator);
  const wallets = asRecord(nav?.wallets);
  const get = wallets?.get;
  const list = typeof get === 'function' ? (get as () => unknown[])() : [];
  return (Array.isArray(list) ? list : []).filter((wallet) => {
    const item = asRecord(wallet);
    const features = asRecord(item?.features) ?? {};
    const accounts = Array.isArray(item?.accounts) ? item.accounts : [];
    const chained = accounts.some((account) => {
      const chains = asRecord(account)?.chains;
      return Array.isArray(chains) && chains.some((chain) => String(chain).startsWith('solana:'));
    });
    return Boolean(features['solana:signMessage'] || features['standard:connect'] || chained);
  }) as WalletStandardSolana[];
}

export function detectBraveSolana(win: unknown = globalThis): BraveSolanaDetection {
  const g = asRecord(win) ?? {};
  const brave = asRecord(g.braveSolana) as BraveSolanaProvider | undefined;
  const solana = asRecord(g.solana) as BraveSolanaProvider | undefined;
  const provider = brave ?? (solana?.isBraveWallet ? solana : undefined);
  const standardWallets = listSolanaStandardWallets(win);
  return {
    available: Boolean(provider?.connect || provider?.signMessage) || standardWallets.length > 0,
    isBraveWallet: Boolean(provider?.isBraveWallet || brave),
    provider,
    standardWallets,
  };
}

export async function connectBraveSolana(
  provider: BraveSolanaProvider = detectBraveSolana().provider ?? {},
): Promise<{ address: string; publicKeyBytes: Uint8Array }> {
  if (typeof provider.connect === 'function') {
    const result = await provider.connect();
    const rec = asRecord(result);
    const pk = rec?.publicKey ?? provider.publicKey;
    const address = publicKeyToBase58(pk);
    return { address, publicKeyBytes: solanaPublicKeyBytes(address) };
  }
  if (provider.publicKey) {
    const address = publicKeyToBase58(provider.publicKey);
    return { address, publicKeyBytes: solanaPublicKeyBytes(address) };
  }
  throw new Error('Brave Wallet Solana is not available in this browser.');
}

export async function connectStandardSolana(wallet: WalletStandardSolana): Promise<{ address: string; publicKeyBytes: Uint8Array; walletName?: string }> {
  const connect = wallet.features?.['standard:connect']?.connect;
  if (typeof connect === 'function') await connect({ silent: false });
  const account = wallet.accounts?.[0];
  const address = account?.address
    ? publicKeyToBase58(account.address)
    : account?.publicKey
      ? base58Encode(account.publicKey)
      : '';
  if (!address) throw new Error('The Solana wallet did not return an account.');
  return { address, publicKeyBytes: solanaPublicKeyBytes(address), walletName: wallet.name };
}

function signatureBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (Array.isArray(value)) return Uint8Array.from(value);
  const rec = asRecord(value);
  if (rec?.signature instanceof Uint8Array) return rec.signature;
  if (Array.isArray(rec?.signature)) return Uint8Array.from(rec.signature as number[]);
  throw new Error('Brave Solana signMessage did not return a signature.');
}

export async function signSolanaSeedMessage(
  provider: BraveSolanaProvider,
  address: string,
): Promise<{ message: string; signature: Uint8Array }> {
  if (typeof provider.signMessage !== 'function') {
    throw new Error('This Solana wallet cannot sign messages.');
  }
  const message = solanaSeedMessage(address);
  const signed = await provider.signMessage(new TextEncoder().encode(message), 'utf8');
  return { message, signature: signatureBytes(signed) };
}

export async function deriveIkaSolanaUserShareSeed(
  provider: BraveSolanaProvider,
  address?: string,
): Promise<{ address: string; message: string; seed: Uint8Array }> {
  const connected = address
    ? { address, publicKeyBytes: solanaPublicKeyBytes(address) }
    : await connectBraveSolana(provider);
  const { message, signature } = await signSolanaSeedMessage(provider, connected.address);
  const seed = domainSeparatedSeed(signature, message);
  if (seed.length !== IKA_SEED_BYTES) {
    throw new Error(`Derived Ika Solana seed was ${seed.length} bytes, expected ${IKA_SEED_BYTES}.`);
  }
  return { address: connected.address, message, seed };
}

export function normalizeSolanaAddress(value: string): string {
  return base58Encode(solanaPublicKeyBytes(value));
}

export function pairBraveSolanaWithIkaDwallet(
  braveSolanaAddress: string,
  ikaSolanaAddress?: string | null,
): { paired: boolean; braveSolanaAddress: string; ikaSolanaAddress?: string } {
  const brave = normalizeSolanaAddress(braveSolanaAddress);
  if (!ikaSolanaAddress) return { paired: false, braveSolanaAddress: brave };
  try {
    return {
      paired: brave === normalizeSolanaAddress(ikaSolanaAddress),
      braveSolanaAddress: brave,
      ikaSolanaAddress: normalizeSolanaAddress(ikaSolanaAddress),
    };
  } catch {
    return { paired: false, braveSolanaAddress: brave, ikaSolanaAddress };
  }
}

export { base58Decode, base58Encode, solanaPublicKeyBytes };
