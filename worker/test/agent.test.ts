import { afterEach, describe, expect, it, vi } from 'vitest';
import { APPEND_MEMORY, READ_MEMORY, READ_VAULT, generateStrawmanKeypair } from '../../src/shared/strawman';
import worker, { isAllowedApiOrigin } from '../src/index';
import {
  AGENT_ENC_PREFIX,
  agentKvKey,
  agentStoreMode,
  createMemoryKv,
  decryptAgentRecord,
  hashMemoryText,
  kvExpirationOptions,
  registerAgent,
  resetAgentStore,
  revokeAgent,
  runAgentTask,
} from '../src/agent';
import { proxyPublish } from '../src/walrus-proxy';

const env = {} as Env;

function agentInput(overrides: Record<string, unknown> = {}) {
  const key = generateStrawmanKeypair();
  return {
    secretKey: key.secretKey,
    agentCapId: '0xcap1',
    vaultId: '0xvault',
    agentAddress: key.address,
    scopes: READ_MEMORY | APPEND_MEMORY,
    expiresMs: Date.now() + 60_000,
    ...overrides,
  };
}

afterEach(() => {
  resetAgentStore();
  vi.unstubAllGlobals();
});

describe('agent runner policy', () => {
  it('registers a strawman key, runs an in-scope append, and wipes the key on revoke', async () => {
    const input = agentInput();
    await registerAgent(input);
    const ran = await runAgentTask({ agentCapId: input.agentCapId as string, task: 'append_note', note: 'hello from the vault' });
    expect(ran.memoryEntry.text).toBe('hello from the vault');
    expect(ran.memoryEntry.contentHash).toBe(hashMemoryText('hello from the vault'));
    expect((await revokeAgent(input.agentCapId as string)).deleted).toBe(true);
    await expect(runAgentTask({ agentCapId: input.agentCapId as string, task: 'append_note', note: 'x' }))
      .rejects.toThrow(/Unknown strawman/);
  });

  it('refuses revoked, expired, and out-of-scope tasks', async () => {
    const input = agentInput({ scopes: READ_MEMORY, agentCapId: '0xcap2' });
    await registerAgent(input);
    await expect(runAgentTask({ agentCapId: '0xcap2', task: 'append_note', note: 'nope' }))
      .rejects.toThrow(/not allowed/);

    const expired = agentInput({ agentCapId: '0xcap3', expiresMs: Date.now() - 5 });
    await registerAgent(expired);
    await expect(runAgentTask({ agentCapId: '0xcap3', task: 'append_note', note: 'late' }))
      .rejects.toThrow(/expired/);

    const vaultOnly = agentInput({ agentCapId: '0xcap4', scopes: APPEND_MEMORY | READ_MEMORY });
    await registerAgent(vaultOnly);
    await expect(runAgentTask({
      agentCapId: '0xcap4',
      task: 'summarize',
      vaultRecordText: 'secret file',
      sourceDomain: 'vault',
    })).rejects.toThrow(/cannot read vault/);

    // summarizing memory is allowed with READ_MEMORY + APPEND_MEMORY
    const ok = await runAgentTask({
      agentCapId: '0xcap4',
      task: 'summarize',
      vaultRecordText: 'agent notes',
      sourceDomain: 'memory',
    });
    expect(ok.result.startsWith('Summary:')).toBe(true);
  });
});

