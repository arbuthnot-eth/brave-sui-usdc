import { describe, expect, it } from 'vitest';
import worker from '../src/index';
import { braveShieldAgentsLandingHtml, shieldConsoleJs } from '../src/landing';

const env = {} as Env;

describe('Brave Shield Agents landing', () => {
  it('serves GET and HEAD / as a simple landing, not the WaaP bridge', async () => {
    const res = await worker.fetch(new Request('http://localhost:8787/'), env);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    const csp = res.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("script-src 'self'");
    expect(csp).not.toContain('https://');
    const html = await res.text();
    expect(html).toContain('<title>Brave Shield Agents</title>');
    expect(html).toContain('Human shields for agent payments.');
    expect(html).toContain('Shield Check');
    expect(html).toContain('Safe Payment');
    expect(html).toContain('Address Poisoning');
    expect(html).toContain('Oversized Spend');
    expect(html).toContain('id="recipient"');
    expect(html).toContain('id="amount"');
    expect(html).toContain('\u0430lice.eth');
    expect(html).toContain('>Inspect<');
    expect(html).toContain('Shield Mission');
    expect(html).toContain('Director Vale');
    expect(html).toContain('id="mission-brief"');
    expect(html).toContain('check this transfer to alice.eth for 50 USDC on Sui');
    expect(html).toContain('data-agent="vale"');
    expect(html).toContain('data-agent="wren"');
    expect(html).toContain('data-agent="ives"');
    expect(html).toContain('data-agent="mora"');
    expect(html).toContain('data-agent="pritchard"');
    expect(html).toContain('data-agent="quinn"');
    expect(html).toContain('>Run mission<');
    expect(html.toLowerCase()).not.toMatch(/marvel|s\.h\.i\.e\.l\.d|coulson|fury|hydra|fitzsimmons/);
    expect(html).toContain('Zero-Fee Sui USDC');
    expect(html).toContain('Native C++/Rust Firewall');
    expect(html).toContain('Cloudflare Edge Ledger');
    expect(html).toContain('/waap-bridge');
    expect(html).toContain('Sign in');
    expect(html).toContain('/demo/creator');
    expect(html).toContain('/metrics');
    expect(html).toContain('/api/v1/slo');
    expect(html).toContain('/api/mcp');
    expect(html).toContain('https://github.com/arbuthnot-eth/brave-sui-usdc');
    expect(html).toContain('https://github.com/arbuthnot-eth/brave-sui-usdc/actions/workflows/ci.yml');
    expect(html).toContain('https://suiscan.xyz/testnet/object/0xd101170585c7b0499365b55fbcad806365b86dcaee14692a9d704abd12bb454f');
    expect(html).toContain('/shield-console.js');
    expect(html).not.toContain('Live Shield Console');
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
    expect(body).toContain('/api/shield/mission');
    expect(body).toContain('/api/cf/edge-status');
    expect(body.toLowerCase()).not.toMatch(/marvel|s\.h\.i\.e\.l\.d|coulson/);
    expect(body).toContain('0x8f3a1c2e9b74d056a0e18c4f27b9d3a1c6e5f8024b17d9c0a3e6f1b248c5d79e');
    expect(body).not.toContain('"sender": "0x1"');
    expect(body).not.toContain('/api/v1/flags');
    expect(body).not.toContain('/api/v1/models');
    expect(body).toBe(shieldConsoleJs());
    expect(braveShieldAgentsLandingHtml()).toContain('Brave Shield Agents');
  });
});
