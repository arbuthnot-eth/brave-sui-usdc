/**
 * Official @human.tech/waap-sdk integration (v2).
 *
 * WaaP holds keys in the official wallet iframe and signs only after a human
 * approval in that iframe. This module does not invent methods, socials, or
 * script URLs.
 *
 * What WaaP natively signs
 *   - EVM (`initWaaP()` / `waap.evm`): EIP-1193 `window.waap` — `login()`,
 *     `eth_requestAccounts`, `personal_sign`, `eth_signTypedData_v4`,
 *     `eth_sendTransaction` (ENS multicall, EIP-191/712).
 *   - Sui (`initWaaP({ chain: 'sui' })` / `waap.sui`): Wallet Standard
 *     `connect()`, `signPersonalMessage`, `signTransaction`,
 *     `signAndExecuteTransaction`. This is distinct from Brave passkeys
 *     (Secp256r1) and Ika dWallets.
 *
 * Multi-chain HTTPS pages use `initWaaPSquid({ chains: ['evm', 'sui'] })`
 * so EVM + Sui share one iframe and one login. Squid account creation is
 * explicit (`session.login()` then `squid.onboard()`).
 *
 * Deprecated / incorrect patterns this repo used before 2.4.2:
 *   - `initWaaPSui()` (use `initWaaP({ chain: 'sui' })`)
 *   - `useStaging: true` (use `environment: 'staging'`)
 *   - Passing socials that are not in the SDK `SocialProvider` union
 *     (`linkedin` / `apple` / `coinbase` are not typed; `github`, `bluesky`,
 *     and `telegram` are)
 *   - Duck-typing `features['standard:connect']` instead of `wallet.connect()`
 *   - Never calling `initWaaP()` / `login()` / `request()` for EVM
 */
import { initWaaP, initWaaPSquid } from '@human.tech/waap-sdk';
import type { SilkEthereumProviderInterface, WaaPSuiWalletInterface } from '@human.tech/waap-sdk';

import {
  officialWaapInitOptions,
  WAAP_ALLOWED_SOCIALS,
  WAAP_AUTH_METHODS,
} from './waap-options';

export {
  officialWaapInitOptions,
  WAAP_ALLOWED_SOCIALS,
  WAAP_AUTH_METHODS,
  waapEnvironment,
} from './waap-options';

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
  evm?: SilkEthereumProviderInterface;
  evmAddress?: () => string | undefined;
  raw: unknown;
}

export function isWaapAvailable(): boolean {
  return typeof document !== 'undefined' && typeof window !== 'undefined';
}

type SuiFacade = WaaPSuiWalletInterface;

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function readSuiAccounts(wallet: SuiFacade): WaapAccount[] {
  const list = Array.from(wallet.accounts ?? []);
  const accounts: WaapAccount[] = [];
  for (const item of list) {
    const rec = asRecord(item);
    const address = String(rec.address ?? '');
    if (!address) continue;
    const publicKey = rec.publicKey;
    accounts.push({
      address,
      publicKey: publicKey ? String(publicKey) : undefined,
      label: rec.label ? String(rec.label) : undefined,
    });
  }
  return accounts;
}

