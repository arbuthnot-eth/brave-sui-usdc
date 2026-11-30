import { describe, expect, it } from 'vitest';
import { KIND_FILE, KIND_MEMORY, type StoredVaultState } from '../shared/vault';
import type { PublicGasIkaTank } from '../shared/gas-tank';
import {
  defaultInferenceUrl,
  isAllowedLocalInferenceUrl,
  indexLocalContext,
  privacyModeFor,
  routeTools,
  runLocalAiTurn,
  searchLocalIndex,
} from '../shared/local-ai';

function vault(): StoredVaultState {
  return {
    vaultId: 'local:test',
    owner: '0x' + '11'.repeat(32),
    network: 'testnet',
    keyVersion: 1,
    createdMs: 1_700_000_000_000,
    onChain: false,
    blobs: [
      {
        id: 'blob-travel',
        name: 'travel itinerary',
        walrusBlobId: 'walrus-travel-abc123xyz',
        sealIdHex: 'aa',
        contentType: 'text/plain',
        sizeBytes: 32,
        kind: KIND_FILE,
        createdMs: 1_700_000_100_000,
        domain: 0,
      },
      {
        id: 'blob-memory',
        name: 'meeting notes',
        walrusBlobId: 'walrus-memory-def456uvw',
        sealIdHex: 'bb',
        contentType: 'text/plain',
        sizeBytes: 16,
        kind: KIND_MEMORY,
        createdMs: 1_700_000_200_000,
        domain: 1,
      },
    ],
    memory: { latestBlobId: 'walrus-memory-def456uvw', version: 3, contentHash: 'hash-9' },
    agents: [{
      agentCapId: '0x' + 'ab'.repeat(32),
      agentAddress: '0x' + 'cd'.repeat(32),
      scopes: 16,
      expiresMs: 1_800_000_000_000,
      revoked: false,
      label: 'research agent',
      usdcCapUnits: '1000000',
    }],
  };
}

function tank(): PublicGasIkaTank {
  return {
    version: 1,
    ownerSuiAddress: '0x' + '11'.repeat(32),
    monthlyBudgetUsdcUnits: '50000000',
    suiBps: 5000,
    ikaBps: 5000,
    suiBalanceMist: '2000000000',
    ikaBalanceUnits: '0',
    presignTarget: 4,
    presignsAvailable: 2,
    autoTopUpThresholdUsdcUnits: '5000000',
    monthStartedAt: 1_700_000_000_000,
    spentThisMonthUsdcUnits: '1000000',
    aliases: [],
    updatedAt: 1_700_000_000_000,
    remainingUsdcUnits: '49000000',
    needsTopUp: false,
  };
}

