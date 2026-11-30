import { useMemo, useState } from 'react';
import { getConfiguredBridgeUrl, type SuiNetwork } from '../shared/config';
import {
  GOOGLE_STRAWMAN_MODELS,
  RENTAL_DURATIONS,
  RENTAL_PRICE_USDC,
  quoteGoogleStrawman,
  type StrawmanQuote,
  type StrawmanTarget,
} from '../shared/google-strawman';
import { MODEL_ENGINES } from '../shared/model-router';
import { DEFAULT_WORKERS_AI_GEMMA, WORKERS_AI_ENGINE, catalogWorkersAiGemma } from '../shared/workers-ai-gemma';
import { firewallBadge, type StoredFirewall } from '../shared/walletFirewall';

interface Props {
  owner: string;
  network: SuiNetwork;
  bridgeUrl?: string;
  firewall?: StoredFirewall | null;
  onError: (message: string | null) => void;
  onNotice?: (message: string | null) => void;
  onReviewPayment: (input: { recipient: string; amount: string; resolved?: string }) => void;
}

export function GoogleStrawmanPanel({
  owner,
  network,
  bridgeUrl,
  firewall,
  onError,
  onNotice,
  onReviewPayment,
}: Props) {
  const [mode, setMode] = useState<'inference' | 'rental'>('inference');
  const [target, setTarget] = useState<StrawmanTarget>('local-gemma');
  const [model, setModel] = useState<string>('gemma-3-12b-it');
  const [engine, setEngine] = useState<string>('ollama');
  const [duration, setDuration] = useState<'15m' | '1h' | '4h'>('1h');
  const [maxTokens, setMaxTokens] = useState('1024');
  const [busy, setBusy] = useState(false);
  const [quote, setQuote] = useState<Extract<StrawmanQuote, { ok: true }> | null>(null);

  const origin = useMemo(() => (bridgeUrl || getConfiguredBridgeUrl()).replace(/\/+$/, ''), [bridgeUrl]);

  const requestQuote = async () => {
    onError(null);
    setBusy(true);
    try {
      const path = mode === 'rental' ? '/api/rentals/quote' : '/api/inference/quote';
      const res = await fetch(`${origin}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          mode,
          target,
          model,
          engine,
          duration,
          maxTokens: Number(maxTokens) || 1024,
          from: owner,
          network,
          knownAddresses: [owner],
        }),
      });
      const data = await res.json() as StrawmanQuote;
      if (!data.ok) {
        setQuote(null);
        onError(data.error);
        return;
      }
      setQuote(data);
      if (data.firewall) onNotice?.(firewallBadge(data.firewall).label);
    } catch (err) {
      // Local preview if the worker is unreachable.
      const local = quoteGoogleStrawman({
        mode,
        target,
        model,
        engine,
        duration,
        maxTokens: Number(maxTokens) || 1024,
        from: owner,
        network,
        knownAddresses: [owner],
        firewall,
      });
      if (!local.ok) {
        setQuote(null);
        onError(local.error);
        return;
      }
      setQuote(local);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card strawman-card">
      <h2>Pay for Inference / Rent Local (Google Strawman)</h2>
      <p className="muted">
        Pay-per-inference against self-hosted Gemma or Atlas (Cloudflare Workers AI), or lease a local/edge strawman slot, in zero-fee Circle USDC (iUSD rails).
        Official Gemini API keys stay on this device. Consumer Google subscriptions are never proxied.
      </p>
      <div className="fw-grid">
        <label htmlFor="strawman-mode">Mode
          <select id="strawman-mode" name="strawman-mode" value={mode} onChange={(e) => { setMode(e.target.value as 'inference' | 'rental'); setQuote(null); }}>
            <option value="inference">Pay-per-Inference</option>
            <option value="rental">Rent Local Slot</option>
          </select>
        </label>
        <label htmlFor="strawman-target">Target
          <select id="strawman-target" name="strawman-target" value={target} onChange={(e) => {
              const next = e.target.value as StrawmanTarget;
              setTarget(next);
              setQuote(null);
              if (next === 'cloudflare-workers-ai') {
                setModel(DEFAULT_WORKERS_AI_GEMMA);
                setEngine(WORKERS_AI_ENGINE);
              } else if (next === 'local-gemma') {
                setModel('gemma-3-12b-it');
                setEngine('ollama');
              }
            }}>
            <option value="local-gemma">Local Google Gemma Strawman</option>
            <option value="cloudflare-workers-ai">Atlas Edge — Cloudflare Workers AI Gemma</option>
            <option value="byo-gemini">BYO Official Gemini API Key (Local)</option>
          </select>
        </label>
      </div>
      {target === 'local-gemma' || target === 'cloudflare-workers-ai' ? (
        <div className="fw-grid">
          <label htmlFor="strawman-model">Model
            <select id="strawman-model" name="strawman-model" value={model} onChange={(e) => { setModel(e.target.value); setQuote(null); }}>
              {target === 'cloudflare-workers-ai'
                ? catalogWorkersAiGemma().map((item) => <option key={item.id} value={item.id}>{item.name}</option>)
                : GOOGLE_STRAWMAN_MODELS.map((id) => <option key={id} value={id}>{id}</option>)}
            </select>
          </label>
          <label htmlFor="strawman-engine">Engine
            <select id="strawman-engine" name="strawman-engine" value={engine} onChange={(e) => { setEngine(e.target.value); setQuote(null); }} disabled={target === 'cloudflare-workers-ai'}>
              {target === 'cloudflare-workers-ai'
                ? <option value={WORKERS_AI_ENGINE}>{WORKERS_AI_ENGINE}</option>
                : MODEL_ENGINES.map((id) => <option key={id} value={id}>{id}</option>)}
            </select>
          </label>
        </div>
      ) : null}
      {mode === 'rental' ? (
        <div className="field">
          <label>Lease duration</label>
          <div className="tip-amounts">
            {RENTAL_DURATIONS.map((d) => (
              <button
                key={d}
                type="button"
                className={`btn ${duration === d ? 'btn-primary' : 'btn-secondary'}`}
                onClick={() => { setDuration(d); setQuote(null); }}
              >
                {d} · {RENTAL_PRICE_USDC[d]} USDC
              </button>
            ))}
          </div>
        </div>
      ) : target === 'local-gemma' || target === 'cloudflare-workers-ai' ? (
        <div className="field">
          <label htmlFor="strawman-max-tokens">Max tokens</label>
          <input id="strawman-max-tokens" name="strawman-max-tokens" inputMode="numeric" value={maxTokens} onChange={(e) => setMaxTokens(e.target.value)} />
        </div>
      ) : (
        <p className="muted">The official Gemini key is never uploaded. Pay Google through AI Studio; this wallet does not collect a resale fee.</p>
      )}
      <button className="btn btn-secondary btn-full" type="button" disabled={busy} onClick={() => void requestQuote()}>
        {busy ? 'Quoting…' : 'Preview zero-fee USDC quote'}
      </button>
      {quote ? (
        <div className="lookup-result">
          <div className="lookup-name">{quote.billable ? `${quote.amountUsdc} USDC` : 'No Worker fee'}</div>
          <span className="nautilus-badge">$0.00 Gas Sponsored</span>
          <span className="nautilus-badge">autoSign: false</span>
          {quote.firewall ? (
            <span className={`safety-badge ${firewallBadge(quote.firewall).kind}${quote.firewall.decision === 'require-step-up' ? ' step-up' : ''}`}>{firewallBadge(quote.firewall).label}</span>
          ) : null}
          {quote.digest ? <p className="muted mono">Digest {quote.digest}</p> : <p className="muted">Intent digest is computed with your payer address included.</p>}
          {quote.note ? <p className="muted">{quote.note}</p> : null}
          {quote.billable && quote.payTo && quote.firewall?.decision !== 'block' ? (
            <button
              className="btn btn-primary btn-full"
              type="button"
              onClick={() => onReviewPayment({ recipient: quote.payTo!, amount: quote.amountUsdc, resolved: quote.payTo! })}
            >
              Review on confirmation sheet
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
