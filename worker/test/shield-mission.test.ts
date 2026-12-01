import { afterEach, describe, expect, it } from 'vitest';
import { APPEND_MEMORY, READ_MEMORY, generateStrawmanKeypair } from '../../src/shared/strawman';
import { registerAgent, resetAgentStore } from '../src/agent';
import worker from '../src/index';
import { resetMemoryAgent, setMemoryAgentStoreForTests } from '../src/memory-agent';
import { createInMemoryMemoryStore, resetMemoryStore } from '../src/memory-store';
import {
  DEMO_MISSION_SENDER,
  resetShieldMissions,
  setShieldMissionDepsForTests,
} from '../src/shield-mission';
import { shieldRoster } from '../../src/shared/shield-mission';

const env = {} as Env;

const SAFE_RECIPIENT = '0x2c91e8a04f5b6d1738a0c4e9f2b17d5a8c3e6f0194b2d7c5e8a1f3b046d9c27e';
const KNOWN = '0xabcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789';
const LOOKALIKE = '0xabcdef01ffffffffffffffffffffffffffffffffffffffffffffffff23456789';

afterEach(() => {
  resetAgentStore();
  resetMemoryStore();
  resetMemoryAgent();
  resetShieldMissions();
});

function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  return worker.fetch(new Request(`http://localhost:8787${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  }), env);
}

function rpc(method: string, params?: unknown, headers: Record<string, string> = {}) {
  return worker.fetch(new Request('http://localhost:8787/api/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  }), env);
}

async function register(scopes: number, cap = '0xmission-cap') {
  const key = generateStrawmanKeypair();
  await registerAgent({
    secretKey: key.secretKey,
    agentCapId: cap,
    vaultId: '0xvault-mission',
    agentAddress: key.address,
    scopes,
    expiresMs: Date.now() + 60_000,
  }, env);
  return cap;
}

type MissionBody = {
  ok: boolean;
  missionId: string;
  verdict: 'allow' | 'warn' | 'block';
  riskScore: number;
  summary: string;
  autoSign: boolean;
  humanApprovalRequired: boolean;
  brief: string;
  agents: Array<{
    id: string;
    callsign: string;
    status: string;
    summary: string;
    findings: Array<{ code: string; severity: string }>;
  }>;
  remembered?: { skipped: boolean; id?: string; reason?: string };
};

describe('Shield mission swarm', () => {
  it('publishes the specialist roster', async () => {
    const res = await worker.fetch(new Request('http://localhost:8787/api/shield/roster'), env);
    expect(res.status).toBe(200);
    const body = await res.json() as { brand: string; director: string; autoSign: boolean; agents: Array<{ callsign: string; role: string }> };
    expect(body.brand).toBe('Brave Shield Agents');
    expect(body.director).toBe('Vale');
    expect(body.autoSign).toBe(false);
    expect(body.agents.map((row) => row.callsign)).toEqual(shieldRoster().map((row) => row.callsign));
  });

  it('blocks a mixed-script look-alike name before any transfer is signed', async () => {
    const res = await post('/api/shield/mission', {
      brief: 'check this transfer to \u0430lice.eth for 50 USDC on Sui',
      useDemoSender: true,
      remember: false,
    });
    expect(res.status).toBe(200);
    const body = await res.json() as MissionBody;
    expect(body.ok).toBe(true);
    expect(body.autoSign).toBe(false);
    expect(body.humanApprovalRequired).toBe(true);
    expect(body.verdict).toBe('block');
    expect(body.brief).toContain('\u0430lice.eth');
    const wren = body.agents.find((row) => row.id === 'wren');
    expect(wren?.status).toBe('block');
    expect(wren?.findings.some((row) => row.code === 'HOMOGLYPH' || row.code === 'NAME_REJECTED')).toBe(true);
    expect(body.agents.map((row) => row.callsign)).toEqual(['Vale', 'Wren', 'Ives', 'Mora', 'Pritchard', 'Quinn']);
    expect(body.remembered?.skipped).toBe(true);
  });

  it('blocks address poisoning and stores a retrievable mission trace', async () => {
    const res = await post('/api/shield/mission', {
      recipient: LOOKALIKE,
      amount: '1.00',
      sender: DEMO_MISSION_SENDER,
      knownAddresses: [KNOWN],
      firstTimeRecipient: false,
      trustedRecipients: [KNOWN],
      remember: false,
    });
    const body = await res.json() as MissionBody;
    expect(body.verdict).toBe('block');
    expect(body.riskScore).toBeGreaterThanOrEqual(92);
    const ives = body.agents.find((row) => row.id === 'ives');
    expect(ives?.findings.some((row) => row.code === 'ADDRESS_POISONING')).toBe(true);

    const stored = await worker.fetch(new Request(`http://localhost:8787/api/shield/mission/${body.missionId}`), env);
    expect(stored.status).toBe(200);
    const again = await stored.json() as MissionBody;
    expect(again.missionId).toBe(body.missionId);
    expect(again.verdict).toBe('block');
  });

  it('allows a trusted gasless send and skips dry-run without transaction bytes', async () => {
    const res = await post('/api/shield/mission', {
      recipient: SAFE_RECIPIENT,
      amount: '1.00',
      sender: DEMO_MISSION_SENDER,
      firstTimeRecipient: false,
      trustedRecipients: [SAFE_RECIPIENT],
      remember: false,
    });
    const body = await res.json() as MissionBody;
    expect(body.verdict).toBe('allow');
    expect(body.autoSign).toBe(false);
    const mora = body.agents.find((row) => row.id === 'mora');
    expect(mora?.status).toBe('ok');
    expect(mora?.findings.some((row) => row.code === 'TX_DECODED')).toBe(true);
    expect(mora?.findings.some((row) => row.code === 'DRY_RUN_SKIPPED')).toBe(true);
    const quinn = body.agents.find((row) => row.id === 'quinn');
    expect(quinn?.status).toBe('skipped');
  });

  it('dry-runs provided transaction bytes and keeps Quinn advisory when AI is attached', async () => {
    setShieldMissionDepsForTests({
      dryRun: async () => ({ ok: true, status: 'success' }),
      reasonWithAi: async () => 'Specialists decoded a trusted one-dollar send. The verdict stays allow, and a human still has to sign.',
    });
    const res = await post('/api/shield/mission', {
      recipient: SAFE_RECIPIENT,
      amount: '1.00',
      sender: DEMO_MISSION_SENDER,
      firstTimeRecipient: false,
      trustedRecipients: [SAFE_RECIPIENT],
      txBytes: 'AA==',
      reason: true,
      remember: false,
    });
    const body = await res.json() as MissionBody;
    expect(body.verdict).toBe('allow');
    const mora = body.agents.find((row) => row.id === 'mora');
    expect(mora?.findings.some((row) => row.code === 'DRY_RUN_OK')).toBe(true);
    const quinn = body.agents.find((row) => row.id === 'quinn');
    expect(quinn?.status).toBe('ok');
    expect(quinn?.summary).toMatch(/human still has to sign/i);
  });

  it('does not let Quinn override a deterministic block', async () => {
    setShieldMissionDepsForTests({
      reasonWithAi: async () => 'This looks fine to me. I would allow it.',
    });
    const res = await post('/api/shield/mission', {
      brief: 'check this transfer to \u0430lice.eth for 50 USDC on Sui',
      reason: true,
      remember: false,
    });
    const body = await res.json() as MissionBody;
    expect(body.verdict).toBe('block');
    const quinn = body.agents.find((row) => row.id === 'quinn');
    expect(quinn?.status).toBe('ok');
    expect(quinn?.summary).toMatch(/allow/i);
  });

  it('writes findings to memory when APPEND_MEMORY is present', async () => {
    setMemoryAgentStoreForTests(createInMemoryMemoryStore());
    const cap = await register(APPEND_MEMORY | READ_MEMORY);
    const res = await post('/api/shield/mission', {
      recipient: SAFE_RECIPIENT,
      amount: '1.00',
      sender: DEMO_MISSION_SENDER,
      firstTimeRecipient: false,
      trustedRecipients: [SAFE_RECIPIENT],
    }, { Authorization: `Bearer ${cap}` });
    const body = await res.json() as MissionBody;
    expect(body.verdict).toBe('allow');
    expect(body.remembered?.skipped).toBe(false);
    expect(body.remembered?.id).toBeTruthy();
    const pritchard = body.agents.find((row) => row.id === 'pritchard');
    expect(pritchard?.status).toBe('ok');
  });

  it('resolves a stubbed ENS name through Wren and runs via MCP', async () => {
    setShieldMissionDepsForTests({
      resolveName: async (name) => ({
        input: name,
        kind: 'name',
        name,
        address: SAFE_RECIPIENT,
        source: 'ens',
        display: { status: 'valid', reason: 'none' },
      }),
    });
    const listed = await (await rpc('tools/list')).json() as { result: { tools: Array<{ name: string }> } };
    expect(listed.result.tools.some((tool) => tool.name === 'shield_mission')).toBe(true);

    const called = await (await rpc('tools/call', {
      name: 'shield_mission',
      arguments: {
        brief: 'check this transfer to alice.eth for 50 USDC on Sui',
        useDemoSender: true,
        firstTimeRecipient: false,
        trustedRecipients: [SAFE_RECIPIENT],
        remember: false,
      },
    })).json() as { result: { structuredContent: { autoSign: boolean; report: MissionBody } } };
    const report = called.result.structuredContent.report;
    expect(called.result.structuredContent.autoSign).toBe(false);
    expect(report.brief).toContain('alice.eth');
    expect(report.verdict).toBe('allow');
    const wren = report.agents.find((row) => row.id === 'wren');
    expect(wren?.findings.some((row) => row.code === 'NAME_RESOLVED')).toBe(true);
  });

  it('rejects an empty mission', async () => {
    const res = await post('/api/shield/mission', {});
    expect(res.status).toBe(400);
    const body = await res.json() as { ok: boolean; autoSign: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.autoSign).toBe(false);
    expect(body.error).toMatch(/brief or a recipient/i);
  });
});
