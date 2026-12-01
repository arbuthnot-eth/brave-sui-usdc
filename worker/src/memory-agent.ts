/**
 * Brave Shield memory agent: HTTP + MCP surface for per-user threat memory.
 *
 * Scope policy (existing AgentCap bits):
 *   remember -> APPEND_MEMORY
 *   recall / list -> READ_MEMORY
 *   forget -> WRITE_STORAGE (index-only; Walrus blobs are not deleted)
 *
 * Never auto-signs. Testnet Walrus only unless Brandon explicitly allows
 * mainnet. MemWal (hosted relayer) stays opt-in and inactive until
 * MEMWAL_ACCOUNT_ID + MEMWAL_PRIVATE_KEY are provided.
 */
import { APPEND_MEMORY, READ_MEMORY, WRITE_STORAGE, hasScope } from '../../src/shared/strawman';
import { getAgentPolicy } from './agent';
import {
  createInMemoryMemoryStore,
  createWalrusMemoryStore,
  memoryEncryptionKey,
  normalizeNamespace,
  normalizeOwner,
  resetMemoryStore,
  type MemoryStore,
  type MemoryStoreError,
  type ShieldMemory,
} from './memory-store';
import { createWalrusClient, mainnetWritesAllowed, parseWalrusNetwork, type WalrusClient } from './walrus-client';

export const MEMWAL_ENDPOINTS = {
  testnet: {
    accounts: 'https://dev.memwal.ai',
    relayer: 'https://relayer.dev.memwal.ai',
  },
  mainnet: {
    accounts: 'https://memory.walrus.xyz',
    relayer: 'https://relayer.memory.walrus.xyz',
  },
} as const;

export interface MemWalEnv {
  MEMWAL_ACCOUNT_ID?: string;
  MEMWAL_PRIVATE_KEY?: string;
  MEMWAL_SERVER_URL?: string;
  MEMWAL_NAMESPACE?: string;
  MEMWAL_NETWORK?: string;
}

export type MemoryBackend = 'memory' | 'walrus-http' | 'memwal';

export interface MemoryAgentEnv {
  AGENT_STORE?: KVNamespace;
  AGENT_STORE_KEY?: string;
  MEMORY_ENCRYPTION_KEY?: string;
  WALRUS_NETWORK?: string;
  WALRUS_PUBLISHER_URL?: string;
  WALRUS_AGGREGATOR_URL?: string;
  WALRUS_ALLOW_MAINNET?: string;
  MEMWAL_ACCOUNT_ID?: string;
  MEMWAL_PRIVATE_KEY?: string;
  MEMWAL_SERVER_URL?: string;
  MEMWAL_NAMESPACE?: string;
  MEMWAL_NETWORK?: string;
}

export class MemoryAgentError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = 'MemoryAgentError';
    this.status = status;
  }
}

let injectedStore: MemoryStore | undefined;
let injectedWalrus: WalrusClient | undefined;

export function setMemoryAgentStoreForTests(store?: MemoryStore, walrus?: WalrusClient): void {
  injectedStore = store;
  injectedWalrus = walrus;
}

export function resetMemoryAgent(): void {
  injectedStore = undefined;
  injectedWalrus = undefined;
  resetMemoryStore();
}

export function memwalStatus(env?: MemWalEnv | null): {
  configured: boolean;
  ready: boolean;
  network: 'testnet' | 'mainnet';
  accountId?: string;
  serverUrl: string;
  accountsUrl: string;
  reason?: string;
} {
  const network = (env?.MEMWAL_NETWORK || 'testnet').toLowerCase() === 'mainnet' ? 'mainnet' : 'testnet';
  const endpoints = MEMWAL_ENDPOINTS[network];
  const accountId = env?.MEMWAL_ACCOUNT_ID?.trim();
  const key = env?.MEMWAL_PRIVATE_KEY?.trim();
  const serverUrl = (env?.MEMWAL_SERVER_URL || endpoints.relayer).replace(/\/+$/, '');
  if (network === 'mainnet') {
    return {
      configured: Boolean(accountId || key),
      ready: false,
      network,
      serverUrl,
      accountsUrl: endpoints.accounts,
      reason: 'Mainnet MemWal is disabled until explicitly approved. Create a testnet account at https://dev.memwal.ai first.',
    };
  }
  if (!accountId || !key) {
    return {
      configured: false,
      ready: false,
      network,
      serverUrl,
      accountsUrl: endpoints.accounts,
      reason: 'MemWal needs MEMWAL_ACCOUNT_ID and MEMWAL_PRIVATE_KEY from https://dev.memwal.ai. The relayer spends testnet WAL/SUI; this Worker will not create an account or hold a funded wallet on its own.',
    };
  }
  return {
    configured: true,
    ready: false,
    network,
    accountId,
    serverUrl,
    accountsUrl: endpoints.accounts,
    reason: 'Credentials are present, but the @mysten-incubation/memwal relayer is not wired in this slice. Confirm testnet-only use, then the next change can call remember/recall through the hosted relayer.',
  };
}

