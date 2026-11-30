import { describe, expect, it } from 'vitest';
import worker from '../src/index';
import { braveShieldAgentsLandingHtml, shieldConsoleJs } from '../src/landing';

const env = {} as Env;

describe('Brave Shield Agents landing', () => {
  it('serves GET and HEAD / as the flagship landing, not the WaaP bridge', async () => {
    const res = await worker.fetch(new Request('http://localhost:8787/'), env);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    const csp = res.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("script-src 'self'");
    expect(csp).not.toContain('https://');
    const html = await res.text();
    expect(html).toContain('<title>Brave Shield Agents</title>');
    expect(html).toContain('Live Shield Console');
    expect(html).toContain('Safe Zero-Fee USDC Payment');
    expect(html).toContain('Address Poisoning / Homoglyph Spoof');
    expect(html).toContain('Oversized Unapproved Agent Spend');
    expect(html).toContain('/waap-bridge');
    expect(html).toContain('/demo/creator');
    expect(html).toContain('/metrics');
    expect(html).toContain('/api/v1/slo');
    expect(html).toContain('/api/mcp');
    expect(html).toContain('https://github.com/arbuthnot-eth/brave-sui-usdc');
    expect(html).toContain('/shield-console.js');
    expect(html).not.toContain('fonts.googleapis.com');
    expect(html).not.toContain('cdnjs');
    expect(html).not.toContain('Create Passkey');
    expect(html).not.toContain('brandon');

    const head = await worker.fetch(new Request('http://localhost:8787/', { method: 'HEAD' }), env);
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
  });

  it('keeps /waap-bridge as the sign-in page and serves same-origin console JS', async () => {
    const bridge = await worker.fetch(new Request('http://localhost:8787/waap-bridge'), env);
    expect(bridge.status).toBe(200);
    const html = await bridge.text();
    expect(html).toContain('Create Passkey');
    expect(html).toContain('<title>Brave Shield Agents — Sign in</title>');

    const js = await worker.fetch(new Request('http://localhost:8787/shield-console.js'), env);
    expect(js.status).toBe(200);
    expect(js.headers.get('content-type')).toBe('application/javascript; charset=utf-8');
    const body = await js.text();
    expect(body).toContain('POST');
    expect(body).toContain('/api/tx/inspect');
    expect(body).toContain('/api/cf/edge-status');
    expect(body).toBe(shieldConsoleJs());
    expect(braveShieldAgentsLandingHtml()).toContain('Brave Shield Agents');
  });
});
