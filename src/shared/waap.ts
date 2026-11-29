/**
 * WaaP (Wallet as a Protocol) social login, matching passki `src/waap.ts`.
 *
 * Keys never leave the official WaaP iframe (https://waap.xyz/iframe). This
 * extension does not generate or store seed phrases. There is no WaaP app ID
 * — passki likewise passes only `useStaging` and UI/auth method config.
 */
import { initWaaPSui } from '@human.tech/waap-sdk';
import { useWaapStaging } from './config';

export interface WaapAccount {
  address: string;
  publicKey?: string;
  label?: string;
}

export interface SignedTransaction {
  signature: string;
  bytes?: string;
}

export interface ExecutedTransaction {
  digest: string;
  signature?: string;
  effects?: unknown;
}

export interface WaapWalletHandle {
  connect: () => Promise<WaapAccount[]>;
  disconnect: () => Promise<void>;
  accounts: () => WaapAccount[];
  signTransaction: (txBytes: Uint8Array) => Promise<SignedTransaction>;
  signAndExecuteTransaction: (txBytes: Uint8Array) => Promise<ExecutedTransaction>;
  signPersonalMessage: (message: Uint8Array) => Promise<{ signature: string }>;
  raw: unknown;
}

type FeatureFn = {
  connect?: (opts?: unknown) => Promise<{ accounts?: unknown[] } | unknown[] | void>;
  disconnect?: () => Promise<void>;
  signTransaction?: (input: unknown) => Promise<unknown>;
  signAndExecuteTransaction?: (input: unknown) => Promise<unknown>;
  signPersonalMessage?: (input: unknown) => Promise<unknown>;
  signMessage?: (input: unknown) => Promise<unknown>;
};

interface MinimalWallet {
  accounts?: unknown;
  features?: Record<string, FeatureFn | undefined>;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function readAccounts(wallet: MinimalWallet): WaapAccount[] {
  const raw = wallet.accounts;
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && 'get' in (raw as object)
      ? Array.from((raw as { get?: () => unknown[] }).get?.() ?? [])
      : [];
  const accounts: WaapAccount[] = [];
  for (const item of list) {
    const rec = asRecord(item);
    const address = String(rec.address ?? rec.suiAddress ?? '');
    if (!address) continue;
    accounts.push({
      address,
      publicKey: rec.publicKey ? String(rec.publicKey) : undefined,
      label: rec.label ? String(rec.label) : undefined,
    });
  }
  return accounts;
}

function feature(wallet: MinimalWallet, names: string[]): FeatureFn {
  const features = wallet.features ?? {};
  for (const name of names) {
    const value = features[name];
    if (value) return value;
  }
  return {};
}

export function isWaapAvailable(): boolean {
  return typeof document !== 'undefined' && typeof window !== 'undefined';
}

export async function initWaapWallet(): Promise<WaapWalletHandle> {
  if (!isWaapAvailable()) {
    throw new Error('WaaP requires a document (offscreen or onboarding page).');
  }

  const wallet = (await initWaaPSui({
    useStaging: useWaapStaging(),
    config: {
      styles: { darkMode: true },
      authenticationMethods: ['social', 'email', 'phone'],
      allowedSocials: ['twitter', 'google', 'discord', 'github'],
    },
  })) as unknown as MinimalWallet;

  const handle: WaapWalletHandle = {
    raw: wallet,
    accounts: () => readAccounts(wallet),
    async connect() {
      const std = feature(wallet, ['standard:connect']);
      if (std.connect) {
        const result = await std.connect();
        if (Array.isArray(result)) {
          /* accounts may also be on the wallet object */
        }
      }
      const accounts = readAccounts(wallet);
      if (accounts.length === 0) {
        throw new Error('WaaP login did not return a Sui account. Try again.');
      }
      return accounts;
    },
    async disconnect() {
      const std = feature(wallet, ['standard:disconnect']);
      if (std.disconnect) await std.disconnect();
    },
    async signTransaction(txBytes: Uint8Array) {
      const feat = feature(wallet, ['sui:signTransaction', 'sui:signTransactionBlock']);
      const fn = feat.signTransaction ?? (feat as { signTransactionBlock?: FeatureFn['signTransaction'] }).signTransactionBlock;
      if (!fn) throw new Error('WaaP wallet does not expose sui:signTransaction.');
      const result = asRecord(
        await fn({
          transaction: txBytes,
          transactionBlock: txBytes,
        }),
      );
      const signature = String(result.signature ?? '');
      if (!signature) throw new Error('WaaP did not return a transaction signature.');
      return { signature, bytes: result.bytes ? String(result.bytes) : undefined };
    },
    async signAndExecuteTransaction(txBytes: Uint8Array) {
      const feat = feature(wallet, ['sui:signAndExecuteTransaction', 'sui:signAndExecuteTransactionBlock']);
      const fn =
        feat.signAndExecuteTransaction ??
        (feat as { signAndExecuteTransactionBlock?: FeatureFn['signAndExecuteTransaction'] }).signAndExecuteTransactionBlock;
      if (!fn) throw new Error('WaaP wallet does not expose sui:signAndExecuteTransaction.');
      const result = asRecord(
        await fn({
          transaction: txBytes,
          transactionBlock: txBytes,
        }),
      );
      const digest = String(result.digest ?? asRecord(result.result).digest ?? '');
      if (!digest) throw new Error('WaaP did not return a transaction digest.');
      return {
        digest,
        signature: result.signature ? String(result.signature) : undefined,
        effects: result.effects,
      };
    },
    async signPersonalMessage(message: Uint8Array) {
      const feat = feature(wallet, ['sui:signPersonalMessage', 'sui:signMessage']);
      const fn = feat.signPersonalMessage ?? feat.signMessage;
      if (!fn) throw new Error('WaaP wallet does not expose sui:signPersonalMessage.');
      const result = asRecord(await fn({ message }));
      const signature = String(result.signature ?? '');
      if (!signature) throw new Error('WaaP did not return a personal-message signature.');
      return { signature };
    },
  };

  return handle;
}
