/**
 * Copy-pasteable MCP client config for the portable Web4 MCP server.
 *
 * The user's official AI client (Cursor, Claude Code, Claude Desktop, ChatGPT
 * MCP, Windsurf, Goose, Open WebUI, …) keeps their existing subscription
 * inside that vendor's app. Our Worker only exposes scoped Web4 tools over
 * MCP JSON-RPC 2.0 Streamable HTTP — we never proxy or scrape a consumer
 * AI subscription.
 */

import { DEFAULT_BRIDGE_URL } from './config';

export const MCP_PROTOCOL_VERSION = '2025-03-26';
export const MCP_SERVER_NAME = 'brave-sui-usdc';
export const MCP_SERVER_VERSION = '0.1.0';

export const MCP_TOOL_NAMES = [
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
] as const;

export type McpToolName = (typeof MCP_TOOL_NAMES)[number];

export interface McpConfigInput {
  workerUrl?: string;
  agentCapId?: string;
}

export function mcpEndpoint(workerUrl?: string): string {
  const origin = (workerUrl || DEFAULT_BRIDGE_URL).replace(/\/+$/, '');
  return `${origin}/api/mcp`;
}

export function mcpAuthHeaders(agentCapId?: string): Record<string, string> {
  if (!agentCapId) return {};
  return {
    Authorization: `Bearer ${agentCapId}`,
    'X-Agent-Cap': agentCapId,
  };
}

/** Cursor `mcp.json` / `.cursor/mcp.json` snippet. */
export function cursorMcpConfig(input: McpConfigInput = {}): {
  mcpServers: Record<string, { url: string; headers?: Record<string, string> }>;
} {
  const url = mcpEndpoint(input.workerUrl);
  const headers = mcpAuthHeaders(input.agentCapId);
  return {
    mcpServers: {
      [MCP_SERVER_NAME]: Object.keys(headers).length > 0 ? { url, headers } : { url },
    },
  };
}

/** `claude mcp add --transport http ...` for Claude Code. */
export function claudeCodeMcpCommand(input: McpConfigInput = {}): string {
  const url = mcpEndpoint(input.workerUrl);
  const parts = ['claude', 'mcp', 'add', '--transport', 'http', MCP_SERVER_NAME, url];
  if (input.agentCapId) {
    parts.push('--header', `Authorization: Bearer ${input.agentCapId}`);
  }
  return parts.map((p) => (p.includes(' ') ? `"${p}"` : p)).join(' ');
}

/** Claude Desktop / generic MCP HTTP client config. */
export function genericMcpConfig(input: McpConfigInput = {}): {
  mcpServers: Record<string, { transport: 'http'; url: string; headers?: Record<string, string> }>;
} {
  const url = mcpEndpoint(input.workerUrl);
  const headers = mcpAuthHeaders(input.agentCapId);
  return {
    mcpServers: {
      [MCP_SERVER_NAME]: Object.keys(headers).length > 0
        ? { transport: 'http', url, headers }
        : { transport: 'http', url },
    },
  };
}

export interface McpSnippets {
  endpoint: string;
  cursorJson: string;
  claudeCode: string;
  genericJson: string;
}

export function formatMcpSnippets(input: McpConfigInput = {}): McpSnippets {
  return {
    endpoint: mcpEndpoint(input.workerUrl),
    cursorJson: JSON.stringify(cursorMcpConfig(input), null, 2),
    claudeCode: claudeCodeMcpCommand(input),
    genericJson: JSON.stringify(genericMcpConfig(input), null, 2),
  };
}
