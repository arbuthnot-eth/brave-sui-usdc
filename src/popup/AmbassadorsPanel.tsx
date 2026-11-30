import { useCallback, useEffect, useState } from 'react';
import { getConfiguredBridgeUrl } from '../shared/config';
import { formatUsdcFixed } from '../shared/usdc';
import type { AmbassadorProfile, BountyClaim } from '../shared/ambassadors';

function workerOrigin(bridgeUrl?: string): string {
  return (bridgeUrl || getConfiguredBridgeUrl()).replace(/\/+$/, '');
}

function short(value: string): string {
  if (value.length <= 18) return value;
  return `${value.slice(0, 10)}…${value.slice(-6)}`;
}

export function AmbassadorsPanel({
  bridgeUrl,
  onError,
  onNotice,
  onPreparePayout,
}: {
  bridgeUrl?: string;
  onError: (message: string | null) => void;
  onNotice: (message: string | null) => void;
  onPreparePayout: (recipient: string, amountUsdc: string, resolvedSuiAddress: string) => void;
}) {
  const [ambassadors, setAmbassadors] = useState<AmbassadorProfile[]>([]);
  const [bounties, setBounties] = useState<BountyClaim[]>([]);
  const [busy, setBusy] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    const res = await fetch(`${workerOrigin(bridgeUrl)}/api/ambassadors`);
    const body = await res.json() as { ok?: boolean; ambassadors?: AmbassadorProfile[]; bounties?: BountyClaim[]; error?: string };
    if (!res.ok || body.ok === false) throw new Error(body.error || 'Could not load ambassadors');
    setAmbassadors(body.ambassadors ?? []);
    setBounties(body.bounties ?? []);
  }, [bridgeUrl]);

  useEffect(() => {
    void refresh().catch((error: unknown) => onError(error instanceof Error ? error.message : 'Ambassador load failed'));
  }, [refresh, onError]);

  const prepare = async (bounty: BountyClaim) => {
    setBusy(bounty.id);
    onError(null);
    try {
      const res = await fetch(`${workerOrigin(bridgeUrl)}/api/bounties/${encodeURIComponent(bounty.id)}/prepare-payout`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      const body = await res.json() as {
        ok?: boolean;
        error?: string;
        plan?: { resolvedSuiAddress: string; amountUsdc: string; recipientAlias: string; autoSign: boolean };
      };
      if (!res.ok || !body.plan) throw new Error(body.error || 'Could not prepare payout');
      onPreparePayout(body.plan.resolvedSuiAddress, body.plan.amountUsdc, body.plan.resolvedSuiAddress);
      onNotice('Payout draft ready — review and approve with Passkey, Brave Wallet, or WaaP. Nothing is signed yet.');
      await refresh();
    } catch (error) {
      onError(error instanceof Error ? error.message : 'Prepare payout failed');
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="card ambassadors-card">
      <h2>Ambassadors</h2>
      <p className="muted">
        Cross-chain bounty payouts for open-source Brave Wallet work. Prepare a zero-fee USDC draft, then approve it yourself. Audit receipts are ready to pin to Walrus for bookkeeping.
      </p>
      {!ambassadors.length ? <p className="muted">No ambassadors registered yet.</p> : null}
      {ambassadors.map((ambassador) => (
        <div className="file-row" key={ambassador.handle}>
          <div>
            <div>@{ambassador.handle} <span className="chip chip-on">{ambassador.chains.join(' · ')}</span></div>
            <div className="muted">{ambassador.ensOrSuiAlias}{ambassador.resolvedSuiAddress ? ` → ${short(ambassador.resolvedSuiAddress)}` : ''}</div>
            <div className="muted">GitHub {ambassador.githubUsername}</div>
          </div>
        </div>
      ))}
      <h3 className="ambassadors-sub">PR bounties</h3>
      {!bounties.length ? <p className="muted">No bounties yet.</p> : null}
      {bounties.map((bounty) => (
        <div className="file-row" key={bounty.id}>
          <div>
            <div>@{bounty.ambassadorHandle} <span className={`chip ${bounty.status === 'paid' ? 'chip-on' : ''}`}>{bounty.status.replace(/_/g, ' ')}</span></div>
            <div className="muted">{formatUsdcFixed(BigInt(bounty.amountUsdcUnits), 2)} USDC</div>
            <a className="citation-link" href={bounty.prUrl} target="_blank" rel="noreferrer">{bounty.prUrl.replace('https://github.com/', '')}</a>
          </div>
          {bounty.status !== 'paid' ? (
            <button
              type="button"
              className="btn btn-primary"
              disabled={Boolean(busy)}
              onClick={() => void prepare(bounty)}
            >
              {busy === bounty.id ? 'Preparing…' : 'Prepare Zero-Fee Payout'}
            </button>
          ) : null}
        </div>
      ))}
    </div>
  );
}
