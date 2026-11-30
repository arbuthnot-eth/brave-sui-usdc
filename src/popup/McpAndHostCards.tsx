import { useMemo, useState } from 'react';
import { getConfiguredBridgeUrl, type SuiNetwork } from '../shared/config';
import { formatMcpSnippets } from '../shared/mcp-config';
import { MODEL_ENGINES, type ModelEngine } from '../shared/model-router';

function workerOrigin(bridgeUrl?: string): string {
  return (bridgeUrl || getConfiguredBridgeUrl()).replace(/\/+$/, '');
}

async function copyText(value: string): Promise<void> {
  await navigator.clipboard.writeText(value);
}

export function UseAnywhereMcpCard({
  bridgeUrl,
  agentCapId,
  onNotice,
  onError,
}: {
  bridgeUrl?: string;
  agentCapId?: string;
  onNotice?: (msg: string | null) => void;
  onError?: (msg: string | null) => void;
}) {
  const snippets = useMemo(
    () => formatMcpSnippets({ workerUrl: workerOrigin(bridgeUrl), agentCapId }),
    [bridgeUrl, agentCapId],
  );
  const [copied, setCopied] = useState<string | null>(null);

  const copy = async (label: string, value: string) => {
    try {
      await copyText(value);
      setCopied(label);
      onNotice?.(`Copied ${label} MCP config.`);
    } catch (error) {
      onError?.(error instanceof Error ? error.message : 'Copy failed');
    }
  };

  return (
    <div className="card mcp-card">
      <h2>Use Anywhere (MCP)</h2>
      <p className="muted">
        Point Cursor, Claude Code, Claude Desktop, or any MCP client at this Worker. Your AI subscription stays in that official app — we never proxy or scrape it. Tools run under your scoped AgentCap.
      </p>
      <p className="mono mcp-endpoint">{snippets.endpoint}</p>
      <div className="mcp-copy-row">
        <button type="button" className="btn btn-secondary" onClick={() => void copy('Cursor', snippets.cursorJson)}>
          {copied === 'Cursor' ? 'Copied Cursor' : 'Copy Cursor mcp.json'}
        </button>
        <button type="button" className="btn btn-secondary" onClick={() => void copy('Claude Code', snippets.claudeCode)}>
          {copied === 'Claude Code' ? 'Copied Claude Code' : 'Copy Claude Code command'}
        </button>
        <button type="button" className="btn btn-secondary" onClick={() => void copy('generic', snippets.genericJson)}>
          {copied === 'generic' ? 'Copied generic' : 'Copy Claude Desktop / generic'}
        </button>
      </div>
      {!agentCapId ? <p className="muted">Create a strawman agent first to include an AgentCap bearer token in the snippet.</p> : null}
    </div>
  );
}

export function HostOpenModelCard({
  bridgeUrl,
  defaultPayout,
  network,
  onNotice,
  onError,
}: {
  bridgeUrl?: string;
  defaultPayout?: string;
  network: SuiNetwork;
  onNotice?: (msg: string | null) => void;
  onError?: (msg: string | null) => void;
}) {
  const [id, setId] = useState('my-ollama');
  const [model, setModel] = useState('llama3.2');
  const [engine, setEngine] = useState<ModelEngine>('ollama');
  const [endpointUrl, setEndpointUrl] = useState('https://');
  const [payoutAddress, setPayoutAddress] = useState(defaultPayout ?? '');
  const [price, setPrice] = useState('0.01');
  const [attested, setAttested] = useState(true);
  const [busy, setBusy] = useState(false);

  const register = async () => {
    setBusy(true);
    onError?.(null);
    try {
      const res = await fetch(`${workerOrigin(bridgeUrl)}/api/providers/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id,
          model,
          engine,
          endpointUrl,
          payoutAddress,
          priceUsdcPer1kTokens: price,
          selfHostedAttestation: attested,
          network: network === 'mainnet' ? 'sui:mainnet' : 'sui:testnet',
        }),
      });
      const body = await res.json() as { ok?: boolean; error?: string };
      if (!res.ok || body.ok === false) throw new Error(body.error || `Register failed (${res.status})`);
      onNotice?.('Open-weights host registered. Unpaid completions will 402 to your Sui payout address.');
    } catch (error) {
      onError?.(error instanceof Error ? error.message : 'Registration failed');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card host-model-card">
      <h2>Host Open Model (Earn USDC)</h2>
      <p className="muted">
        Register a self-hosted open-weights endpoint (Ollama, vLLM, llama.cpp, SGLang, or a Nautilus TEE). Callers pay you in zero-fee Sui USDC via x402. Consumer apps such as Claude, ChatGPT, or Cursor cannot be registered — that would break their ToS.
      </p>
      <div className="field"><label htmlFor="host-id">Host id</label><input id="host-id" name="host-id" value={id} onChange={(e) => setId(e.target.value)} /></div>
      <div className="field"><label htmlFor="host-model">Model</label><input id="host-model" name="host-model" value={model} onChange={(e) => setModel(e.target.value)} /></div>
      <div className="field">
        <label htmlFor="host-engine">Engine</label>
        <select id="host-engine" name="host-engine" value={engine} onChange={(e) => setEngine(e.target.value as ModelEngine)}>
          {MODEL_ENGINES.map((item) => <option key={item} value={item}>{item}</option>)}
        </select>
      </div>
      <div className="field"><label htmlFor="host-endpoint">HTTPS endpoint</label><input id="host-endpoint" name="host-endpoint" value={endpointUrl} onChange={(e) => setEndpointUrl(e.target.value)} placeholder="https://your-host.example/v1/chat/completions" /></div>
      <div className="field"><label htmlFor="host-payout">Payout (Sui address or .eth / .sui)</label><input id="host-payout" name="host-payout" value={payoutAddress} onChange={(e) => setPayoutAddress(e.target.value)} /></div>
      <div className="field"><label htmlFor="host-price">USDC per 1k tokens (min 0.01 or a 0.01 batch)</label><input id="host-price" name="host-price" value={price} onChange={(e) => setPrice(e.target.value)} /></div>
      <label className="chip" htmlFor="host-attested">
        <input id="host-attested" name="host-attested" type="checkbox" checked={attested} onChange={(e) => setAttested(e.target.checked)} />
        I attest this is my self-hosted open-weights endpoint
      </label>
      <button className="btn btn-primary btn-full" type="button" disabled={busy || !attested} onClick={() => void register()}>
        {busy ? 'Registering…' : 'Register host'}
      </button>
    </div>
  );
}
