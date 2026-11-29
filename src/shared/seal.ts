/**
 * Seal identity + encrypt/decrypt helpers for PersonalVault.
 * Identity (40 bytes): vault_id || domain || reserved || key_version_le || reserved
 * SessionKey.packageId is the original package ID; PTB targets use published-at.
 */
import { SealClient, SessionKey, type ExportedSessionKey } from '@mysten/seal';
import { Transaction } from '@mysten/sui/transactions';
import { getSuiGrpcClient } from './sui-clients';
import { envString, type SuiNetwork } from './config';
import { normalizeSuiAddress } from '@mysten/sui/utils';

export const DOMAIN_VAULT = 0;
export const DOMAIN_MEMORY = 1;
export const IDENTITY_LENGTH = 40;
export const SEAL_THRESHOLD = 2;
export const SESSION_KEY_TTL_MIN = 30;

/** Production 2-of-3 Open-mode servers used by passki / Thunder (NodeInfra skipped: CORS). */
export const SEAL_SERVERS_MAINNET = [
  { objectId: '0x145540d931f182fef76467dd8074c9839aea126852d90d18e1556fcbbd1208b6', weight: 1 }, // Overclock
  { objectId: '0xe0eb52eba9261b96e895bbb4deca10dcd64fbc626a1133017adcd5131353fd10', weight: 1 }, // Studio Mirai
  { objectId: '0x4a65b4ff7ba8f4b538895ee35959f982a95f0db7e2a202ec989d261ea927286a', weight: 1 }, // H2O Nodes
] as const;

export const SEAL_SERVERS_TESTNET = [
  { objectId: '0x9c949e53c36ab7a9c484ed9e8b43267a77d4b8d70e79aa6b39042e3d4c434105', weight: 1 }, // Overclock
  { objectId: '0x164ac3d2b3b8694b8181c13f671950004765c23f270321a45fdd04d40cccf0f2', weight: 1 }, // Studio Mirai
  { objectId: '0x39cef09b24b667bc6ed54f7159d82352fe2d5dd97ca9a5beaa1d21aa774f25a2', weight: 1 }, // H2O Nodes
] as const;

export type SealDomain = typeof DOMAIN_VAULT | typeof DOMAIN_MEMORY;

export interface SealIdentity {
  bytes: Uint8Array;
  hex: string;
  vaultId: string;
  domain: SealDomain;
  keyVersion: number;
}

