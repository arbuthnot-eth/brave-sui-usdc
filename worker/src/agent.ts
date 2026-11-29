/**
 * Strawman agent runner. Stores ONLY the disposable Ed25519 secret plus
 * AgentCap metadata — never a WaaP or Ika root key.
 */
import { sha256 } from '@noble/hashes/sha2.js';
import {
  AgentPolicyError,
  assertAgentAllowed,
  type AgentPolicy,
  type AgentTask,
} from '../../src/shared/strawman';

export interface RegisteredAgent extends AgentPolicy {
  secretKey: string;
  label?: string;
  owner?: string;
}

export interface MemoryEntry {
  text: string;
  contentHash: string;
  at: number;
  task: AgentTask;
}

/** In-memory session store. Lost on isolate restart; never logs secrets. */
export const agentStore = new Map<string, RegisteredAgent>();

export function resetAgentStore(): void {
  agentStore.clear();
}

export function registerAgent(input: {
  secretKey: string;
  agentCapId: string;
  vaultId: string;
  agentAddress: string;
  scopes: number;
  expiresMs: number;
  label?: string;
  owner?: string;
}): { ok: true; agentCapId: string; agentAddress: string } {
  if (!input.secretKey || !input.agentCapId || !input.vaultId || !input.agentAddress) {
    throw new Error('Missing strawman registration fields.');
  }
  if (input.secretKey.length < 32) throw new Error('Strawman secret is malformed.');
  agentStore.set(input.agentCapId, {
    secretKey: input.secretKey,
    agentCapId: input.agentCapId,
    vaultId: input.vaultId,
    agentAddress: input.agentAddress,
    scopes: input.scopes,
    expiresMs: input.expiresMs,
    revoked: false,
    label: input.label,
    owner: input.owner,
  });
  return { ok: true, agentCapId: input.agentCapId, agentAddress: input.agentAddress };
}

export function revokeAgent(agentCapId: string): { ok: true; deleted: boolean } {
  const existing = agentStore.get(agentCapId);
  if (!existing) return { ok: true, deleted: false };
  // Wipe the secret first, then drop the record.
  existing.secretKey = '';
  existing.revoked = true;
  agentStore.delete(agentCapId);
  return { ok: true, deleted: true };
}

export function getAgentPolicy(agentCapId: string): AgentPolicy | undefined {
  const row = agentStore.get(agentCapId);
  if (!row) return undefined;
  const { secretKey: _secret, ...policy } = row;
  return policy;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function hashMemoryText(text: string): string {
  return bytesToHex(sha256(new TextEncoder().encode(text)));
}

export function runAgentTask(input: {
  agentCapId: string;
  task: AgentTask;
  note?: string;
  vaultRecordText?: string;
  sourceDomain?: 'vault' | 'memory';
  now?: number;
}): { result: string; memoryEntry: MemoryEntry; policy: AgentPolicy } {
  const row = agentStore.get(input.agentCapId);
  if (!row) throw new AgentPolicyError('agent', 'Unknown strawman agent.');
  const policy = getAgentPolicy(input.agentCapId)!;
  assertAgentAllowed(policy, {
    task: input.task,
    now: input.now,
    vaultId: row.vaultId,
    sourceDomain: input.sourceDomain,
  });

  let result: string;
  if (input.task === 'append_note') {
    const note = (input.note ?? '').trim();
    if (!note) throw new Error('Nothing to append.');
    result = note;
  } else if (input.task === 'summarize') {
    const source = (input.vaultRecordText ?? input.note ?? '').trim();
    if (!source) throw new Error('Nothing to summarize.');
    const clipped = source.length > 280 ? `${source.slice(0, 277)}…` : source;
    result = `Summary: ${clipped}`;
  } else if (input.task === 'read_memory') {
    result = input.note ?? '';
  } else {
    throw new Error('Unsupported agent task.');
  }

  const memoryEntry: MemoryEntry = {
    text: result,
    contentHash: hashMemoryText(result),
    at: input.now ?? Date.now(),
    task: input.task,
  };
  return { result, memoryEntry, policy };
}

export function publicAgentView(agentCapId: string): Omit<RegisteredAgent, 'secretKey'> | undefined {
  const row = agentStore.get(agentCapId);
  if (!row) return undefined;
  const { secretKey: _secret, ...rest } = row;
  return rest;
}
