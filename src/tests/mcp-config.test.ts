import { describe, expect, it } from 'vitest';
import {
  claudeCodeMcpCommand,
  cursorMcpConfig,
  formatMcpSnippets,
  genericMcpConfig,
  mcpEndpoint,
} from '../shared/mcp-config';

describe('MCP client config snippets', () => {
  const input = {
    workerUrl: 'https://sui-usdc-worker.brandon-arbuthnot.workers.dev',
    agentCapId: '0xcap-demo',
  };

  it('builds a Cursor mcp.json snippet with the AgentCap bearer token', () => {
    const cfg = cursorMcpConfig(input);
    expect(cfg.mcpServers['brave-sui-usdc']?.url).toBe('https://sui-usdc-worker.brandon-arbuthnot.workers.dev/api/mcp');
    expect(cfg.mcpServers['brave-sui-usdc']?.headers?.Authorization).toBe('Bearer 0xcap-demo');
  });

  it('builds a Claude Code HTTP transport command', () => {
    const cmd = claudeCodeMcpCommand(input);
    expect(cmd).toContain('claude mcp add --transport http brave-sui-usdc');
    expect(cmd).toContain('/api/mcp');
    expect(cmd).toContain('Authorization: Bearer 0xcap-demo');
  });

  it('builds a generic Claude Desktop HTTP config and default endpoint', () => {
    expect(mcpEndpoint()).toMatch(/\/api\/mcp$/);
    const generic = genericMcpConfig(input);
    expect(generic.mcpServers['brave-sui-usdc']?.transport).toBe('http');
    const snippets = formatMcpSnippets(input);
    expect(snippets.cursorJson).toContain('mcpServers');
    expect(snippets.claudeCode).toContain('--transport http');
    expect(snippets.genericJson).toContain('"transport": "http"');
  });
});
