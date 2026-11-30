/**
 * Strawman agent runner. Stores ONLY the disposable Ed25519 secret plus
 * AgentCap metadata — never a WaaP, passkey, or Ika root key.
 *
 * Production uses the AGENT_STORE KV namespace (optional AES-GCM when
 * AGENT_STORE_KEY is set). Unit tests and local runs without the binding
 * fall back to an in-memory Map.
 */
import { sha256 } from '@noble/hashes/sha2.js';
import { base64ToBytes, bytesToBase64 } from '../../src/shared/encoding';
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

export interface AgentStoreEnv {
  AGENT_STORE?: KVNamespace;
  AGENT_STORE_KEY?: string;
}

export const AGENT_KV_PREFIX = 'agent:';
export const AGENT_ENC_PREFIX = 'v1:';

/** In-memory fallback. Lost on isolate restart; never logs secrets. */
export const agentStore = new Map<string, RegisteredAgent>();

export function agentStoreMode(env?: AgentStoreEnv | null): 'kv' | 'memory' {
  return env?.AGENT_STORE ? 'kv' : 'memory';
}

export function agentKvKey(agentCapId: string): string {
  if (!agentCapId) throw new Error('Missing agentCapId.');
  return `${AGENT_KV_PREFIX}${agentCapId}`;
}

/**
 * KV expiration is a UNIX timestamp in seconds and must be ≥ 60s in the
 * future. Policy still enforces the exact expiresMs on read.
 */
export function kvExpirationOptions(expiresMs: number, now = Date.now()): { expiration: number } {
  const expSec = Math.floor(expiresMs / 1000);
  const minSec = Math.floor(now / 1000) + 60;
  return { expiration: Math.max(expSec, minSec) };
}

export function resetAgentStore(): void {
  agentStore.clear();
}

type MemoryKvRow = { value: string; expiration?: number };

export interface MemoryKv {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expiration?: number; expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
  inspect(key: string): MemoryKvRow | undefined;
  forceExpire(key: string): void;
}

/** Minimal KV stub for unit tests (honors expiration). */
export function createMemoryKv(): MemoryKv {
  const map = new Map<string, MemoryKvRow>();
  const expired = (row: MemoryKvRow, key: string): boolean => {
    if (row.expiration != null && Math.floor(Date.now() / 1000) >= row.expiration) {
      map.delete(key);
      return true;
    }
    return false;
  };
  return {
    async get(key) {
      const row = map.get(key);
      if (!row || expired(row, key)) return null;
      return row.value;
    },
    async put(key, value, options) {
      let expiration = options?.expiration;
      if (options?.expirationTtl != null) {
        expiration = Math.floor(Date.now() / 1000) + options.expirationTtl;
      }
      map.set(key, { value: String(value), expiration });
    },
    async delete(key) {
      map.delete(key);
    },
    inspect(key) {
      return map.get(key);
    },
    forceExpire(key) {
      const row = map.get(key);
      if (row) row.expiration = Math.floor(Date.now() / 1000) - 1;
    },
  };
}

async function aesKey(secret: string): Promise<CryptoKey> {
  const raw = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret));
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

export async function encryptAgentRecord(plaintext: string, secret: string): Promise<string> {
  const key = await aesKey(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(plaintext)));
  const packed = new Uint8Array(iv.length + cipher.length);
  packed.set(iv, 0);
  packed.set(cipher, iv.length);
  return AGENT_ENC_PREFIX + bytesToBase64(packed);
}

export async function decryptAgentRecord(stored: string, secret?: string): Promise<string> {
  if (!stored.startsWith(AGENT_ENC_PREFIX)) return stored;
  if (!secret) throw new Error('AGENT_STORE_KEY is required to read an encrypted agent record.');
  const packed = base64ToBytes(stored.slice(AGENT_ENC_PREFIX.length));
  if (packed.length < 13) throw new Error('Encrypted agent record is malformed.');
  const iv = packed.slice(0, 12);
  const cipher = packed.slice(12);
  const key = await aesKey(secret);
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, cipher);
  return new TextDecoder().decode(plain);
}

