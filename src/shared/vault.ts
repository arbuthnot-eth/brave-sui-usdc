/**
 * PersonalVault PTB builders and local vault/agent state helpers.
 * USDC spending caps are issued with official `sui::allowance` and
 * revoked together with the AgentCap.
 */
import { Transaction } from '@mysten/sui/transactions';
import { USDC_TYPES, envString, type SuiNetwork } from './config';
import type { SealDomain, SealIdentity } from './seal';

export const CLOCK_ID = '0x6';
export const KIND_FILE = 0;
export const KIND_MEMORY = 1;

export function usdcBalanceType(network: SuiNetwork): string {
  return `0x2::balance::Balance<${USDC_TYPES[network]}>`;
}

export function getVaultPackageIds(): { original?: string; latest?: string } {
  const original = envString('VITE_VAULT_PACKAGE_ID');
  const latest = envString('VITE_VAULT_PACKAGE_LATEST') ?? original;
  return { original, latest };
}

export function vaultTarget(publishedAt: string, fn: string): `${string}::vault::${string}` {
  return `${publishedAt}::vault::${fn}`;
}

export interface VaultRef {
  vaultId: string;
  ownerCapId: string;
  initialSharedVersion?: number;
}

function shared(tx: Transaction, id: string, mutable: boolean, initialSharedVersion = 1) {
  return tx.sharedObjectRef({ objectId: id, initialSharedVersion, mutable });
}

export function buildCreateVault(publishedAt: string): Transaction {
  const tx = new Transaction();
  tx.moveCall({
    target: vaultTarget(publishedAt, 'create_vault'),
    arguments: [tx.object(CLOCK_ID)],
  });
  return tx;
}

export interface RegisterBlobArgs {
  publishedAt: string;
  vaultId: string;
  ownerCapId?: string;
  agentCapId?: string;
  walrusBlobId: string | Uint8Array;
  walrusObjectId?: string;
  sealId: SealIdentity | Uint8Array;
  contentType: string;
  sizeBytes: number;
  kind: typeof KIND_FILE | typeof KIND_MEMORY;
  prevBlobId?: string;
  initialSharedVersion?: number;
}

function asBytes(value: string | Uint8Array): number[] {
  if (typeof value !== 'string') return Array.from(value);
  return Array.from(new TextEncoder().encode(value));
}

function sealBytes(id: SealIdentity | Uint8Array): number[] {
  if (id instanceof Uint8Array) return Array.from(id);
  return Array.from(id.bytes);
}

export function buildRegisterBlob(args: RegisterBlobArgs): Transaction {
  const tx = new Transaction();
  const asAgent = Boolean(args.agentCapId) && !args.ownerCapId;
  const fn = asAgent ? 'register_blob_as_agent' : 'register_blob';
  const authority = asAgent
    ? shared(tx, args.agentCapId!, false, args.initialSharedVersion)
    : tx.object(args.ownerCapId!);
  const callArgs = [
    shared(tx, args.vaultId, true, args.initialSharedVersion),
    authority,
    tx.pure.vector('u8', asBytes(args.walrusBlobId)),
    tx.pure.option('id', args.walrusObjectId ?? null),
    tx.pure.vector('u8', sealBytes(args.sealId)),
    tx.pure.string(args.contentType),
    tx.pure.u64(args.sizeBytes),
    tx.pure.u8(args.kind),
    tx.pure.option('vector<u8>', args.prevBlobId ? asBytes(args.prevBlobId) : null),
    tx.object(CLOCK_ID),
  ];
  tx.moveCall({ target: vaultTarget(args.publishedAt, fn), arguments: callArgs });
  return tx;
}

