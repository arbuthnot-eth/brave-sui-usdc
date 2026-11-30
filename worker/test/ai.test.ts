import { describe, expect, it } from 'vitest';
import worker from '../src/index';

const env = {} as Env;

describe('POST /api/ai/chat', () => {
  it('answers with the deterministic tool-router when no LLM binding is set', async () => {
    const res = await worker.fetch(new Request('http://localhost:8787/api/ai/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'check the gas tank and tell me about x402 payments' }),
    }), env);
    expect(res.status).toBe(200);
    const body = await res.json() as {
      ok: boolean;
      liveBackend: string;
      privacy: { label: string };
      tools: Array<{ name: string }>;
      answer: string;
    };
    expect(body.ok).toBe(true);
    expect(body.liveBackend).toBe('local-router');
    expect(body.privacy.label).toBe('Cloudflare Agent');
    expect(body.tools.some((t) => t.name === 'check_tank' || t.name === 'pay_x402_resource')).toBe(true);
    expect(body.answer.length).toBeGreaterThan(0);
  });

  it('recovers instead of 500 when the body is valid but AI is unset', async () => {
    const res = await worker.fetch(new Request('http://localhost:8787/api/ai/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'lookup vitalik.eth' }),
    }), env);
    expect(res.status).toBe(200);
    const body = await res.json() as { ok: boolean; tools: Array<{ name: string }> };
    expect(body.ok).toBe(true);
    expect(body.tools.some((t) => t.name === 'lookup_address')).toBe(true);
  });

  it('rejects an empty message with 400', async () => {
    const res = await worker.fetch(new Request('http://localhost:8787/api/ai/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: '  ' }),
    }), env);
    expect(res.status).toBe(400);
  });
});
