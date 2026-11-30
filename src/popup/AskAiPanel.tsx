import { useCallback, useEffect, useMemo, useState } from 'react';
import { getConfiguredBridgeUrl, type SuiNetwork } from '../shared/config';
import type { PublicGasIkaTank } from '../shared/gas-tank';
import {
  isAllowedLocalInferenceUrl,
  privacyModeFor,
  runLocalAiTurn,
  type AiBackend,
  type AiCitation,
  type AiToolResult,
  type AiTurnResult,
  type LocalAiContext,
} from '../shared/local-ai';
import type { IkaStatus } from '../shared/messages';
import { loadVaultState } from '../shared/vault-store';
import type { StoredFirewall } from '../shared/walletFirewall';
import { GoogleStrawmanPanel } from './GoogleStrawmanPanel';
import { UseAnywhereMcpCard } from './McpAndHostCards';

interface Props {
  owner: string;
  network: SuiNetwork;
  bridgeUrl?: string;
  tank?: PublicGasIkaTank | null;
  ika?: IkaStatus;
  aliases?: Array<{ name: string; address: string; kind?: string }>;
  firewall?: StoredFirewall | null;
  onError: (message: string | null) => void;
  onNotice?: (message: string | null) => void;
  onReviewPayment?: (input: { recipient: string; amount: string; resolved?: string }) => void;
}

interface ChatLine {
  role: 'user' | 'assistant';
  text: string;
  citations?: AiCitation[];
  tools?: AiToolResult[];
  privacy?: string;
}

const BACKEND_OPTIONS: Array<{ id: AiBackend; label: string }> = [
  { id: 'local-retrieval', label: 'Offline Local' },
  { id: 'local-ollama', label: 'Local Gemma/Ollama' },
  { id: 'worker-ai', label: 'Atlas Edge Plane' },
];

function workerOrigin(bridgeUrl?: string): string {
  return (bridgeUrl || getConfiguredBridgeUrl()).replace(/\/+$/, '');
}