function wrapSuiFacade(wallet: SuiFacade, evm?: SilkEthereumProviderInterface): WaapWalletHandle {
  const handle: WaapWalletHandle = {
    raw: wallet,
    evm,
    accounts: () => readSuiAccounts(wallet),
    evmAddress: () => undefined,
    async connect() {
      const { accounts } = await wallet.connect();
      if (accounts && accounts.length > 0) {
        /* facade also updates wallet.accounts */
      }
      const list = readSuiAccounts(wallet);
      if (list.length === 0) {
        throw new Error('WaaP login did not return a Sui account. Try again.');
      }
      return list;
    },
    async disconnect() {
      await wallet.disconnect();
    },
    async signTransaction(txBytes: Uint8Array) {
      const [account] = wallet.accounts;
      if (!account) throw new Error('Connect WaaP before signing a Sui transaction.');
      const result = asRecord(await wallet.signTransaction({ transaction: txBytes, account }));
      const signature = String(result.signature ?? '');
      if (!signature) throw new Error('WaaP did not return a transaction signature.');
      return { signature, bytes: result.bytes ? String(result.bytes) : undefined };
    },
    async signAndExecuteTransaction(txBytes: Uint8Array) {
      const [account] = wallet.accounts;
      if (!account) throw new Error('Connect WaaP before signing a Sui transaction.');
      const result = asRecord(
        await wallet.signAndExecuteTransaction({ transaction: txBytes, account }),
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
      const [account] = wallet.accounts;
      if (!account) throw new Error('Connect WaaP before signing a message.');
      const result = asRecord(await wallet.signPersonalMessage({ message, account }));
      const signature = String(result.signature ?? '');
      if (!signature) throw new Error('WaaP did not return a personal-message signature.');
      return { signature };
    },
  };
  return handle;
}

const SQUID_CHAINS = ['evm', 'sui'] as const;
type SquidEvmSui = ReturnType<typeof initWaaPSquid<typeof SQUID_CHAINS>>;

let evmFacade: SilkEthereumProviderInterface | undefined;
let suiFacade: SuiFacade | undefined;
let squidHandle: SquidEvmSui | undefined;

/** Official EVM initializer. Sets `window.waap` to the EIP-1193 provider. */
export function initWaapEvm(): SilkEthereumProviderInterface {
  if (!isWaapAvailable()) {
    throw new Error('WaaP requires a document (HTTPS bridge, /pay, or /demo/creator).');
  }
  if (!evmFacade) {
    evmFacade = initWaaP(officialWaapInitOptions());
  }
  return evmFacade;
}

/** Official Sui initializer: `initWaaP({ chain: 'sui' })`. */
export function initWaapSui(): SuiFacade {
  if (!isWaapAvailable()) {
    throw new Error('WaaP requires a document (HTTPS bridge, /pay, or /demo/creator).');
  }
  if (!suiFacade) {
    suiFacade = initWaaP({ ...officialWaapInitOptions(), chain: 'sui' });
  }
  return suiFacade;
}

/** Official shared-iframe EVM + Sui surface. */
export function initWaapSquidEvmAndSui() {
  if (!isWaapAvailable()) {
    throw new Error('WaaP requires a document (HTTPS bridge, /pay, or /demo/creator).');
  }
  if (!squidHandle) {
    squidHandle = initWaaPSquid({
      ...officialWaapInitOptions(),
      chains: SQUID_CHAINS,
    });
  }
  return squidHandle;
}

export async function loginWaapEvm(
  evm: SilkEthereumProviderInterface = initWaapEvm(),
): Promise<{ loginType: string | null; address: string }> {
  const loginType = (await evm.login()) ?? evm.getLoginMethod();
  if (loginType == null && !evm.getLoginMethod()) {
    throw new Error('WaaP login was cancelled.');
  }
  const accounts = (await evm.request({ method: 'eth_requestAccounts' })) as string[];
  const address = accounts?.[0];
  if (!address) throw new Error('WaaP did not return an EVM account.');
  return { loginType: loginType ? String(loginType) : evm.getLoginMethod(), address };
}

export async function waapPersonalSign(
  evm: SilkEthereumProviderInterface,
  messageHex: string,
  address: string,
): Promise<string> {
  return (await evm.request({
    method: 'personal_sign',
    params: [messageHex, address],
  })) as string;
}

export async function waapSignTypedDataV4(
  evm: SilkEthereumProviderInterface,
  address: string,
  typedData: unknown,
): Promise<string> {
  return (await evm.request({
    method: 'eth_signTypedData_v4',
    params: [address, typeof typedData === 'string' ? typedData : JSON.stringify(typedData)],
  })) as string;
}

export async function waapSendTransaction(
  evm: SilkEthereumProviderInterface,
  tx: Record<string, unknown>,
): Promise<string> {
  return (await evm.request({
    method: 'eth_sendTransaction',
    params: [tx],
  })) as string;
}

/**
 * Preferred HTTPS-page entry: one iframe, EVM + Sui. Falls back to a
 * standalone Sui facade if Squid onboarding is declined.
 */
export async function connectWaapMultichain(): Promise<WaapWalletHandle> {
  const squid = initWaapSquidEvmAndSui();
  await squid.session.login();
  try {
    await squid.squid.onboard();
  } catch {
    /* Onboarding is explicit and user-gated; Sui standard connect may still work. */
  }
  const handle = wrapSuiFacade(squid.sui, squid.evm);
  await handle.connect();
  let evmAddr: string | undefined;
  try {
    const evm = squid.evm;
    if (evm.getLoginMethod() == null) {
      await evm.login();
    }
    const accounts = (await evm.request({ method: 'eth_requestAccounts' })) as string[];
    evmAddr = accounts?.[0];
  } catch {
    /* EVM is optional when the user only wants Sui USDC. */
  }
  handle.evmAddress = () => evmAddr;
  return handle;
}

/** Standalone Sui wallet (extension offscreen / single-chain). */
export async function initWaapWallet(): Promise<WaapWalletHandle> {
  if (!isWaapAvailable()) {
    throw new Error('WaaP requires a document (offscreen or onboarding page).');
  }
  try {
    return await connectWaapMultichain();
  } catch {
    const wallet = initWaapSui();
    const handle = wrapSuiFacade(wallet);
    await handle.connect();
    return handle;
  }
}

export function describeWaapCapabilities(): {
  evmMethods: string[];
  suiMethods: string[];
  socials: readonly string[];
  authMethods: readonly string[];
} {
  return {
    evmMethods: [
      'login',
      'logout',
      'getLoginMethod',
      'requestEmail',
      'eth_requestAccounts',
      'personal_sign',
      'eth_signTypedData_v4',
      'eth_sendTransaction',
    ],
    suiMethods: [
      'connect',
      'disconnect',
      'signPersonalMessage',
      'signTransaction',
      'signAndExecuteTransaction',
      'requestEmail',
    ],
    socials: WAAP_ALLOWED_SOCIALS,
    authMethods: WAAP_AUTH_METHODS,
  };
}