export function memoryBackendMode(env?: MemoryAgentEnv | null): MemoryBackend {
  if (injectedStore && !injectedWalrus) return 'memory';
  if (memoryEncryptionKey(env) && (env?.WALRUS_PUBLISHER_URL || parseWalrusNetwork(env?.WALRUS_NETWORK) === 'testnet')) {
    return 'walrus-http';
  }
  return 'memory';
}

export function getMemoryStore(env?: MemoryAgentEnv | null): MemoryStore {
  if (injectedStore) return injectedStore;
  const secret = memoryEncryptionKey(env);
  if (!secret) return createInMemoryMemoryStore();
  const walrus = injectedWalrus ?? createWalrusClient(env);
  return createWalrusMemoryStore({ env, walrus });
}

export interface MemoryPrincipal {
  agentCapId: string;
  owner: string;
  scopes: number;
}

export function parseMemoryAgentToken(request: Request): string | undefined {
  const header = request.headers.get('X-Agent-Cap') ?? request.headers.get('x-agent-cap');
  if (header?.trim()) return header.trim();
  const auth = request.headers.get('Authorization') ?? request.headers.get('authorization');
  if (!auth) return undefined;
  const match = auth.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || undefined;
}

export async function authorizeMemory(
  request: Request,
  env: MemoryAgentEnv | undefined,
  needed: number,
): Promise<MemoryPrincipal> {
  const presented = parseMemoryAgentToken(request);
  if (!presented) {
    throw new MemoryAgentError('Memory tools require X-Agent-Cap or Authorization: Bearer <AgentCap>.', 401);
  }
  const policy = await getAgentPolicy(presented, env);
  if (!policy) throw new MemoryAgentError('Unknown or unregistered AgentCap.', 401);
  if (policy.revoked) throw new MemoryAgentError('AgentCap has been revoked.', 403);
  if (policy.expiresMs <= Date.now()) throw new MemoryAgentError('AgentCap has expired.', 403);
  if (!hasScope(policy.scopes, needed)) {
    const name = needed === APPEND_MEMORY ? 'APPEND_MEMORY' : needed === READ_MEMORY ? 'READ_MEMORY' : 'WRITE_STORAGE';
    throw new MemoryAgentError(`This agent is missing the ${name} scope.`, 403);
  }
  const owner = policy.vaultId || policy.agentCapId;
  return { agentCapId: policy.agentCapId, owner, scopes: policy.scopes };
}

