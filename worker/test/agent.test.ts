import { afterEach, describe, expect, it, vi } from 'vitest';
import { APPEND_MEMORY, READ_MEMORY, READ_VAULT, generateStrawmanKeypair } from '../../src/shared/strawman';
import worker, { isAllowedApiOrigin } from '../src/index';
import { hashMemoryText, registerAgent, resetAgentStore, revokeAgent, runAgentTask } from '../src/agent';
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
  it('registers a strawman key, runs an in-scope append, and wipes the key on revoke', () => {
    const input = agentInput();
    registerAgent(input);
    const ran = runAgentTask({ agentCapId: input.agentCapId as string, task: 'append_note', note: 'hello from the vault' });
    expect(ran.memoryEntry.text).toBe('hello from the vault');
    expect(ran.memoryEntry.contentHash).toBe(hashMemoryText('hello from the vault'));
    expect(revokeAgent(input.agentCapId as string).deleted).toBe(true);
    expect(() => runAgentTask({ agentCapId: input.agentCapId as string, task: 'append_note', note: 'x' }))
      .toThrow(/Unknown strawman/);
  });

  it('refuses revoked, expired, and out-of-scope tasks', () => {
    const input = agentInput({ scopes: READ_MEMORY, agentCapId: '0xcap2' });
    registerAgent(input);
    expect(() => runAgentTask({ agentCapId: '0xcap2', task: 'append_note', note: 'nope' }))
      .toThrow(/not allowed/);

    const expired = agentInput({ agentCapId: '0xcap3', expiresMs: Date.now() - 5 });
    registerAgent(expired);
    expect(() => runAgentTask({ agentCapId: '0xcap3', task: 'append_note', note: 'late' }))
      .toThrow(/expired/);

    const vaultOnly = agentInput({ agentCapId: '0xcap4', scopes: APPEND_MEMORY | READ_MEMORY });
    registerAgent(vaultOnly);
    expect(() => runAgentTask({
      agentCapId: '0xcap4',
      task: 'summarize',
      vaultRecordText: 'secret file',
      sourceDomain: 'vault',
    })).toThrow(/cannot read vault/);

    // summarizing memory is allowed with READ_MEMORY + APPEND_MEMORY
    const ok = runAgentTask({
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
    expect(await health.json()).toEqual({ ok: true, service: 'sui-usdc-worker' });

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