function parseAgent(raw: string): RegisteredAgent {
  const rec = JSON.parse(raw) as RegisteredAgent;
  if (!rec?.agentCapId || !rec.secretKey || !rec.agentAddress || !rec.vaultId) {
    throw new Error('Stored strawman record is malformed.');
  }
  return rec;
}

async function encodeRecord(agent: RegisteredAgent, secret?: string): Promise<string> {
  const plaintext = JSON.stringify(agent);
  return secret ? encryptAgentRecord(plaintext, secret) : plaintext;
}

async function readAgent(agentCapId: string, env?: AgentStoreEnv): Promise<RegisteredAgent | undefined> {
  if (env?.AGENT_STORE) {
    const stored = await env.AGENT_STORE.get(agentKvKey(agentCapId));
    if (!stored) return undefined;
    return parseAgent(await decryptAgentRecord(stored, env.AGENT_STORE_KEY));
  }
  return agentStore.get(agentCapId);
}

async function writeAgent(agent: RegisteredAgent, env?: AgentStoreEnv): Promise<void> {
  if (env?.AGENT_STORE) {
    const value = await encodeRecord(agent, env.AGENT_STORE_KEY);
    await env.AGENT_STORE.put(agentKvKey(agent.agentCapId), value, kvExpirationOptions(agent.expiresMs));
    return;
  }
  agentStore.set(agent.agentCapId, agent);
}

export async function registerAgent(input: {
  secretKey: string;
  agentCapId: string;
  vaultId: string;
  agentAddress: string;
  scopes: number;
  expiresMs: number;
  label?: string;
  owner?: string;
}, env?: AgentStoreEnv): Promise<{ ok: true; agentCapId: string; agentAddress: string }> {
  if (!input.secretKey || !input.agentCapId || !input.vaultId || !input.agentAddress) {
    throw new Error('Missing strawman registration fields.');
  }
  if (input.secretKey.length < 32) throw new Error('Strawman secret is malformed.');
  const agent: RegisteredAgent = {
    secretKey: input.secretKey,
    agentCapId: input.agentCapId,
    vaultId: input.vaultId,
    agentAddress: input.agentAddress,
    scopes: input.scopes,
    expiresMs: input.expiresMs,
    revoked: false,
    label: input.label,
    owner: input.owner,
  };
  await writeAgent(agent, env);
  return { ok: true, agentCapId: input.agentCapId, agentAddress: input.agentAddress };
}

export async function revokeAgent(agentCapId: string, env?: AgentStoreEnv): Promise<{ ok: true; deleted: boolean }> {
  if (env?.AGENT_STORE) {
    const key = agentKvKey(agentCapId);
    const existing = await env.AGENT_STORE.get(key);
    if (!existing) return { ok: true, deleted: false };
    await env.AGENT_STORE.delete(key);
    return { ok: true, deleted: true };
  }
  const existing = agentStore.get(agentCapId);
  if (!existing) return { ok: true, deleted: false };
  existing.secretKey = '';
  existing.revoked = true;
  agentStore.delete(agentCapId);
  return { ok: true, deleted: true };
}

export async function getAgentPolicy(agentCapId: string, env?: AgentStoreEnv): Promise<AgentPolicy | undefined> {
  const row = await readAgent(agentCapId, env);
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

export async function runAgentTask(input: {
  agentCapId: string;
  task: AgentTask;
  note?: string;
  vaultRecordText?: string;
  sourceDomain?: 'vault' | 'memory';
  now?: number;
}, env?: AgentStoreEnv): Promise<{ result: string; memoryEntry: MemoryEntry; policy: AgentPolicy }> {
  const row = await readAgent(input.agentCapId, env);
  if (!row) throw new AgentPolicyError('agent', 'Unknown strawman agent.');
  const { secretKey: _secret, ...policy } = row;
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

export async function publicAgentView(agentCapId: string, env?: AgentStoreEnv): Promise<Omit<RegisteredAgent, 'secretKey'> | undefined> {
  const row = await readAgent(agentCapId, env);
  if (!row) return undefined;
  const { secretKey: _secret, ...rest } = row;
  return rest;
}