export function memoryStatusPayload(env?: MemoryAgentEnv | null): Record<string, unknown> {
  const network = parseWalrusNetwork(env?.WALRUS_NETWORK);
  const memwal = memwalStatus(env);
  const backend = memoryBackendMode(env);
  return {
    ok: true,
    feature: 'walrus-memory-agent',
    backend,
    network,
    encryption: Boolean(memoryEncryptionKey(env)),
    mainnetWrites: mainnetWritesAllowed(env),
    autoSign: false,
    durableIndex: env?.AGENT_STORE ? 'kv' : 'memory',
    kinds: ['flagged_address', 'poisoning_attempt', 'homoglyph_ens', 'allowlist', 'note'],
    tools: ['memory_remember', 'memory_recall', 'memory_forget'],
    memwal: {
      configured: memwal.configured,
      ready: memwal.ready,
      network: memwal.network,
      serverUrl: memwal.serverUrl,
      accountsUrl: memwal.accountsUrl,
      reason: memwal.reason,
    },
    note: 'Walrus blobs are public; memories are AES-GCM envelopes (SHM1). Seal-encrypted MemWal blobs are the intended upgrade once a testnet account is approved. forget() drops the private index row only; it does not delete the blob or auto-sign a Sui transaction.',
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function tagsOf(value: unknown): string[] | undefined {
  if (Array.isArray(value)) return value.map((v) => String(v));
  if (typeof value === 'string' && value.trim()) return value.split(',').map((v) => v.trim());
  return undefined;
}

export async function callMemoryTool(
  name: 'memory_remember' | 'memory_recall' | 'memory_forget',
  args: Record<string, unknown>,
  request: Request,
  env?: MemoryAgentEnv | null,
): Promise<Record<string, unknown>> {
  const store = getMemoryStore(env ?? undefined);
  if (name === 'memory_remember') {
    const principal = await authorizeMemory(request, env ?? undefined, APPEND_MEMORY);
    const memory = await store.remember({
      owner: principal.owner,
      namespace: str(args.namespace),
      kind: str(args.kind),
      text: str(args.text) ?? '',
      tags: tagsOf(args.tags),
      subject: str(args.subject),
    });
    return {
      ok: true,
      summary: summarizeRemember(memory),
      memory: publicMemory(memory),
      autoSign: false,
    };
  }
  if (name === 'memory_recall') {
    const principal = await authorizeMemory(request, env ?? undefined, READ_MEMORY);
    const results = await store.recall({
      owner: principal.owner,
      namespace: str(args.namespace),
      query: str(args.query) ?? str(args.text),
      kind: str(args.kind),
      subject: str(args.subject),
      tags: tagsOf(args.tags),
      limit: typeof args.limit === 'number' ? args.limit : Number(args.limit || 10),
    });
    return {
      ok: true,
      summary: results.length === 0
        ? 'No matching shield memories.'
        : `Recalled ${results.length} shield memor${results.length === 1 ? 'y' : 'ies'}.`,
      results: results.map(publicMemory),
      autoSign: false,
    };
  }
  const principal = await authorizeMemory(request, env ?? undefined, WRITE_STORAGE);
  const result = await store.forget({
    owner: principal.owner,
    namespace: str(args.namespace),
    id: str(args.id) ?? str(args.memoryId),
    subject: str(args.subject),
    query: str(args.query) ?? str(args.text),
    kind: str(args.kind),
  });
  return {
    ok: true,
    summary: result.forgotten === 0
      ? 'No memories matched the forget request. Walrus blobs were not modified.'
      : `Forgot ${result.forgotten} index entr${result.forgotten === 1 ? 'y' : 'ies'}. Walrus blobs were not deleted.`,
    ...result,
    autoSign: false,
  };
}

export async function handleMemoryRoutes(
  request: Request,
  env: MemoryAgentEnv,
  cors: Headers,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname === '/api/memory' || url.pathname === '/api/memory/status') {
    if (request.method === 'GET' || request.method === 'HEAD') {
      const body = JSON.stringify(memoryStatusPayload(env));
      return new Response(request.method === 'HEAD' ? null : body, { status: 200, headers: cors });
    }
    if (url.pathname === '/api/memory/status') {
      return json({ ok: false, error: 'Method not allowed' }, 405, cors);
    }
  }

  const mapping: Record<string, 'memory_remember' | 'memory_recall' | 'memory_forget'> = {
    '/api/memory/remember': 'memory_remember',
    '/api/memory/recall': 'memory_recall',
    '/api/memory/forget': 'memory_forget',
  };
  const tool = mapping[url.pathname];
  if (!tool) return null;
  if (request.method !== 'POST') return json({ ok: false, error: 'Method not allowed' }, 405, cors);

  let args: Record<string, unknown> = {};
  try {
    args = asRecord(await request.json());
  } catch {
    return json({ ok: false, error: 'Invalid JSON body' }, 400, cors);
  }
  try {
    const result = await callMemoryTool(tool, args, request, env);
    return json(result, 200, cors);
  } catch (error) {
    const status = errorStatus(error);
    return json({ ok: false, error: error instanceof Error ? error.message : String(error), autoSign: false }, status, cors);
  }
}

export function publicMemory(row: ShieldMemory): Record<string, unknown> {
  return {
    id: row.id,
    owner: row.owner,
    namespace: row.namespace,
    kind: row.kind,
    text: row.text,
    tags: row.tags,
    subject: row.subject,
    createdAt: row.createdAt,
    forgottenAt: row.forgottenAt,
    blobId: row.blobId,
    contentHash: row.contentHash,
  };
}

function summarizeRemember(memory: ShieldMemory): string {
  const where = memory.blobId ? ` Walrus blob ${memory.blobId}.` : '';
  return `Remembered ${memory.kind}${memory.subject ? ` for ${memory.subject}` : ''} in ${memory.namespace}.${where}`;
}

function json(data: unknown, status: number, cors: Headers): Response {
  const headers = new Headers(cors);
  headers.set('content-type', 'application/json; charset=utf-8');
  return new Response(JSON.stringify(data), { status, headers });
}

function errorStatus(error: unknown): number {
  if (error && typeof error === 'object' && 'status' in error && typeof (error as MemoryStoreError).status === 'number') {
    return (error as MemoryStoreError).status;
  }
  const message = error instanceof Error ? error.message : String(error);
  if (/AgentCap|Authorization|X-Agent-Cap/i.test(message)) return 401;
  return 400;
}

export { normalizeNamespace, normalizeOwner };
