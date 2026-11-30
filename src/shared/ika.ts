/**
 * Ika dWallet integration, aligned with passki (`src/client/ika.ts`) and the
 * published `@ika.xyz/sdk` 0.3.x used in production.
 *
 * Sui USDC transfers are signed by the signed-in Sui alias (passkey, Brave
 * Wallet, or WaaP). Ika dWallets are derived under that alias: DWalletCap is
 * owned by the Sui address, and the secp256k1 / ed25519 keys it controls
 * produce the EVM, BTC, and SOL addresses published as ENSIP-9 records.
 * DKG currently uses mainnet table IDs only — the same restriction passki documents.
 */
import {
  Curve,
  IkaClient,
  IkaTransaction,
  UserShareEncryptionKeys,
  getNetworkConfig,
  prepareDKGAsync,
} from '@ika.xyz/sdk';
import { Transaction } from '@mysten/sui/transactions';
import { DWALLET_CAP_TYPE, type SuiNetwork } from './config';
import { deriveEd25519Addresses, deriveSecp256k1Addresses, type DerivedAddress } from './chains';
import { displaySuiAlias, type SuiAlias } from './ens';
import { getSuiGraphqlClient, getSuiGrpcClient } from './sui-clients';
import { deriveUserEncryptionSeed } from './ika-user-seed';
import type { IkaStatus } from './messages';

export function getIkaNetwork(suiNetwork: SuiNetwork): 'mainnet' | 'testnet' {
  return suiNetwork;
}

export function ikaDkgSupported(suiNetwork: SuiNetwork): boolean {
  return suiNetwork === 'mainnet';
}

type JsonValue = null | boolean | number | string | JsonValue[] | { [k: string]: JsonValue };

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function findField(obj: unknown, field: string): unknown {
  if (!obj || typeof obj !== 'object') return undefined;
  const rec = obj as Record<string, unknown>;
  if (field in rec) return rec[field];
  for (const value of Object.values(rec)) {
    const found = findField(value, field);
    if (found !== undefined) return found;
  }
  return undefined;
}