export function AskAiPanel({ owner, network, bridgeUrl, tank, ika, aliases, firewall, onError, onNotice, onReviewPayment }: Props) {
  const [backend, setBackend] = useState<AiBackend>('local-retrieval');
  const [inferenceUrl, setInferenceUrl] = useState('http://127.0.0.1:11434');
  const [shareVault, setShareVault] = useState(false);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [lines, setLines] = useState<ChatLine[]>([]);
  const [edgeStatus, setEdgeStatus] = useState<{ colo?: string; durableObjects?: boolean; workersAi?: boolean; name?: string; service?: string } | null>(null);
  const [context, setContext] = useState<LocalAiContext>({ owner, network, tank, aliases });

  const privacy = useMemo(() => privacyModeFor(backend), [backend]);

  useEffect(() => {
    if (backend !== 'worker-ai') return;
    let cancelled = false;
    void fetch(`${workerOrigin(bridgeUrl)}/api/cf/edge-status`)
      .then((res) => res.ok ? res.json() : null)
      .then((body) => { if (!cancelled && body) setEdgeStatus(body); })
      .catch(() => { /* badge is optional when Atlas is offline */ });
    return () => { cancelled = true; };
  }, [backend, bridgeUrl]);

  const refreshContext = useCallback(async () => {
    const vault = await loadVaultState(owner, network);
    const ikaAddresses = (ika?.addresses ?? []).map((row) => ({
      id: `${row.chain}:${row.address}`,
      address: row.address,
      label: row.name || row.chain,
    }));
    if (ika?.dwalletId && ika.ethAddress) {
      ikaAddresses.push({ id: ika.dwalletId, address: ika.ethAddress, label: 'Ika dWallet' });
    }
    setContext({
      owner,
      network,
      vault,
      tank,
      aliases,
      ikaAddresses,
    });
  }, [owner, network, tank, ika, aliases]);

  useEffect(() => {
    void refreshContext();
  }, [refreshContext]);

  async function send(): Promise<void> {
    const message = draft.trim();
    if (!message || busy) return;
    setDraft('');
    setBusy(true);
    onError(null);
    setLines((prev) => [...prev, { role: 'user', text: message }]);
    try {
      let result: AiTurnResult;
      if (backend === 'worker-ai') {
        const res = await fetch(`${workerOrigin(bridgeUrl)}/api/ai/chat`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            message,
            owner,
            network,
            agentCapId: context.vault?.agents.find((a) => !a.revoked)?.agentCapId,
            shareVaultWithWorker: shareVault,
            aliases,
            ikaAddresses: context.ikaAddresses,
            memoryNotes: shareVault ? context.memoryNotes : undefined,
          }),
        });
        const body = await res.json() as AiTurnResult & { error?: string; ok?: boolean };
        if (!res.ok) throw new Error(body.error || `Worker AI HTTP ${res.status}`);
        result = body;
      } else {
        if ((backend === 'local-ollama' || backend === 'local-openai') && !isAllowedLocalInferenceUrl(inferenceUrl)) {
          throw new Error('Inference URL is not on the localhost allowlist.');
        }
        result = await runLocalAiTurn({
          message,
          backend,
          context,
          inferenceUrl,
          workerUrl: workerOrigin(bridgeUrl),
        });
      }
      setLines((prev) => [...prev, {
        role: 'assistant',
        text: result.answer,
        citations: result.citations,
        tools: result.tools,
        privacy: result.privacy.label,
      }]);
    } catch (error) {
      const text = error instanceof Error ? error.message : 'Ask AI failed.';
      onError(text);
      setLines((prev) => [...prev, { role: 'assistant', text: `I could not complete that turn: ${text}` }]);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
    <UseAnywhereMcpCard
      bridgeUrl={bridgeUrl}
      agentCapId={context.vault?.agents.find((agent) => !agent.revoked)?.agentCapId}
      onError={onError}
    />
    <div className="card ask-ai">
      <div className="ask-ai-head">
        <div>
          <h2>Ask AI</h2>
          <p className="muted">Local-first answers with cited Walrus blobs. Agents never auto-sign USDC.</p>
        </div>
        <span className={`privacy-badge privacy-${privacy.id}`}>{privacy.label}</span>
      </div>

      <div className="ask-ai-controls">
        <label htmlFor="ask-ai-backend">
          Backend
          <select id="ask-ai-backend" name="ask-ai-backend" value={backend} onChange={(e) => setBackend(e.target.value as AiBackend)}>
            {BACKEND_OPTIONS.map((opt) => <option key={opt.id} value={opt.id}>{opt.label}</option>)}
          </select>
        </label>
        {backend === 'local-ollama' || backend === 'local-openai' ? (
          <label htmlFor="ask-ai-inference-url">
            Local inference URL
            <input id="ask-ai-inference-url" name="ask-ai-inference-url" value={inferenceUrl} onChange={(e) => setInferenceUrl(e.target.value)} placeholder="http://127.0.0.1:11434" />
          </label>
        ) : null}
        {backend === 'worker-ai' ? (
          <label className="chip" htmlFor="ask-ai-share-vault">
            <input id="ask-ai-share-vault" name="ask-ai-share-vault" type="checkbox" checked={shareVault} onChange={(e) => setShareVault(e.target.checked)} />
            Share vault context with the Worker
          </label>
        ) : null}
        
        {backend === 'worker-ai' ? (
          <p className="edge-badge" aria-live="polite">
            <b>{edgeStatus?.name || 'Atlas'}</b>
            <span>colo {edgeStatus?.colo || 'local'}</span>
            <span>{edgeStatus?.durableObjects ? 'SQLite DO' : 'KV fallback'}</span>
            <span>{edgeStatus?.workersAi ? 'Workers AI' : 'AI binding pending'}</span>
          </p>
        ) : null}
      </div>

      <div className="ask-ai-log" aria-live="polite">
        {lines.length === 0 ? (
          <p className="muted">Try “search my vault for travel docs”, “check the gas tank”, “lookup vitalik.eth”, or “pay an x402 resource”.</p>
        ) : null}
        {lines.map((line, i) => (
          <div key={`${line.role}-${i}`} className={`ask-bubble ask-${line.role}`}>
            <div className="ask-bubble-text">{line.text}</div>
            {line.tools && line.tools.length > 0 ? (
              <div className="tool-cards">
                {line.tools.map((tool, j) => (
                  <div key={`${tool.name}-${j}`} className={`tool-card ${tool.ok ? 'ok' : 'fail'}`}>
                    <strong>{tool.name}</strong>
                    <span>{tool.summary}</span>
                  </div>
                ))}
              </div>
            ) : null}
            {line.citations && line.citations.length > 0 ? (
              <ul className="citation-list">
                {line.citations.map((cite) => (
                  <li key={cite.id}>
                    <span>{cite.title}</span>
                    {cite.walrusBlobId ? (
                      <button type="button" className="citation-link" onClick={() => void navigator.clipboard.writeText(cite.walrusBlobId!)}>
                        Walrus {cite.walrusBlobId.slice(0, 10)}…
                      </button>
                    ) : null}
                    {cite.timestampMs ? <span className="muted">{new Date(cite.timestampMs).toISOString()}</span> : null}
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        ))}
      </div>

      <form
        className="ask-ai-form"
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
      >
        <input
          id="ask-ai-input"
          name="ask-ai-input"
          aria-label="Ask Atlas or local AI"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="Ask about your vault, tank, aliases, or an x402 paywall"
          disabled={busy}
        />
        <button className="btn btn-primary" type="submit" disabled={busy || !draft.trim()}>
          {busy ? 'Thinking…' : 'Ask'}
        </button>
      </form>
    </div>
    {onReviewPayment ? (
      <GoogleStrawmanPanel
        owner={owner}
        network={network}
        bridgeUrl={bridgeUrl}
        firewall={firewall}
        onError={onError}
        onNotice={onNotice}
        onReviewPayment={onReviewPayment}
      />
    ) : null}
    </>
  );
}