export function buildSetMemoryHead(args: {
  publishedAt: string;
  vaultId: string;
  ownerCapId?: string;
  agentCapId?: string;
  latestBlobId: string | Uint8Array;
  latestObjectId?: string;
  contentHash: Uint8Array | string;
  initialSharedVersion?: number;
}): Transaction {
  const tx = new Transaction();
  const asAgent = Boolean(args.agentCapId) && !args.ownerCapId;
  const fn = asAgent ? 'set_memory_head_as_agent' : 'set_memory_head';
  const authority = asAgent
    ? shared(tx, args.agentCapId!, false, args.initialSharedVersion)
    : tx.object(args.ownerCapId!);
  const hash = typeof args.contentHash === 'string'
    ? asBytes(args.contentHash)
    : Array.from(args.contentHash);
  const callArgs = [
    shared(tx, args.vaultId, true, args.initialSharedVersion),
    authority,
    tx.pure.vector('u8', asBytes(args.latestBlobId)),
    tx.pure.option('id', args.latestObjectId ?? null),
    tx.pure.vector('u8', hash),
  ];
  if (asAgent) callArgs.push(tx.object(CLOCK_ID));
  tx.moveCall({ target: vaultTarget(args.publishedAt, fn), arguments: callArgs });
  return tx;
}

export function buildMintAgent(args: {
  publishedAt: string;
  vaultId: string;
  ownerCapId: string;
  agentAddress: string;
  scopes: number;
  expiresMs: number;
  usdcAllowanceId?: string;
  label: string;
  initialSharedVersion?: number;
}): Transaction {
  const tx = new Transaction();
  tx.moveCall({
    target: vaultTarget(args.publishedAt, 'mint_agent'),
    arguments: [
      shared(tx, args.vaultId, true, args.initialSharedVersion),
      tx.object(args.ownerCapId),
      tx.pure.address(args.agentAddress),
      tx.pure.u64(args.scopes),
      tx.pure.u64(args.expiresMs),
      tx.pure.option('id', args.usdcAllowanceId ?? null),
      tx.pure.string(args.label),
      tx.object(CLOCK_ID),
    ],
  });
  return tx;
}

export function buildIssueUsdcAllowance(args: {
  network: SuiNetwork;
  spender: string;
  lifetimeCapUnits: bigint;
  expirationMs: number;
  name?: string;
}): Transaction {
  const tx = new Transaction();
  tx.moveCall({
    target: '0x2::allowance::new',
    typeArguments: [usdcBalanceType(args.network)],
    arguments: [
      tx.pure.string(args.name ?? 'Personal vault agent'),
      tx.pure.address(args.spender),
      tx.pure.option('u256', args.lifetimeCapUnits),
      tx.pure.option('u64', null),
      tx.pure.option('u64', args.expirationMs),
      tx.pure.option('u64', null), // no rate limit — lifetime + expiry satisfy the module rules
    ],
  });
  return tx;
}

export function buildRevokeUsdcAllowance(args: {
  network: SuiNetwork;
  allowanceCapId: string;
  allowanceId: string;
}): Transaction {
  const tx = new Transaction();
  tx.moveCall({
    target: '0x2::allowance::revoke',
    typeArguments: [usdcBalanceType(args.network)],
    arguments: [tx.object(args.allowanceCapId), tx.object(args.allowanceId)],
  });
  return tx;
}

export function buildRevokeAgent(args: {
  publishedAt: string;
  vaultId: string;
  ownerCapId: string;
  agentCapId: string;
  initialSharedVersion?: number;
}): Transaction {
  const tx = new Transaction();
  tx.moveCall({
    target: vaultTarget(args.publishedAt, 'revoke_agent'),
    arguments: [
      shared(tx, args.vaultId, true, args.initialSharedVersion),
      tx.object(args.ownerCapId),
      shared(tx, args.agentCapId, true, args.initialSharedVersion),
    ],
  });
  return tx;
}

