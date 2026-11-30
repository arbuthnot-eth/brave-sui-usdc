import { afterEach, describe, expect, it } from 'vitest';
import worker from '../src/index';
import { resetStrawmanRuntime } from '../src/strawman-agent-do';

const env = {} as Env;

afterEach(() => {
  resetStrawmanRuntime();
});

describe('strawman agent runtime (KV/memory fallback)', () => {
  it('returns empty state for a new agent cap', async () => {
    const res = await worker.fetch(new Request('http://localhost:8787/api/agents/0xagent1/state'), env);
    expect(res.status).toBe(200);
    const body = await res.json() as { ok: boolean; runtime: string; durable: boolean; state: { agentCapId: string } };
    expect(body.ok).toBe(true);
    expect(body.runtime).toBe('memory');
    expect(body.durable).toBe(false);
    expect(body.state.agentCapId).toBe('0xagent1');
  });

  it('logs a chat turn through the HTTP agent API', async () => {
    const res = await worker.fetch(new Request('http://localhost:8787/api/agents/0xagent1/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'what is x402?' }),
    }), env);
    expect(res.status).toBe(200);
    const body = await res.json() as { ok: boolean; answer: string; tools: Array<{ name: string }> };
    expect(body.ok).toBe(true);
    expect(body.answer.toLowerCase()).toMatch(/x402|402|usdc/);
    const state = await (await worker.fetch(new Request('http://localhost:8787/api/agents/0xagent1/state'), env)).json() as { state: { log: Array<{ type: string }> } };
    expect(state.state.log.some((e) => e.type === 'chat')).toBe(true);
  });

  it('stores a tank auto-refill schedule', async () => {
    const res = await worker.fetch(new Request('http://localhost:8787/api/agents/0xagent2/schedule', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ thresholdUsdcUnits: '5000000', intervalMs: 60_000, owner: '0x' + '11'.repeat(32) }),
    }), env);
    expect(res.status).toBe(200);
    const body = await res.json() as { ok: boolean; schedule: { thresholdUsdcUnits: string } };
    expect(body.ok).toBe(true);
    expect(body.schedule.thresholdUsdcUnits).toBe('5000000');
  });
});