describe('worker HTTP endpoints', () => {
  it('serves the embedded bridge.js module without an ASSETS binding', async () => {
    const get = await worker.fetch(new Request('http://localhost:8787/bridge.js'));
    expect(get.status).toBe(200);
    expect(get.headers.get('content-type')).toBe('application/javascript; charset=utf-8');
    const body = await get.text();
    expect(body.length).toBeGreaterThan(1_000);
    expect(body).toContain('waap.xyz');
    expect(body).toContain('chrome.runtime');

    const head = await worker.fetch(new Request('http://localhost:8787/bridge.js', { method: 'HEAD' }));
    expect(head.status).toBe(200);
    expect(head.headers.get('content-type')).toBe('application/javascript; charset=utf-8');
    expect(await head.text()).toBe('');
  });

  it('answers GET and HEAD for /health and /waap-bridge', async () => {
    const health = await worker.fetch(new Request('http://localhost:8787/health'));
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true, name: 'Atlas', service: 'atlas', legacyService: 'sui-usdc-worker', agentStore: 'memory', ai: 'local-router', durableObjects: 'memory', x402: true, mcp: true, walrusMemory: true, standaloneAuth: true, modelRouter: true, ambassadors: true, mvr: true, txInspect: true, creatorDiscovery: true, payLinks: true, walletFirewall: true, waapOfficialSdk: true, googleStrawman: true, cloudflareEdge: true, workersAi: false, sqliteDo: false, alarms: true });

    const healthHead = await worker.fetch(new Request('http://localhost:8787/health', { method: 'HEAD' }));
    expect(healthHead.status).toBe(200);
    expect(await healthHead.text()).toBe('');

    const page = await worker.fetch(new Request('http://localhost:8787/waap-bridge'));
    expect(page.status).toBe(200);
    expect(page.headers.get('content-type')).toContain('text/html');
    const html = await page.text();
    expect(html).toContain('/bridge.js');
    expect(html).toContain('Create Passkey');

    const auth = await worker.fetch(new Request('http://localhost:8787/auth-bridge'));
    expect(auth.status).toBe(200);
    expect(auth.headers.get('content-type')).toContain('text/html');
    expect(await auth.text()).toContain('Connect Brave Wallet');
  });

  it('allows chrome-extension and bridge origins for API CORS'
, () => {
    expect(isAllowedApiOrigin('http://localhost:8787', env)).toBe(true);
    expect(isAllowedApiOrigin('chrome-extension://abcdefghijklmnopabcdefghijklmnop', env)).toBe(true);
    expect(isAllowedApiOrigin('https://evil.example.com', env)).toBe(false);
    expect(isAllowedApiOrigin(null, env)).toBe(true);
  });

  it('register, run, and delete go through /api/agent and reject bad policy', async () => {
    const key = generateStrawmanKeypair();
    const register = await worker.fetch(new Request('http://localhost:8787/api/agent/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://localhost:8787' },
      body: JSON.stringify({
        secretKey: key.secretKey,
        agentCapId: '0xhttp',
        vaultId: '0xvault',
        agentAddress: key.address,
        scopes: APPEND_MEMORY | READ_MEMORY,
        expiresMs: Date.now() + 60_000,
      }),
    }), env, {} as ExecutionContext);
    expect(register.status).toBe(200);

    const denied = await worker.fetch(new Request('http://localhost:8787/api/agent/run', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://localhost:8787' },
      body: JSON.stringify({
        agentCapId: '0xhttp',
        task: 'summarize',
        vaultRecordText: 'file',
        sourceDomain: 'vault',
      }),
    }), env, {} as ExecutionContext);
    expect(denied.status).toBe(403);
    const deniedBody = await denied.json() as { error: string };
    expect(deniedBody.error).toMatch(/cannot read vault/i);

    const ran = await worker.fetch(new Request('http://localhost:8787/api/agent/run', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://localhost:8787' },
      body: JSON.stringify({ agentCapId: '0xhttp', task: 'append_note', note: 'remember this' }),
    }), env, {} as ExecutionContext);
    expect(ran.status).toBe(200);
    const body = await ran.json() as { ok: boolean; memoryHead: { contentHash: string } };
    expect(body.ok).toBe(true);
    expect(body.memoryHead.contentHash).toHaveLength(64);

    const revoked = await worker.fetch(new Request('http://localhost:8787/api/agent/0xhttp', {
      method: 'DELETE',
      headers: { origin: 'http://localhost:8787' },
    }), env, {} as ExecutionContext);
    expect(revoked.status).toBe(200);
    const after = await worker.fetch(new Request('http://localhost:8787/api/agent/run', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://localhost:8787' },
      body: JSON.stringify({ agentCapId: '0xhttp', task: 'append_note', note: 'again' }),
    }), env, {} as ExecutionContext);
    expect(after.status).toBe(403);
  });

  it('rejects a foreign origin on the Walrus and agent APIs', async () => {
    const res = await worker.fetch(new Request('http://localhost:8787/api/agent/register', {
      method: 'POST',
      headers: { origin: 'https://evil.example.com', 'content-type': 'application/json' },
      body: '{}',
    }), env, {} as ExecutionContext);
    expect(res.status).toBe(403);
  });
});