/** Combined revoke: AgentCap first, official AllowanceCap second when present. */
export function buildRevokeAgentAndAllowance(args: {
  publishedAt: string;
  vaultId: string;
  ownerCapId: string;
  agentCapId: string;
  network: SuiNetwork;
  allowanceCapId?: string;
  allowanceId?: string;
  initialSharedVersion?: number;
}): Transaction {
  const tx = buildRevokeAgent(args);
  if (args.allowanceCapId && args.allowanceId) {
    tx.moveCall({
      target: '0x2::allowance::revoke',
      typeArguments: [usdcBalanceType(args.network)],
      arguments: [tx.object(args.allowanceCapId), tx.object(args.allowanceId)],
    });
  }
  return tx;
}

export function buildSetAgentAllowance(args: {
  publishedAt: string;
  vaultId: string;
  ownerCapId: string;
  agentCapId: string;
  usdcAllowanceId?: string;
  initialSharedVersion?: number;
}): Transaction {
  const tx = new Transaction();
  tx.moveCall({
    target: vaultTarget(args.publishedAt, 'set_agent_allowance'),
    arguments: [
      shared(tx, args.vaultId, false, args.initialSharedVersion),
      tx.object(args.ownerCapId),
      shared(tx, args.agentCapId, true, args.initialSharedVersion),
      tx.pure.option('id', args.usdcAllowanceId ?? null),
    ],
  });
  return tx;
}

export function buildBumpKeyVersion(args: {
  publishedAt: string;
  vaultId: string;
  ownerCapId: string;
  initialSharedVersion?: number;
}): Transaction {
  const tx = new Transaction();
  tx.moveCall({
    target: vaultTarget(args.publishedAt, 'bump_key_version'),
    arguments: [
      shared(tx, args.vaultId, true, args.initialSharedVersion),
      tx.object(args.ownerCapId),
    ],
  });
  return tx;
}

export function inspectMoveCalls(tx: Transaction): Array<{ target: string; typeArguments: string[] }> {
  const data = tx.getData() as {
    commands?: Array<{
      $kind?: string;
      MoveCall?: { package?: string; module?: string; function?: string; typeArguments?: string[] };
    }>;
  };
  const out: Array<{ target: string; typeArguments: string[] }> = [];
  for (const cmd of data.commands ?? []) {
    const call = cmd.MoveCall;
    if (!call?.package || !call.module || !call.function) continue;
    out.push({
      target: `${call.package}::${call.module}::${call.function}`,
      typeArguments: call.typeArguments ?? [],
    });
  }
  return out;
}

export function domainForKind(kind: typeof KIND_FILE | typeof KIND_MEMORY): SealDomain {
  return kind === KIND_MEMORY ? 1 : 0;
}

export interface StoredBlobRecord {
  id: string;
  name: string;
  walrusBlobId: string;
  walrusObjectId?: string;
  sealIdHex: string;
  contentType: string;
  sizeBytes: number;
  kind: typeof KIND_FILE | typeof KIND_MEMORY;
  createdMs: number;
  domain: SealDomain;
}

export interface StoredAgentRecord {
  agentCapId: string;
  agentAddress: string;
  scopes: number;
  expiresMs: number;
  revoked: boolean;
  label: string;
  usdcCapUnits?: string;
  allowanceId?: string;
  allowanceCapId?: string;
  registeredWithRunner?: boolean;
}

export interface StoredVaultState {
  vaultId: string;
  ownerCapId?: string;
  owner: string;
  network: SuiNetwork;
  keyVersion: number;
  createdMs: number;
  onChain: boolean;
  blobs: StoredBlobRecord[];
  memory: { latestBlobId?: string; version: number; contentHash?: string };
  agents: StoredAgentRecord[];
}

export function emptyVaultState(owner: string, network: SuiNetwork, now = Date.now()): StoredVaultState {
  const vaultId = `local:${crypto.randomUUID?.() ?? `${now.toString(16)}-${Math.random().toString(16).slice(2)}`}`;
  return {
    vaultId,
    owner,
    network,
    keyVersion: 0,
    createdMs: now,
    onChain: false,
    blobs: [],
    memory: { version: 0 },
    agents: [],
  };
}