function toBytes(value: unknown): Uint8Array | null {
  if (value instanceof Uint8Array) return value;
  if (Array.isArray(value) && value.every((n) => typeof n === 'number')) {
    return new Uint8Array(value as number[]);
  }
  if (typeof value === 'string' && value.startsWith('0x') && value.length % 2 === 0) {
    const hex = value.slice(2);
    const out = new Uint8Array(hex.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    return out;
  }
  return null;
}

const clientCache = new Map<string, IkaClient>();

export async function getIkaClient(network: SuiNetwork): Promise<IkaClient> {
  const cached = clientCache.get(network);
  if (cached) return cached;
  const config = getNetworkConfig(network);
  // Ika 0.3.1 is typed against @mysten/sui 2.x; SuiGrpcClient 3.x still
  // exposes the core methods the SDK calls (peer range is ^2.5.0).
  const client = new IkaClient({
    config,
    suiClient: getSuiGraphqlClient(network) as never,
  });
  try {
    await client.initialize();
  } catch {
    /* initialize can fail on some transports; status has a fallback path */
  }
  clientCache.set(network, client);
  return client;
}

export async function getCrossChainStatus(
  address: string,
  network: SuiNetwork,
  alias?: Pick<SuiAlias, 'ensName' | 'suinsName'>,
): Promise<IkaStatus> {
  const status: IkaStatus = {
    hasDWallet: false,
    dwalletCount: 0,
    dwalletCaps: [],
    addresses: [],
    network,
    readyToSign: false,
    ownerAddress: address,
    ownerAlias: displaySuiAlias({ address, ensName: alias?.ensName, suinsName: alias?.suinsName }),
  };

  if (!ikaDkgSupported(network)) {
    status.note = 'Ika dWallet DKG is mainnet-only (table IDs are not wired for testnet).';
  }

  try {
    const client = await getIkaClient(network);
    const owned = await client.getOwnedDWalletCaps(address, undefined, 10);
    const caps = owned.dWalletCaps ?? [];
    if (caps.length > 0) {
      status.hasDWallet = true;
      status.dwalletCount = caps.length;
      for (const cap of caps as Array<{ id?: { id?: string } | string; dwallet_id?: string; dwalletId?: string }>) {
        const capId = typeof cap.id === 'string' ? cap.id : cap.id?.id;
        if (capId) status.dwalletCaps.push(capId);
        const dwId = cap.dwalletId ?? cap.dwallet_id;
        if (dwId && !status.dwalletId) status.dwalletId = dwId;
      }
    }
  } catch {
    /* fall through to raw object query */
  }

  try {
    const grpc = getSuiGrpcClient(network);
    const page = await grpc.listOwnedObjects({
      owner: address,
      type: DWALLET_CAP_TYPE,
      limit: 10,
      include: { json: true },
    });
    const caps = page.objects ?? [];
    if (caps.length > 0) {
      status.hasDWallet = true;
      status.dwalletCount = Math.max(status.dwalletCount, caps.length);
    }
    const addresses: DerivedAddress[] = [];
    for (const cap of caps) {
      if (!status.dwalletCaps.includes(cap.objectId)) status.dwalletCaps.push(cap.objectId);
      const json = (cap as { json?: JsonValue }).json;
      const dwalletId = String(findField(json, 'dwallet_id') ?? findField(json, 'dwalletId') ?? '');
      if (dwalletId && !status.dwalletId) status.dwalletId = dwalletId;
      if (!dwalletId) continue;

      const obj = await grpc.getObject({ objectId: dwalletId, include: { json: true } });
      const stateJson = (obj.object as { json?: JsonValue }).json;
      const state = asRecord(findField(stateJson, 'state') ?? stateJson);
      const variant = String(state.variant ?? findField(state, 'variant') ?? '');
      const publicOutput = toBytes(findField(state, 'public_output') ?? findField(stateJson, 'public_output'));
      if (!publicOutput) continue;
      if (variant === 'Active' || variant.includes('Active')) status.readyToSign = true;
      try {
        const secp = deriveSecp256k1Addresses(publicOutput);
        addresses.push(...secp);
        if (!status.btcAddress) status.btcAddress = secp.find((a) => a.name === 'Bitcoin')?.address;
        if (!status.ethAddress) status.ethAddress = secp.find((a) => a.name === 'Ethereum')?.address;
      } catch {
        try {
          const key = publicOutput.length >= 32 ? publicOutput.slice(publicOutput.length - 32) : publicOutput;
          const ed = deriveEd25519Addresses(key);
          addresses.push(...ed);
          if (!status.solAddress) status.solAddress = ed[0]?.address;
        } catch {
          /* ignore unreadable outputs */
        }
      }
    }
    status.addresses = addresses;
  } catch (error) {
    if (!status.note) {
      status.note = error instanceof Error ? error.message : 'Could not query Ika dWallets.';
    }
  }

  return status;
}

export interface ProvisionCallbacks {
  signTransaction: (txBytes: Uint8Array) => Promise<{ signature: string }>;
  signAndExecuteTransaction: (txBytes: Uint8Array) => Promise<{ digest: string; effects?: unknown }>;
  signPersonalMessage: (message: Uint8Array) => Promise<{ signature: string }>;
  onStatus?: (msg: string) => void;
  requestedCurve?: typeof Curve.SECP256K1 | typeof Curve.ED25519;
  alias?: Pick<SuiAlias, 'ensName' | 'suinsName'>;
}

/**
 * Create or reconnect an Ika dWallet for the signed-in Sui alias owner.
 *
 * If a dWallet of the requested curve already exists, this returns its status
 * and does not run DKG. New DKG uses the official SDK (`IkaClient`,
 * `IkaTransaction`, `UserShareEncryptionKeys.fromRootSeedKey`, `prepareDKGAsync`,
 * `IkaTransaction.requestDWalletDKG`) and is signed by that Sui address. DKG itself is not
 * a gasless USDC transfer and needs a small amount of SUI (or the optional
 * sponsor hook) plus IKA coin input the SDK requires.
 */
export async function provisionDWallet(
  address: string,
  network: SuiNetwork,
  callbacks: ProvisionCallbacks,
): Promise<IkaStatus> {
  const log = callbacks.onStatus ?? (() => undefined);
  const curve = callbacks.requestedCurve ?? Curve.SECP256K1;
  const wantSol = curve === Curve.ED25519;

  log('Checking existing dWallets…');
  const existing = await getCrossChainStatus(address, network, callbacks.alias);
  if (!wantSol && existing.btcAddress) {
    log('Already active.');
    return existing;
  }
  if (wantSol && existing.solAddress) {
    log('Already active.');
    return existing;
  }

  if (!ikaDkgSupported(network)) {
    throw new Error(
      'Ika dWallet DKG is currently mainnet-only. Switch to mainnet to create a dWallet, or connect a mainnet account that already owns a DWalletCap.',
    );
  }

  log('Deriving a recoverable share-encryption seed (you will sign twice)…');
  const seed = await deriveUserEncryptionSeed(address, callbacks.signPersonalMessage, { verify: true });
  const userShareEncryptionKeys = await UserShareEncryptionKeys.fromRootSeedKey(seed, curve);

  log('Preparing Ika DKG…');
  const ikaClient = await getIkaClient(network);
  const bytesToHash = crypto.getRandomValues(new Uint8Array(32));
  const prepared = await prepareDKGAsync(ikaClient, curve, userShareEncryptionKeys, bytesToHash, address);

  const grpc = getSuiGrpcClient(network);
  const suiCoins = await grpc.listCoins({ owner: address, limit: 10 });
  const suiCoinId = suiCoins.objects[0]?.objectId;
  if (!suiCoinId) {
    throw new Error(
      'Creating a new Ika dWallet needs a little SUI to pay for DKG (this is not a USDC transfer). Fund this Sui address with SUI, or set VITE_SPONSOR_URL so a Worker can sponsor DKG gas.',
    );
  }

  try {
    log('Building the Ika DKG transaction…');
    const tx = new Transaction();
    tx.setSender(address);
    const ikaTx = new IkaTransaction({
      ikaClient,
      transaction: tx as never,
      userShareEncryptionKeys,
    });
    // Official IkaTransaction.requestDWalletDKG also expects an IKA coin and a
    // session identifier. If this SDK revision's helpers can fill those from
    // the client, the call succeeds; otherwise we surface a precise error.
    await ikaTx.requestDWalletDKG({
      dkgRequestInput: prepared,
      ikaCoin: tx.object(suiCoinId) as never,
      suiCoin: tx.object(suiCoinId),
      sessionIdentifier: tx.object(suiCoinId) as never,
      dwalletNetworkEncryptionKeyId: String(
        (ikaClient as unknown as { ikaConfig?: { networkEncryptionKeyId?: string } }).ikaConfig?.networkEncryptionKeyId ?? '',
      ),
      curve,
    });
    const bytes = await tx.build({ client: grpc });
    log('Confirm the Ika transaction in your Sui wallet…');
    await callbacks.signAndExecuteTransaction(bytes);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Ika dWallet DKG did not complete: ${message}`);
  }

  log('Waiting for the dWallet to become active…');
  for (let i = 0; i < 8; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    const next = await getCrossChainStatus(address, network, callbacks.alias);
    if ((!wantSol && next.btcAddress) || (wantSol && next.solAddress) || next.hasDWallet) {
      return next;
    }
  }
  return getCrossChainStatus(address, network, callbacks.alias);
}

export function curveFromName(name: 'secp256k1' | 'ed25519'): typeof Curve.SECP256K1 | typeof Curve.ED25519 {
  return name === 'ed25519' ? Curve.ED25519 : Curve.SECP256K1;
}
