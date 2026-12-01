import { afterEach, describe, expect, it } from 'vitest';
import { READ_MEMORY, generateStrawmanKeypair } from '../../src/shared/strawman';
import { registerAgent, resetAgentStore } from '../src/agent';
import worker from '../src/index';
import { resetStrawmanRuntime } from '../src/strawman-agent-do';

const env = {} as Env;

afterEach(() => {
  resetAgentStore();
  resetStrawmanRuntime();
});

async function rpc(method: string, params?: unknown, headers: Record<string, string> = {}) {
  return worker.fetch(new Request('http://localhost:8787/api/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  }), env);
}

describe('MCP JSON-RPC 2.0', () => {
  it('returns discovery metadata on GET /api/mcp', async () => {
    const res = await worker.fetch(new Request('http://localhost:8787/api/mcp'), env);
    expect(res.status).toBe(200);
    const body = await res.json() as { ok: boolean; protocol: string; tools: string[]; tos: string };
    expect(body.ok).toBe(true);
    expect(body.protocol).toBe('mcp');
    expect(body.tools).toContain('ens_lookup_address');
    expect(body.tools).toContain('mvr_resolve_contract');
    expect(body.tools).toContain('memory_remember');
    expect(body.tools).toContain('memory_recall');
    expect(body.tools).toContain('memory_forget');
    expect(body.tools).toContain('shield_mission');
    expect(body.tools).toHaveLength(13);
    expect(body.tos.toLowerCase()).toMatch(/does not proxy/);
  });

  it('handles initialize, ping, and tools/list', async () => {
    const init = await (await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '0' } })).json() as { result: { protocolVersion: string; serverInfo: { name: string } } };
    expect(init.result.protocolVersion).toBe('2025-03-26');
    expect(init.result.serverInfo.name).toBe('brave-sui-usdc');

    const ping = await (await rpc('ping')).json() as { result: unknown; error?: unknown };
    expect(ping.error).toBeUndefined();

    const listed = await (await rpc('tools/list')).json() as { result: { tools: Array<{ name: string }> } };
    const names = listed.result.tools.map((t) => t.name);
    expect(names).toEqual([
      'ens_lookup_address',
      'tank_status',
      'x402_resource_quote',
      'list_hosted_models',
      'agent_state',
      'draft_zero_fee_usdc_send',
      'list_ambassador_bounties',
      'prepare_ambassador_payout',
      'mvr_resolve_contract',
      'memory_remember',
      'memory_recall',
      'memory_forget',
      'shield_mission',
    ]);
  });

  it('calls x402_resource_quote and draft_zero_fee_usdc_send without auto-signing', async () => {
    const quote = await (await rpc('tools/call', { name: 'x402_resource_quote', arguments: { network: 'sui:testnet' } })).json() as { result: { structuredContent: { challenge: { accepts: Array<{ scheme: string }> } } } };
    expect(quote.result.structuredContent.challenge.accepts[0]?.scheme).toBe('exact');

    const draft = await (await rpc('tools/call', {
      name: 'draft_zero_fee_usdc_send',
      arguments: { to: '0x' + 'ab'.repeat(32), amount: '0.05' },
    })).json() as { result: { structuredContent: { preview: { autoSign: boolean; gasless: boolean } } } };
    expect(draft.result.structuredContent.preview.autoSign).toBe(false);
    expect(draft.result.structuredContent.preview.gasless).toBe(true);

    const inference = await (await rpc('tools/call', {
      name: 'x402_resource_quote',
      arguments: { mode: 'inference', target: 'local-gemma', model: 'gemma-3-12b-it', engine: 'ollama', from: '0x1' },
    })).json() as { result: { structuredContent: { ok: boolean; autoSign: boolean; quote: { billable: boolean } } } };
    expect(inference.result.structuredContent.ok).toBe(true);
    expect(inference.result.structuredContent.autoSign).toBe(false);
    expect(inference.result.structuredContent.quote.billable).toBe(true);
  });

  it('rejects agent_state without a bearer token and returns state when authorized', async () => {
    const denied = await (await rpc('tools/call', { name: 'agent_state', arguments: {} })).json() as { error?: { code: number; message: string } };
    expect(denied.error?.code).toBe(-32001);

    const key = generateStrawmanKeypair();
    await registerAgent({
      secretKey: key.secretKey,
      agentCapId: '0xcap-mcp',
      vaultId: '0xvault',
      agentAddress: key.address,
      scopes: READ_MEMORY,
      expiresMs: Date.now() + 60_000,
    }, env);

    const ok = await (await rpc('tools/call', { name: 'agent_state' }, { Authorization: 'Bearer 0xcap-mcp' })).json() as { result: { structuredContent: { ok: boolean; policy: { scopes: number } } } };
    expect(ok.result.structuredContent.ok).toBe(true);
    expect(ok.result.structuredContent.policy.scopes).toBe(READ_MEMORY);
  });
});