describe('local-first AI', () => {
  it('indexes vault blobs, memory snapshots, and cites exact Walrus ids plus timestamps', () => {
    const docs = indexLocalContext({
      vault: vault(),
      tank: tank(),
      memoryNotes: [{ id: 'note-1', text: 'passport scan stored for the tokyo trip', createdMs: 1_700_000_300_000, walrusBlobId: 'walrus-memory-def456uvw' }],
      aliases: [{ name: 'vitalik.eth', address: '0x' + 'ee'.repeat(32), kind: 'ens' }],
      ikaAddresses: [{ id: 'dw-1', address: '0x' + '22'.repeat(32), label: 'Ika dWallet' }],
    });
    expect(docs.some((d) => d.walrusBlobId === 'walrus-travel-abc123xyz')).toBe(true);
    const hits = searchLocalIndex(docs, 'tokyo travel passport walrus');
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.some((h) => h.walrusBlobId === 'walrus-travel-abc123xyz' || h.walrusBlobId === 'walrus-memory-def456uvw')).toBe(true);
    expect(hits.some((h) => h.timestampMs === 1_700_000_300_000 || h.kind === 'memory')).toBe(true);
  });

  it('allows only pinned localhost inference hosts', () => {
    expect(isAllowedLocalInferenceUrl('http://127.0.0.1:11434')).toBe(true);
    expect(isAllowedLocalInferenceUrl('http://localhost:11434/v1')).toBe(true);
    expect(isAllowedLocalInferenceUrl('http://[::1]:11434')).toBe(true);
    expect(isAllowedLocalInferenceUrl('https://api.openai.com/v1')).toBe(false);
    expect(isAllowedLocalInferenceUrl('http://evil.example/11434')).toBe(false);
    expect(isAllowedLocalInferenceUrl('http://127.0.0.1:11434@evil.test')).toBe(false);
    expect(defaultInferenceUrl('local-ollama')).toBe('http://127.0.0.1:11434');
  });

  it('routes deterministic tools including pay_x402_resource', () => {
    expect(routeTools('lookup vitalik.eth').map((c) => c.name)).toContain('lookup_address');
    expect(routeTools('check my gas tank remaining USDC').map((c) => c.name)).toContain('check_tank');
    expect(routeTools('search my vault for travel docs').map((c) => c.name)).toContain('search_vault');
    const draft = routeTools('draft a send of 1.25 USDC to 0x' + 'ab'.repeat(32));
    expect(draft.map((c) => c.name)).toContain('draft_usdc_send');
    expect(routeTools('pay the x402 paywall at https://example.test/api/x402/resource').map((c) => c.name)).toContain('pay_x402_resource');
  });

  it('answers offline with citations and never auto-signs a USDC draft', async () => {
    const result = await runLocalAiTurn({
      message: 'search my vault for travel itinerary and draft a send of 0.05 USDC',
      backend: 'local-retrieval',
      context: { vault: vault(), tank: tank(), memoryNotes: [{ id: 'n', text: 'travel itinerary packed', createdMs: 1_700_000_400_000, walrusBlobId: 'walrus-travel-abc123xyz' }] },
    });
    expect(result.usedNetwork).toBe(false);
    expect(result.privacy.label).toBe('Offline Local');
    expect(result.citations.some((c) => c.walrusBlobId === 'walrus-travel-abc123xyz')).toBe(true);
    const draft = result.tools.find((t) => t.name === 'draft_usdc_send');
    expect(draft?.ok).toBe(true);
    expect((draft?.data as { autoSign: boolean }).autoSign).toBe(false);
    expect(result.answer).toMatch(/preview only/i);
  });

  it('refuses a non-local Ollama host and stays offline', async () => {
    let called = 0;
    const result = await runLocalAiTurn({
      message: 'summarize my vault',
      backend: 'local-ollama',
      inferenceUrl: 'https://ollama.example.com',
      fetchImpl: (async () => {
        called += 1;
        return new Response('nope');
      }) as typeof fetch,
    });
    expect(called).toBe(0);
    expect(result.usedNetwork).toBe(false);
    expect(result.answer).toMatch(/allowlist/i);
  });

  it('calls a pinned localhost inference URL when allowed', async () => {
    const result = await runLocalAiTurn({
      message: 'hello there',
      backend: 'local-ollama',
      inferenceUrl: 'http://127.0.0.1:11434',
      fetchImpl: (async (input, init) => {
        expect(String(input)).toBe('http://127.0.0.1:11434/api/chat');
        expect(init?.method).toBe('POST');
        return new Response(JSON.stringify({ message: { content: 'Local model says hi.' } }));
      }) as typeof fetch,
    });
    expect(result.usedNetwork).toBe(true);
    expect(result.privacy.label).toBe('Local Gemma/Ollama');
    expect(result.answer).toBe('Local model says hi.');
  });

  it('labels the Cloudflare Agent privacy mode', () => {
    expect(privacyModeFor('worker-ai').label).toBe('Cloudflare Agent');
    expect(privacyModeFor('worker-ai').id).toBe('cloudflare-agent');
  });
});