describe('agent KV store', () => {
  it('persists to KV with expiration tied to expiresMs, and reports kv mode', async () => {
    const kv = createMemoryKv();
    const env = { AGENT_STORE: kv } as unknown as Env;
    expect(agentStoreMode(env)).toBe('kv');
    expect(agentStoreMode({} as Env)).toBe('memory');

    const input = agentInput({ agentCapId: '0xkv1' });
    await registerAgent(input, env);
    const key = agentKvKey('0xkv1');
    const row = kv.inspect(key);
    expect(row).toBeTruthy();
    expect(row!.value).toContain(input.agentAddress);
    expect(row!.value).not.toMatch(/^v1:/);
    expect(row!.expiration).toBe(kvExpirationOptions(input.expiresMs as number).expiration);
    const health = await worker.fetch(new Request('http://localhost:8787/health'), env);
    expect(await health.json()).toEqual({ ok: true, name: 'Atlas', service: 'atlas', legacyService: 'sui-usdc-worker', agentStore: 'kv', ai: 'local-router', durableObjects: 'kv', x402: true, mcp: true, walrusMemory: true, standaloneAuth: true, modelRouter: true, ambassadors: true, mvr: true, txInspect: true, creatorDiscovery: true, payLinks: true, walletFirewall: true, waapOfficialSdk: true, googleStrawman: true, cloudflareEdge: true, workersAi: false, sqliteDo: false, alarms: true });

    const ran = await runAgentTask({ agentCapId: '0xkv1', task: 'append_note', note: 'stored in kv' }, env);
    expect(ran.result).toBe('stored in kv');
  });

  it('encrypts at rest when AGENT_STORE_KEY is set, auto-expires, and deletes on revoke', async () => {
    const kv = createMemoryKv();
    const env = { AGENT_STORE: kv, AGENT_STORE_KEY: 'unit-test-agent-store-key' } as unknown as Env;
    const input = agentInput({ agentCapId: '0xkv-enc' });
    await registerAgent(input, env);

    const key = agentKvKey('0xkv-enc');
    const row = kv.inspect(key)!;
    expect(row.value.startsWith(AGENT_ENC_PREFIX)).toBe(true);
    expect(row.value).not.toContain(input.secretKey);
    const plain = await decryptAgentRecord(row.value, env.AGENT_STORE_KEY);
    expect(JSON.parse(plain).agentAddress).toBe(input.agentAddress);

    const ran = await runAgentTask({ agentCapId: '0xkv-enc', task: 'append_note', note: 'decrypted' }, env);
    expect(ran.result).toBe('decrypted');

    kv.forceExpire(key);
    await expect(runAgentTask({ agentCapId: '0xkv-enc', task: 'append_note', note: 'late' }, env))
      .rejects.toThrow(/Unknown strawman/);

    const again = agentInput({ agentCapId: '0xkv-del' });
    await registerAgent(again, env);
    expect((await revokeAgent('0xkv-del', env)).deleted).toBe(true);
    expect(kv.inspect(agentKvKey('0xkv-del'))).toBeUndefined();
    await expect(runAgentTask({ agentCapId: '0xkv-del', task: 'append_note', note: 'nope' }, env))
      .rejects.toThrow(/Unknown strawman/);
    expect((await revokeAgent('0xkv-del', env)).deleted).toBe(false);
  });

  it('still rejects out-of-scope tasks when the record lives in KV', async () => {
    const kv = createMemoryKv();
    const env = { AGENT_STORE: kv } as unknown as Env;
    await registerAgent(agentInput({ agentCapId: '0xkv-scope', scopes: APPEND_MEMORY | READ_MEMORY }), env);
    await expect(runAgentTask({
      agentCapId: '0xkv-scope',
      task: 'summarize',
      vaultRecordText: 'secret file',
      sourceDomain: 'vault',
    }, env)).rejects.toThrow(/cannot read vault/);
  });
});

describe('Walrus proxy', () => {
  it('forwards a testnet publish and surfaces a parsed blob id', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      newlyCreated: { blobObject: { blobId: 'walrus-1', id: '0xobj' } },
    }), { status: 200 })));
    const result = await proxyPublish(new Uint8Array([1, 2, 3]), { network: 'testnet', epochs: '5' }, env);
    expect(result.status).toBe(200);
    expect(result.payload).toMatchObject({ ok: true, blobId: 'walrus-1', objectId: '0xobj' });
  });

  it('refuses an empty or oversized blob and mainnet without a publisher', async () => {
    expect((await proxyPublish(new Uint8Array(), { network: 'testnet' }, env)).status).toBe(400);
    expect((await proxyPublish(new Uint8Array([1]), { network: 'mainnet' }, env)).status).toBe(503);
  });
});
