import { afterEach, describe, expect, it } from 'vitest';
import {
  APPEND_MEMORY,
  READ_MEMORY,
  WRITE_STORAGE,
  generateStrawmanKeypair,
} from '../../src/shared/strawman';
import { registerAgent, resetAgentStore } from '../src/agent';
import worker from '../src/index';
import {
  MEMWAL_ENDPOINTS,
  memwalStatus,
  memoryStatusPayload,
  resetMemoryAgent,
  setMemoryAgentStoreForTests,
} from '../src/memory-agent';
import { createInMemoryMemoryStore, resetMemoryStore } from '../src/memory-store';

const env = {} as Env;

afterEach(() => {
  resetAgentStore();
  resetMemoryStore();
  resetMemoryAgent();
});

async function register(scopes: number, cap = '0xmem-cap') {
  const key = generateStrawmanKeypair();
  await registerAgent({
    secretKey: key.secretKey,
    agentCapId: cap,
    vaultId: '0xvault-memory',
    agentAddress: key.address,
    scopes,
    expiresMs: Date.now() + 60_000,
  }, env);
  return cap;
}

function rpc(method: string, params?: unknown, headers: Record<string, string> = {}) {
  return worker.fetch(new Request('http://localhost:8787/api/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  }), env);
}

function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  return worker.fetch(new Request(`http://localhost:8787${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  }), env);
}

describe('Walrus memory agent', () => {
  it('describes itself on GET /api/memory and leaves MemWal unready without credentials', async () => {
    const res = await worker.fetch(new Request('http://localhost:8787/api/memory'), env);
    expect(res.status).toBe(200);
    const body = await res.json() as {
      ok: boolean;
      backend: string;
      autoSign: boolean;
      mainnetWrites: boolean;
      tools: string[];
      memwal: { ready: boolean; accountsUrl: string; reason: string };
    };
    expect(body.ok).toBe(true);
    expect(body.autoSign).toBe(false);
    expect(body.mainnetWrites).toBe(false);
    expect(body.tools).toEqual(['memory_remember', 'memory_recall', 'memory_forget']);
    expect(body.memwal.ready).toBe(false);
    expect(body.memwal.accountsUrl).toBe(MEMWAL_ENDPOINTS.testnet.accounts);
    expect(body.memwal.reason).toMatch(/dev\.memwal\.ai/);

    const withCreds = memwalStatus({
      MEMWAL_ACCOUNT_ID: '0xaccount',
      MEMWAL_PRIVATE_KEY: 'hexkey',
      MEMWAL_NETWORK: 'mainnet',
    });
    expect(withCreds.ready).toBe(false);
    expect(withCreds.reason).toMatch(/Mainnet MemWal is disabled/);
    expect(memoryStatusPayload(env).encryption).toBe(false);
  });

  it('requires an AgentCap and the matching scope', async () => {
    const denied = await post('/api/memory/remember', { text: 'flag this' });
    expect(denied.status).toBe(401);

    const cap = await register(READ_MEMORY, '0xread-only');
    const forbidden = await post('/api/memory/remember', { text: 'flag this' }, { Authorization: `Bearer ${cap}` });
    expect(forbidden.status).toBe(403);
    const body = await forbidden.json() as { error: string; autoSign: boolean };
    expect(body.error).toMatch(/APPEND_MEMORY/);
    expect(body.autoSign).toBe(false);
  });

  it('remembers, recalls, and forgets through HTTP and MCP without auto-signing', async () => {
    setMemoryAgentStoreForTests(createInMemoryMemoryStore());
    const cap = await register(APPEND_MEMORY | READ_MEMORY | WRITE_STORAGE);
    const auth = { Authorization: `Bearer ${cap}` };

    const remembered = await (await post('/api/memory/remember', {
      kind: 'flagged_address',
      subject: '0x' + 'cd'.repeat(20),
      text: 'Flagged a poisoned USDC recipient that missed the first character.',
      tags: ['poisoning'],
    }, auth)).json() as { ok: boolean; autoSign: boolean; memory: { id: string; kind: string; blobId?: string } };
    expect(remembered.ok).toBe(true);
    expect(remembered.autoSign).toBe(false);
    expect(remembered.memory.kind).toBe('flagged_address');

    const recalled = await (await post('/api/memory/recall', { query: 'poisoned' }, auth)).json() as {
      ok: boolean;
      results: Array<{ id: string; text: string; score: number }>;
    };
    expect(recalled.results).toHaveLength(1);
    expect(recalled.results[0]?.id).toBe(remembered.memory.id);

    const mcpRecall = await (await rpc('tools/call', {
      name: 'memory_recall',
      arguments: { query: 'USDC' },
    }, auth)).json() as { result: { structuredContent: { ok: boolean; autoSign: boolean; results: unknown[] } } };
    expect(mcpRecall.result.structuredContent.ok).toBe(true);
    expect(mcpRecall.result.structuredContent.autoSign).toBe(false);
    expect(mcpRecall.result.structuredContent.results).toHaveLength(1);

    const forgotten = await (await rpc('tools/call', {
      name: 'memory_forget',
      arguments: { id: remembered.memory.id },
    }, auth)).json() as { result: { structuredContent: { forgotten: number; autoSign: boolean } } };
    expect(forgotten.result.structuredContent.forgotten).toBe(1);
    expect(forgotten.result.structuredContent.autoSign).toBe(false);

    const empty = await (await post('/api/memory/recall', { query: 'poisoned' }, auth)).json() as { results: unknown[] };
    expect(empty.results).toHaveLength(0);
  });
});