export function sealServers(network: SuiNetwork) {
  return network === 'mainnet' ? SEAL_SERVERS_MAINNET : SEAL_SERVERS_TESTNET;
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.startsWith('0x') ? hex.slice(2) : hex;
  if (clean.length % 2 !== 0) throw new Error('Invalid hex.');
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function bytesToHex(bytes: Uint8Array, prefix = false): string {
  let hex = '';
  for (const b of bytes) hex += b.toString(16).padStart(2, '0');
  return prefix ? `0x${hex}` : hex;
}

export function buildSealIdentity(opts: {
  vaultId: string;
  domain: SealDomain;
  keyVersion?: number;
}): SealIdentity {
  if (opts.domain !== DOMAIN_VAULT && opts.domain !== DOMAIN_MEMORY) {
    throw new Error('Seal domain must be DOMAIN_VAULT or DOMAIN_MEMORY.');
  }
  const vaultBytes = hexToBytes(normalizeSuiAddress(opts.vaultId));
  if (vaultBytes.length !== 32) throw new Error('vaultId must be a 32-byte Sui object ID.');
  const keyVersion = opts.keyVersion ?? 0;
  if (keyVersion < 0 || keyVersion > 0xffff) throw new Error('keyVersion must fit in u16.');
  const bytes = new Uint8Array(IDENTITY_LENGTH);
  bytes.set(vaultBytes, 0);
  bytes[32] = opts.domain;
  bytes[33] = 0;
  bytes[34] = keyVersion & 0xff;
  bytes[35] = (keyVersion >> 8) & 0xff;
  return {
    bytes,
    hex: bytesToHex(bytes),
    vaultId: normalizeSuiAddress(opts.vaultId),
    domain: opts.domain,
    keyVersion,
  };
}

export function parseSealIdentity(id: Uint8Array | string): SealIdentity {
  const bytes = typeof id === 'string' ? hexToBytes(id) : id;
  if (bytes.length !== IDENTITY_LENGTH) {
    throw new Error(`Seal identity must be ${IDENTITY_LENGTH} bytes.`);
  }
  const domain = bytes[32] as SealDomain;
  if (domain !== DOMAIN_VAULT && domain !== DOMAIN_MEMORY) {
    throw new Error('Unknown Seal identity domain.');
  }
  const keyVersion = bytes[34] | (bytes[35] << 8);
  const vaultId = bytesToHex(bytes.slice(0, 32), true);
  return { bytes: new Uint8Array(bytes), hex: bytesToHex(bytes), vaultId, domain, keyVersion };
}

export function getVaultPackageIds(): { original?: string; latest?: string } {
  const original = envString('VITE_VAULT_PACKAGE_ID');
  const latest = envString('VITE_VAULT_PACKAGE_LATEST') ?? original;
  return { original, latest };
}

export function getSealClient(network: SuiNetwork): SealClient {
  return new SealClient({
    suiClient: getSuiGrpcClient(network) as never,
    serverConfigs: [...sealServers(network)],
    verifyKeyServers: false,
  });
}

export async function encryptVaultBytes(opts: {
  network: SuiNetwork;
  packageId: string;
  vaultId: string;
  domain: SealDomain;
  keyVersion?: number;
  data: Uint8Array;
}): Promise<{ encryptedObject: Uint8Array; identity: SealIdentity }> {
  const identity = buildSealIdentity({
    vaultId: opts.vaultId,
    domain: opts.domain,
    keyVersion: opts.keyVersion,
  });
  const client = getSealClient(opts.network);
  const { encryptedObject } = await client.encrypt({
    threshold: SEAL_THRESHOLD,
    packageId: opts.packageId,
    id: identity.hex,
    data: opts.data,
  });
  return { encryptedObject, identity };
}

export function buildSealApproveOwnerKind(opts: {
  publishedAt: string;
  vaultId: string;
  identity: SealIdentity;
}): Transaction {
  const tx = new Transaction();
  tx.moveCall({
    target: `${opts.publishedAt}::vault::seal_approve_owner`,
    arguments: [
      tx.pure.vector('u8', Array.from(opts.identity.bytes)),
      tx.sharedObjectRef({ objectId: opts.vaultId, initialSharedVersion: 1, mutable: false }),
    ],
  });
  return tx;
}

export function buildSealApproveAgentKind(opts: {
  publishedAt: string;
  vaultId: string;
  agentCapId: string;
  identity: SealIdentity;
}): Transaction {
  const tx = new Transaction();
  tx.moveCall({
    target: `${opts.publishedAt}::vault::seal_approve_agent`,
    arguments: [
      tx.pure.vector('u8', Array.from(opts.identity.bytes)),
      tx.sharedObjectRef({ objectId: opts.vaultId, initialSharedVersion: 1, mutable: false }),
      tx.sharedObjectRef({ objectId: opts.agentCapId, initialSharedVersion: 1, mutable: false }),
      tx.object('0x6'),
    ],
  });
  return tx;
}

export async function decryptVaultBytes(opts: {
  network: SuiNetwork;
  encryptedObject: Uint8Array;
  txBytes: Uint8Array;
  sessionKey: SessionKey;
}): Promise<Uint8Array> {
  const client = getSealClient(opts.network);
  return client.decrypt({
    data: opts.encryptedObject,
    sessionKey: opts.sessionKey,
    txBytes: opts.txBytes,
  });
}

export async function createVaultSessionKey(opts: {
  network: SuiNetwork;
  address: string;
  originalPackageId: string;
  signPersonalMessage: (message: Uint8Array) => Promise<{ signature: string }>;
  exported?: ExportedSessionKey | null;
}): Promise<SessionKey> {
  const suiClient = getSuiGrpcClient(opts.network) as never;
  if (opts.exported) {
    try {
      const restored = SessionKey.import(opts.exported, suiClient);
      if (!restored.isExpired() && restored.getAddress() === opts.address) return restored;
    } catch {
      /* mint a fresh key */
    }
  }
  const fresh = await SessionKey.create({
    address: opts.address,
    packageId: opts.originalPackageId,
    ttlMin: SESSION_KEY_TTL_MIN,
    suiClient,
  });
  const { signature } = await opts.signPersonalMessage(fresh.getPersonalMessage());
  await fresh.setPersonalMessageSignature(signature);
  return fresh;
}

export { SessionKey };
export type { ExportedSessionKey };
