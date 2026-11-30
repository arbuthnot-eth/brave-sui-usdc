import { useCallback, useEffect, useMemo, useState } from 'react';
import { authMethodLabel, sessionAuthMethod } from '../shared/auth';
import { getConfiguredBridgeUrl, getDefaultNetwork, type SuiNetwork } from '../shared/config';
import { extCall } from '../shared/client';
import { pairBraveSolanaWithIkaDwallet } from '../shared/brave-solana';
import { displaySuiAlias, isEnsName, type EnsMultichainRecords, type EnsRecordStatus } from '../shared/ens';
import type { EnsLookupResult } from '../shared/ens-lookup';
import type { PublicGasIkaTank, TankTopUpQuote } from '../shared/gas-tank';
import type { EnsSyncPayload } from '../shared/ens-update';
import type { IkaStatus, SendResult, WalletSession } from '../shared/messages';
import { type CreatorDiscovery } from '../shared/creatorDiscovery';
import { detectAddressPoisoning, nameGuardBadge, validateNameForDisplay } from '../shared/name-guard';
import { buildPayLink } from '../shared/pay-link';
import { qrSvg } from '../shared/qr';
import { inspectGaslessUsdcTx, shortDigest, type InspectPreview } from '../shared/tx-inspect';
import { formatUsdcFixed, looksLikeSuins, parseUsdc } from '../shared/usdc';
import {
  evaluateWalletFirewall,
  firewallBadge,
  isTrustedRecipient,
  loadStoredFirewall,
  policyFromStored,
  recordSuccessfulSend,
  saveStoredFirewall,
  type StoredFirewall,
} from '../shared/walletFirewall';
import { AmbassadorsPanel } from './AmbassadorsPanel';
import { AskAiPanel } from './AskAiPanel';
import { AgentsPanel, MemoryPanel, VaultPanel } from './VaultViews';

type Mode = 'popup' | 'sidepanel' | 'onboarding';
type View = 'home' | 'send' | 'receive' | 'vault' | 'agents' | 'memory' | 'ask';

function shortAddress(address: string): string {
  if (address.length <= 14) return address;
  return `${address.slice(0, 8)}…${address.slice(-6)}`;
}

async function copyText(value: string): Promise<void> {
  await navigator.clipboard.writeText(value);
}

function ensStatusLabel(status: EnsRecordStatus): string {
  if (status === 'match') return 'matches Ika';
  if (status === 'ready') return 'ready to publish';
  if (status === 'mismatch') return 'differs from Ika';
  return 'not set';
}

function chainLabel(chain: string): string {
  if (chain === 'sui') return 'Sui';
  if (chain === 'eth') return 'EVM';
  if (chain === 'btc') return 'BTC';
  if (chain === 'sol') return 'SOL';
  return chain;
}

export function App({ mode }: { mode: Mode }) {
  const [session, setSession] = useState<WalletSession | null>(null);
  const [view, setView] = useState<View>('home');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [recipient, setRecipient] = useState('');
  const [amount, setAmount] = useState('');
  const [resolved, setResolved] = useState<string | null>(null);
  const [sendResult, setSendResult] = useState<SendResult | null>(null);
  const [confirmPreview, setConfirmPreview] = useState<InspectPreview | null>(null);
  const [confirmFirewall, setConfirmFirewall] = useState<ReturnType<typeof evaluateWalletFirewall> | null>(null);
  const [ikaBusy, setIkaBusy] = useState<string | null>(null);
  const [ensSync, setEnsSync] = useState<EnsSyncPayload | null>(null);
  const [ensSyncBusy, setEnsSyncBusy] = useState<string | null>(null);
  const [bridgeUrl, setBridgeUrl] = useState(session?.bridgeUrl ?? getConfiguredBridgeUrl());
  const [tank, setTank] = useState<PublicGasIkaTank | null>(null);
  const [tankQuote, setTankQuote] = useState<TankTopUpQuote | null>(null);
  const [tankBusy, setTankBusy] = useState<string | null>(null);
  const [tankBudget, setTankBudget] = useState('50');
  const [lookupInput, setLookupInput] = useState('');
  const [lookup, setLookup] = useState<EnsLookupResult | null>(null);
  const [lookupBusy, setLookupBusy] = useState<string | null>(null);
  const [creator, setCreator] = useState<CreatorDiscovery | null>(null);
  const [firewall, setFirewall] = useState<StoredFirewall | null>(null);
  const [payAmount, setPayAmount] = useState('1.00');
  const [payMemo, setPayMemo] = useState('');

  const refresh = useCallback(async () => {
    const next = await extCall<WalletSession>({ type: 'GET_SESSION' });
    setSession(next);
    return next;
  }, []);

  useEffect(() => {
    void refresh().then((s) => {
      if (s?.bridgeUrl) setBridgeUrl(s.bridgeUrl);
    }).catch((err: unknown) => {
      setError(err instanceof Error ? err.message : String(err));
    });
    const onChange = () => { void refresh(); };
    chrome.storage?.onChanged?.addListener(onChange);
    return () => chrome.storage?.onChanged?.removeListener(onChange);
  }, [refresh]);

  useEffect(() => {
    let cancelled = false;
    void loadStoredFirewall().then((stored) => {
      if (!cancelled) setFirewall(stored);
    });
    void extCall<CreatorDiscovery | null>({ type: 'GET_CREATOR_DISCOVERY' })
      .then((found) => {
        if (!cancelled) setCreator(found);
      })
      .catch(() => {
        if (!cancelled) setCreator(null);
      });
    return () => { cancelled = true; };
  }, [session?.account?.address, view]);

  useEffect(() => {
    if (!session?.account?.address) return;
    let cancelled = false;
    void extCall<{ alias?: { ensName?: string; suinsName?: string }; ensRecords?: EnsMultichainRecords }>({ type: 'RESOLVE_OWN_ALIAS' })
      .then((profile) => {
        if (cancelled) return;
        setSession((prev) => prev ? {
          ...prev,
          ensName: profile.alias?.ensName ?? prev.ensName,
          suinsName: profile.alias?.suinsName ?? prev.suinsName,
          ensRecords: profile.ensRecords ?? prev.ensRecords,
        } : prev);
      })
      .catch(() => {
        /* ENS lookup is optional and must not block the popup */
      });
    return () => { cancelled = true; };
  }, [session?.account?.address, session?.ika?.ethAddress]);

  useEffect(() => {
    if (!session?.account?.address) return;
    let cancelled = false;
    void extCall<{ tank?: PublicGasIkaTank | null }>({ type: 'GET_GAS_TANK' })
      .then((result) => {
        if (!cancelled) setTank(result.tank ?? null);
      })
      .catch(() => { /* tank is optional until configured */ });
    return () => { cancelled = true; };
  }, [session?.account?.address]);


  const configureTank = async () => {
    setError(null);
    setTankBusy('Configuring tank…');
    try {
      const usdc = BigInt(Math.round(Number(tankBudget || '0') * 1_000_000));
      if (usdc <= 0n) throw new Error('Enter a monthly USDC budget.');
      const result = await extCall<{ tank: PublicGasIkaTank }>({
        type: 'CONFIGURE_GAS_TANK',
        monthlyBudgetUsdcUnits: usdc.toString(),
        suiBps: 3000,
        ikaBps: 7000,
      });
      setTank(result.tank);
      const quote = await extCall<{ quote: TankTopUpQuote }>({ type: 'TANK_TOPUP_QUOTE', usdcUnits: usdc.toString() });
      setTankQuote(quote.quote);
      setNotice('Gas & IKA Tank configured. Approve the monthly USDC allowance, then record a top-up.');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setTankBusy(null);
    }
  };

  const applyTankTopUp = async () => {
    setError(null);
    setTankBusy('Recording top-up…');
    try {
      const usdc = tankQuote?.usdcInUnits ?? (BigInt(Math.round(Number(tankBudget || '0') * 1_000_000)).toString());
      const result = await extCall<{ tank: PublicGasIkaTank }>({ type: 'APPLY_TANK_TOPUP', usdcUnits: usdc });
      setTank(result.tank);
      setNotice('Top-up recorded. Linked aliases can spend SUI gas and IKA presigns from this tank.');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setTankBusy(null);
    }
  };


  const runLookup = async (value = lookupInput) => {
    const address = value.trim();
    if (!address) return;
    setError(null);
    setLookupBusy('Looking up…');
    try {
      const result = await extCall<EnsLookupResult>({ type: 'LOOKUP_ADDRESS', address });
      setLookup(result);
      if (result.name) setNotice(`Verified ${result.name}${result.primarySolanaAddress ? ' · primary Solana ready' : ''}.`);
    } catch (err) {
      setLookup(null);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLookupBusy(null);
    }
  };

  const connected = Boolean(session?.account?.address);
  const aliasName = session?.account?.address
    ? displaySuiAlias({
        address: session.account.address,
        ensName: session.ensName ?? session.account.ensName,
        suinsName: session.suinsName ?? session.account.suinsName,
      })
    : undefined;
  const ensRecords = session?.ensRecords;
  const units = session?.usdcBalanceUnits ? BigInt(session.usdcBalanceUnits) : 0n;
  const network: SuiNetwork = session?.network ?? getDefaultNetwork();
  const gasless = network === 'mainnet';
  const senderAddress = session?.account?.address ?? '';
  const recipientSafety = useMemo(() => {
    const value = recipient.trim();
    if (!value) return null;
    const isName = !value.startsWith('0x') && !value.startsWith('0X') && (
      value.includes('.') || value.includes('@') || value.includes('/')
    );
    const name = isName ? validateNameForDisplay(value) : null;
    const addressForPoison = resolved && resolved.startsWith('0x') ? resolved : (value.startsWith('0x') ? value : '');
    const poisoning = addressForPoison && senderAddress
      ? detectAddressPoisoning(addressForPoison, senderAddress)
      : 'none';
    return { name, poisoning };
  }, [recipient, resolved, senderAddress]);
  const recipientBlocked = Boolean(
    recipientSafety && (
      recipientSafety.name?.status === 'rejected' || recipientSafety.poisoning === 'high'
    ),
  );

  const connectWith = async (
    type: 'CONNECT_PASSKEY' | 'CONNECT_BRAVE_WALLET' | 'CONNECT_BRAVE_SOLANA' | 'CONNECT_WAAP',
    pending: string,
    success: string,
  ) => {
    setError(null);
    setBusy(pending);
    try {
      if (bridgeUrl.trim()) {
        await extCall({ type: 'SET_BRIDGE_URL', url: bridgeUrl.trim() });
      }
      const next = await extCall<WalletSession>({ type });
      setSession(next);
      if (type === 'CONNECT_BRAVE_SOLANA' && (next.solanaAddress || next.account?.solanaAddress)) {
        setNotice(success);
      } else if (next.connected) {
        setNotice(success);
      } else {
        setNotice('Complete sign-in in the HTTPS tab, then come back here.');
      }
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const disconnect = async () => {
    setError(null);
    setBusy('Signing out…');
    try {
      await extCall({ type: 'DISCONNECT' });
      setView('home');
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const changeNetwork = async (next: SuiNetwork) => {
    setError(null);
    const updated = await extCall<WalletSession>({ type: 'SET_NETWORK', network: next });
    setSession(updated);
    try {
      const ika = await extCall<IkaStatus>({ type: 'GET_IKA_STATUS' });
      setSession((prev) => (prev ? { ...prev, ika } : prev));
    } catch {
      /* Ika status is optional when switching networks */
    }
  };

  const resolveIfNeeded = async () => {
    if (!looksLikeSuins(recipient) && !isEnsName(recipient)) {
      setResolved(null);
      return;
    }
    try {
      setError(null);
      const result = await extCall<{ address: string }>({ type: 'RESOLVE_RECIPIENT', input: recipient });
      setResolved(result.address);
    } catch (err) {
      setResolved(null);
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const linkEns = async (value: string) => {
    const trimmed = value.trim();
    if (trimmed && !isEnsName(trimmed)) {
      setError('Enter a valid ENS name (for example name.eth).');
      return;
    }
    try {
      const profile = await extCall<{ alias?: { ensName?: string; suinsName?: string }; ensRecords?: EnsMultichainRecords }>({
        type: 'LINK_ENS_NAME',
        name: trimmed || null,
      });
      setSession((prev) => prev ? {
        ...prev,
        ensName: profile.alias?.ensName,
        suinsName: profile.alias?.suinsName ?? prev.suinsName,
        ensRecords: profile.ensRecords ?? prev.ensRecords,
      } : prev);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const prepareEnsSync = async () => {
    setError(null);
    setEnsSyncBusy('Preparing ENS sync…');
    try {
      const payload = await extCall<EnsSyncPayload>({ type: 'PREPARE_ENS_SYNC' });
      setEnsSync(payload);
    } catch (err) {
      setEnsSync(null);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setEnsSyncBusy(null);
    }
  };

  const copyEnsSync = async () => {
    if (!ensSync) return;
    try {
      await copyText(ensSync.copyText);
      setNotice('Copied resolver address and calldata.');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const submitEnsWithBraveWallet = async () => {
    if (!ensSync) return;
    const eth = (window as unknown as { ethereum?: { request: (args: { method: string; params?: unknown[] }) => Promise<unknown> } }).ethereum;
    if (!eth?.request) {
      setError('Brave Wallet is not available in this popup. Copy the calldata and approve it in Brave Wallet instead.');
      return;
    }
    setEnsSyncBusy('Requesting Brave Wallet approval…');
    setError(null);
    try {
      const accounts = await eth.request({ method: 'eth_requestAccounts' }) as string[];
      const tx = { ...ensSync.ethSendTransaction, from: ensSync.ethSendTransaction.from ?? accounts[0] };
      const hash = await eth.request({ method: 'eth_sendTransaction', params: [tx] });
      setNotice(`ENS sync submitted: ${String(hash)}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setEnsSyncBusy(null);
    }
  };

  const evaluateFirewallFor = (toAddress: string, amountUsdc: string) => {
    const stored = firewall;
    const firstTime = !isTrustedRecipient(toAddress, stored?.trustedRecipients ?? []);
    const policy = policyFromStored(stored, firstTime);
    // Include the user's own address as a poisoning reference.
    if (session?.account?.address && !policy.trustedRecipients.includes(session.account.address)) {
      policy.trustedRecipients = [...policy.trustedRecipients, session.account.address];
    }
    return evaluateWalletFirewall({
      amountBaseUnits: parseUsdc(amountUsdc),
      target: '0x2::balance::send_funds',
      recipient: toAddress,
      policy,
    });
  };

  const reviewSend = async (override?: { recipient: string; amount: string; resolved?: string | null }) => {
    const to = override?.recipient ?? recipient;
    const amt = override?.amount ?? amount;
    if (override) {
      setRecipient(to);
      setAmount(amt);
      if (override.resolved) setResolved(override.resolved);
      setView('send');
    }
    setError(null);
    setSendResult(null);
    setBusy('Inspecting transfer…');
    try {
      if (recipientBlocked && !override) {
        setError('Fix the recipient warning before reviewing this transfer.');
        return;
      }
      parseUsdc(amt);
      let resolvedAddress = override?.resolved ?? resolved;
      if (looksLikeSuins(to) || isEnsName(to)) {
        const result = await extCall<{ address: string }>({ type: 'RESOLVE_RECIPIENT', input: to });
        resolvedAddress = result.address;
        setResolved(resolvedAddress);
      } else {
        resolvedAddress = to.trim();
      }
      const payload = {
        sender: session!.account!.address,
        recipient: to.trim(),
        recipientAddress: resolvedAddress ?? undefined,
        amount: amt,
        network,
        rejectSelfTransfer: true,
        knownAddresses: [session!.account!.address],
      };
      const local = inspectGaslessUsdcTx(payload);
      if (!local.ok) {
        setConfirmPreview(null);
        setConfirmFirewall(null);
        setError(local.error);
        return;
      }
      let next = local.preview;
      const base = (session?.bridgeUrl ?? bridgeUrl ?? getConfiguredBridgeUrl()).replace(/\/$/, '');
      if (base) {
        try {
          const res = await fetch(`${base}/api/tx/inspect`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
          });
          const data = await res.json() as { ok?: boolean; error?: string; preview?: InspectPreview };
          if (data.ok && data.preview) {
            next = data.preview;
          } else if (data && data.ok === false) {
            setConfirmPreview(null);
            setConfirmFirewall(null);
            setError(data.error ?? 'The worker rejected this transfer.');
            return;
          }
        } catch {
          // Local preview is authoritative when the worker is unreachable.
        }
      }
      setConfirmPreview(next);
      setConfirmFirewall(evaluateFirewallFor(resolvedAddress ?? to.trim(), amt));
    } catch (err) {
      setConfirmPreview(null);
      setConfirmFirewall(null);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const rejectSend = () => {
    setConfirmPreview(null);
    setConfirmFirewall(null);
    setError(null);
    setNotice(null);
  };

  const send = async () => {
    if (!confirmPreview) {
      setError('Review and approve this transfer before signing.');
      return;
    }
    setError(null);
    setSendResult(null);
    setBusy('Waiting for your approval…');
    try {
      const result = await extCall<SendResult>({ type: 'SEND_USDC', recipient, amount });
      setSendResult(result);
      setConfirmPreview(null);
      setConfirmFirewall(null);
      const paid = parseUsdc(amount);
      const nextFirewall = recordSuccessfulSend(firewall ?? await loadStoredFirewall(), confirmPreview.recipient, paid);
      setFirewall(nextFirewall);
      await saveStoredFirewall(nextFirewall);
      setNotice(result.gasless ? 'Sent with no network fee.' : 'Sent. A sponsor or network fee may have applied.');
      setAmount('');
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const provisionIka = async (curve: 'secp256k1' | 'ed25519' = 'secp256k1') => {
    setError(null);
    setIkaBusy(curve === 'ed25519' ? 'Creating a Solana dWallet…' : 'Creating a Bitcoin / Ethereum dWallet…');
    try {
      const ika = await extCall<IkaStatus>({ type: 'PROVISION_IKA', curve });
      setSession((prev) => (prev ? { ...prev, ika } : prev));
      setNotice('Ika dWallet is ready for multi-chain addresses.');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setIkaBusy(null);
    }
  };

  const ika = session?.ika;
  const title = useMemo(() => {
    if (view === 'send') return confirmPreview ? 'Confirm send' : 'Send USDC';
    if (view === 'receive') return 'Receive USDC';
    if (view === 'vault') return 'Vault';
    if (view === 'agents') return 'Agents';
    if (view === 'memory') return 'Memory';
    if (view === 'ask') return 'Ask AI';
    return 'Brave Shield Agents';
  }, [view, confirmPreview]);

  if (!session && !error) {
    return (
      <div className="app" data-mode={mode}>
        <div className="hero"><p>Loading your wallet…</p></div>
      </div>
    );
  }

  if (!connected) {
    return (
      <div className="app" data-mode={mode}>
        <div className="topbar">
          <div className="brand"><span className="logo" aria-hidden="true">🛡</span> Brave Shield Agents</div>
          <select id="network-signed-out" name="network" className="network" aria-label="Network" value={network} onChange={(e) => void changeNetwork(e.target.value as SuiNetwork)}>
            <option value="mainnet">Mainnet</option>
            <option value="testnet">Testnet</option>
          </select>
        </div>
        <div className="hero">
          <h1>Brave Shield Agents.</h1>
          <p>Browser-native privacy and wallet-firewall shields for autonomous agents. Zero-fee Sui USDC, biometric sign-in, and human-approved confirmation sheets — no auto-sign, no seed phrase, no cookies.</p>
        </div>
        <div className="card">
          <div className="field">
            <label htmlFor="atlas-url">Atlas URL (Cloudflare Edge Plane or local wrangler)</label>
            <input
              id="atlas-url"
              name="atlas-url"
              value={bridgeUrl}
              placeholder="https://atlas.imbibed.workers.dev"
              autoComplete="url"
              onChange={(e) => setBridgeUrl(e.target.value)}
            />
            <span className="muted">Passkeys and Wallet Standard need this HTTPS origin. Use http://localhost:8787 for local wrangler.</span>
          </div>
        </div>
        <div className="socials">
          <button
            className="btn btn-primary"
            disabled={Boolean(busy)}
            onClick={() => void connectWith('CONNECT_PASSKEY', 'Opening the HTTPS passkey bridge…', 'Signed in with a Brave passkey. The private key never leaves the authenticator.')}
          >
            {busy ? <span className="spinner" /> : null}
            {busy ?? 'Continue with Passkey'}
          </button>
          <span className="muted" style={{ textAlign: 'center' }}>Biometric sign-in in Brave — no seed phrase, no cookies</span>
          <button
            className="btn btn-secondary"
            disabled={Boolean(busy)}
            onClick={() => void connectWith('CONNECT_BRAVE_WALLET', 'Looking for Brave Wallet and other Sui wallets…', 'Connected a Sui wallet. Approve sends in that wallet when prompted.')}
          >
            Connect Brave Wallet
          </button>
          <button
            className="btn btn-secondary"
            disabled={Boolean(busy)}
            onClick={() => void connectWith('CONNECT_BRAVE_SOLANA', 'Looking for Brave Wallet Solana…', 'Brave Solana is connected as an Ika seed-signer. The user-share seed stays in the HTTPS tab only.')}
          >
            Connect Brave Solana
          </button>
          <button
            className="btn btn-secondary"
            disabled={Boolean(busy)}
            onClick={() => void connectWith('CONNECT_WAAP', 'Opening the HTTPS WaaP bridge…', 'Signed in with WaaP. Keys stay in the official WaaP iframe — this extension never sees a seed phrase.')}
          >
            Continue with WaaP
          </button>
        </div>
        <div className="card">
          <h2>What you get</h2>
          <p className="muted">
            Circle USDC on Sui, protocol-level gasless transfers (minimum 0.01), SuiNS names, and Ika dWallets for Bitcoin, Ethereum, and Solana readiness.
          </p>
        </div>
        {error ? <div className="error">{error}</div> : null}
      </div>
    );
  }

  return (
    <div className="app" data-mode={mode}>
      <div className="topbar">
        <div className="brand"><span className="logo">$</span> {title}</div>
        <select className="network" value={network} onChange={(e) => void changeNetwork(e.target.value as SuiNetwork)}>
          <option value="mainnet">Mainnet</option>
          <option value="testnet">Testnet</option>
        </select>
      </div>

      <nav className="tabs" aria-label="Wallet sections">
        <div className="tab-group">
          <span className="tab-group-label">Web3</span>
          <div className="tab-row">
            {([
              ['home', 'Home'],
              ['send', 'Send'],
              ['receive', 'Receive'],
            ] as const).map(([id, label]) => (
              <button
                key={id}
                type="button"
                className={`tab ${view === id ? 'active' : ''}`}
                onClick={() => { setView(id); setError(null); setSendResult(null); setConfirmPreview(null); }}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
        <div className="tab-group tab-group-optional">
          <span className="tab-group-label">Web4 Optional</span>
          <div className="tab-row">
            {([
              ['vault', 'Vault'],
              ['agents', 'Agents'],
              ['memory', 'Memory'],
              ['ask', 'Ask AI'],
            ] as const).map(([id, label]) => (
              <button
                key={id}
                type="button"
                className={`tab ${view === id ? 'active' : ''}`}
                onClick={() => { setView(id); setError(null); setSendResult(null); setConfirmPreview(null); }}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      </nav>

      {view === 'home' ? (
        <>
          <div className="balance-card">
            <div className="balance-label">USDC balance</div>
            <div className="balance">{formatUsdcFixed(units, 2)}<small>USDC</small></div>
            <div className="addr-row">
              <span>
                {aliasName && aliasName !== session!.account!.address ? (
                  <>
                    <strong className="alias-name">{aliasName}</strong>
                    <span className="mono addr-sub">{shortAddress(session!.account!.address)}</span>
                  </>
                ) : shortAddress(session!.account!.address)}
              </span>
              <button type="button" onClick={() => void copyText(session!.account!.address)}>Copy</button>
            </div>
            <div className="badge-row">
              <div className="badge">
                <i />
                {gasless ? 'No network fee' : 'Testnet — sponsor fallback available'}
              </div>
              <div className="badge auth-badge" data-method={sessionAuthMethod(session)}>
                {authMethodLabel(sessionAuthMethod(session))}
              </div>
            </div>
          </div>
          <div className="actions">
            <button className="btn btn-primary" onClick={() => setView('send')}>Send</button>
            <button className="btn btn-secondary" onClick={() => setView('receive')}>Receive</button>
          </div>
          {creator ? (
            <div className="card tip-bar">
              <h2>Micro-tip this page</h2>
              <p className="muted">
                {creator.title ? <strong>{creator.title} — </strong> : null}
                {creator.recipientInput} · zero-fee Circle USDC · $0.00 Gas Sponsored
              </p>
              {creator.nameGuard ? (
                <span className={`safety-badge ${nameGuardBadge(creator.nameGuard).kind}`}>
                  {nameGuardBadge(creator.nameGuard).label}
                </span>
              ) : (
                <span className="safety-badge verified">Verified recipient</span>
              )}
              <div className="tip-amounts">
                {creator.amounts.map((tip) => (
                  <button
                    key={tip}
                    type="button"
                    className="btn btn-primary"
                    disabled={Boolean(busy)}
                    onClick={() => void reviewSend({ recipient: creator.recipientInput, amount: tip, resolved: creator.recipientAddress })}
                  >
                    ${tip}
                  </button>
                ))}
              </div>
              <p className="muted">Opens the Human-Verified Confirmation Sheet. WaaP, a passkey, or Brave Wallet can sign — nothing is signed automatically.</p>
            </div>
          ) : null}
          <div className="card">
            <h2>Ika dWallets</h2>
            <p className="muted">
              Multi-chain addresses controlled by your Sui alias{aliasName && aliasName !== session!.account!.address ? ` (${aliasName})` : ''}.
              USDC on Sui is signed by your passkey, Brave Wallet, or WaaP; Ika derives BTC, ETH, and SOL under that same owner.
            </p>
            {ika?.btcAddress ? (
              <div className="chain-row"><span>Bitcoin</span><span className="mono">{shortAddress(ika.btcAddress)}</span></div>
            ) : null}
            {ika?.ethAddress ? (
              <div className="chain-row"><span>Ethereum</span><span className="mono">{shortAddress(ika.ethAddress)}</span></div>
            ) : null}
            {ika?.solAddress ? (
              <div className="chain-row"><span>Solana</span><span className="mono">{shortAddress(ika.solAddress)}</span></div>
            ) : null}
            {!ika?.btcAddress ? (
              <button className="btn btn-secondary btn-full" disabled={Boolean(ikaBusy)} onClick={() => void provisionIka('secp256k1')}>
                {ikaBusy ?? 'Enable Bitcoin & Ethereum'}
              </button>
            ) : null}
            {!ika?.solAddress ? (
              <button className="btn btn-secondary btn-full" disabled={Boolean(ikaBusy)} onClick={() => void provisionIka('ed25519')}>
                {ikaBusy ?? 'Enable Solana'}
              </button>
            ) : null}
            {ensRecords ? (
              <div className="ens-records">
                <div className="ens-records-label">ENSIP-9 records {ensRecords.alias ? `for ${ensRecords.alias}` : ''}</div>
                {ensRecords.records.filter((r) => r.expected || r.actual).map((record) => (
                  <div key={record.chain} className={`ens-chip ${record.status}`}>
                    <span>{chainLabel(record.chain)} {record.coinType}</span>
                    <span>{ensStatusLabel(record.status)}</span>
                  </div>
                ))}
                {ensRecords.readyToPublish && ensRecords.resolver ? (
                  <>
                    <p className="muted">ENS is ready to publish or sync the Sui-controlled Ika addresses.</p>
                    <button
                      className="btn btn-primary btn-full"
                      disabled={Boolean(ensSyncBusy)}
                      onClick={() => void prepareEnsSync()}
                    >
                      {ensSyncBusy ?? 'Sync ENS records'}
                    </button>
                  </>
                ) : ensRecords.readyToPublish ? (
                  <p className="muted">ENS is ready to sync once the name’s Public Resolver address is resolved.</p>
                ) : null}
                {ensRecords.allMatch ? (
                  <p className="muted">All linked ENS coin records match this Sui alias.</p>
                ) : null}
                {ensSync ? (
                  <div className="ens-sync">
                    <p className="muted mono">to {ensSync.resolver}</p>
                    <button className="btn btn-secondary btn-full" type="button" onClick={() => void copyEnsSync()}>
                      Copy calldata
                    </button>
                    <button className="btn btn-secondary btn-full" type="button" disabled={Boolean(ensSyncBusy)} onClick={() => void submitEnsWithBraveWallet()}>
                      Approve in Brave Wallet
                    </button>
                    {ika?.ethAddress && ika.readyToSign ? (
                      <p className="muted">{ensSync.ika.note}</p>
                    ) : (
                      <p className="muted">You can approve this in Brave Wallet before the Ika EVM dWallet is funded with ETH for gas.</p>
                    )}
                  </div>
                ) : null}
              </div>
            ) : null}
            <div className="field ens-link-field">
              <label htmlFor="tank-ens-name">ENS name</label>
              <input
                id="tank-ens-name"
                name="tank-ens-name"
                defaultValue={session?.ensName ?? session?.account?.ensName ?? ''}
                placeholder="name.eth (optional)"
                key={session?.ensName ?? session?.account?.ensName ?? 'ens'}
                onBlur={(e) => {
                  const next = e.target.value.trim();
                  const current = session?.ensName ?? session?.account?.ensName ?? '';
                  if (next !== current) void linkEns(next);
                }}
              />
            </div>
            {ika?.note ? <p className="muted">{ika.note}</p> : null}
            {session?.solanaAddress || session?.account?.solanaAddress ? (
              <p className="muted solana-pair">
                Brave Solana {shortAddress(session.solanaAddress ?? session.account?.solanaAddress ?? '')}
                {ika?.solAddress ? (
                  pairBraveSolanaWithIkaDwallet(session.solanaAddress ?? session.account?.solanaAddress ?? '', ika.solAddress).paired
                    ? ' — paired with the Ika Solana dWallet.'
                    : ' — connect the same pubkey as the Ika Solana dWallet to pair.'
                ) : ' — Ika seed-signer ready. Provision a Solana dWallet to pair.'}
              </p>
            ) : (
              <button
                className="btn btn-secondary btn-full"
                type="button"
                disabled={Boolean(busy)}
                onClick={() => void connectWith('CONNECT_BRAVE_SOLANA', 'Looking for Brave Wallet Solana…', 'Brave Solana is connected as an Ika seed-signer. The user-share seed stays in the HTTPS tab only.')}
              >
                Connect Brave Solana
              </button>
            )}
          </div>
          <div className="card tank-card">
            <h2>Gas &amp; IKA Tank</h2>
            <p className="muted">Monthly USDC becomes SUI gas and pre-warmed IKA presigns for every linked alias and strawman agent. You approve one revocable allowance — no seed leaves the wallet.</p>
            {tank ? (
              <>
                <div className="tank-grid">
                  <div className="tank-stat"><span>Monthly budget</span><strong>{formatUsdcFixed(BigInt(tank.monthlyBudgetUsdcUnits), 2)} USDC</strong></div>
                  <div className="tank-stat"><span>Remaining</span><strong>{formatUsdcFixed(BigInt(tank.remainingUsdcUnits), 2)} USDC</strong></div>
                  <div className="tank-stat"><span>Split</span><strong>{tank.ikaBps / 100}% IKA / {tank.suiBps / 100}% SUI</strong></div>
                  <div className="tank-stat"><span>Presign pool</span><strong>{tank.presignsAvailable} / {tank.presignTarget}</strong></div>
                  <div className="tank-stat"><span>SUI</span><strong>{(Number(tank.suiBalanceMist) / 1e9).toFixed(4)}</strong></div>
                  <div className="tank-stat"><span>IKA</span><strong>{(Number(tank.ikaBalanceUnits) / 1e9).toFixed(2)}</strong></div>
                </div>
                {tank.aliases.length > 0 ? (
                  <ul className="tank-aliases">
                    {tank.aliases.map((alias) => (
                      <li key={`${alias.kind}:${alias.id}`}>{alias.label || alias.id} ({alias.kind})</li>
                    ))}
                  </ul>
                ) : (
                  <p className="muted">No aliases linked yet. This owner address is already authorized.</p>
                )}
                {tank.needsTopUp ? <p className="muted">Auto-top-up threshold reached — record a top-up when you are ready.</p> : null}
              </>
            ) : (
              <p className="muted">No tank configured yet. Set a monthly USDC cap to cover gas and IKA presigns.</p>
            )}
            <div className="field">
              <label htmlFor="tank-monthly-budget">Monthly USDC budget</label>
              <input
                id="tank-monthly-budget"
                name="tank-monthly-budget"
                inputMode="decimal"
                value={tankBudget}
                onChange={(e) => setTankBudget(e.target.value)}
                placeholder="50"
              />
            </div>
            {tankQuote ? (
              <p className="muted">Quote: {(Number(tankQuote.suiOutMist) / 1e9).toFixed(4)} SUI + {(Number(tankQuote.ikaOutUnits) / 1e9).toFixed(2)} IKA via {tankQuote.venue}.</p>
            ) : null}
            <button className="btn btn-primary btn-full" type="button" disabled={Boolean(tankBusy)} onClick={() => void configureTank()}>
              {tankBusy ?? 'Configure / quote top-up'}
            </button>
            {tank ? (
              <button className="btn btn-secondary btn-full" type="button" disabled={Boolean(tankBusy)} onClick={() => void applyTankTopUp()}>
                Record top-up
              </button>
            ) : null}
          </div>
          <LookupCard
            value={lookupInput}
            onChange={setLookupInput}
            onLookup={() => void runLookup()}
            busy={lookupBusy}
            result={lookup}
          />
          <div className="card">
            <h2>Private backend</h2>
            <p className="muted">Encrypted Walrus storage, strawman agents with spending limits, and persistent agent memory — all without sharing your root key.</p>
            <button className="btn btn-secondary btn-full" onClick={() => setView('vault')}>Open vault</button>
          </div>
          <div className="footer">
            <span>Signed in with {authMethodLabel(sessionAuthMethod(session))}</span>
            <button className="ghost" type="button" onClick={() => void disconnect()}>Sign out</button>
          </div>
        </>
      ) : null}

      {view === 'send' ? (
        <>
          <div className="card">
            {confirmPreview ? (
              <div className="confirm-sheet" role="dialog" aria-labelledby="confirm-title">
                <h2 id="confirm-title">Review this transfer</h2>
                <p className="muted">Nothing is signed until you tap Approve &amp; Sign.</p>
                <div className="confirm-row">
                  <span className="confirm-label">Recipient</span>
                  <span>
                    {confirmPreview.recipientInput && confirmPreview.recipientInput !== confirmPreview.recipient ? (
                      <strong>{confirmPreview.recipientInput}</strong>
                    ) : null}
                    <span className="mono confirm-addr">{confirmPreview.recipient}</span>
                    {confirmPreview.nameGuard ? (
                      <span className={`safety-badge ${nameGuardBadge(confirmPreview.nameGuard).kind}`}>
                        {nameGuardBadge(confirmPreview.nameGuard).label}
                      </span>
                    ) : (
                      <span className="safety-badge verified">Verified address</span>
                    )}
                  </span>
                </div>
                <div className="confirm-row">
                  <span className="confirm-label">Amount</span>
                  <strong>{confirmPreview.amount}</strong>
                </div>
                <div className="confirm-row">
                  <span className="confirm-label">Network fee</span>
                  <span>
                    {confirmPreview.networkFee}
                    <span className="muted confirm-sub">
                      Sponsor {confirmPreview.sponsor ? shortAddress(confirmPreview.sponsor) : 'protocol gasless'}
                      {' · '}gas budget cap {confirmPreview.maxGasBudgetMist} MIST
                    </span>
                  </span>
                </div>
                <div className="confirm-row">
                  <span className="confirm-label">Move call</span>
                  <span className="mono">{confirmPreview.target}</span>
                </div>
                <div className="confirm-row">
                  <span className="confirm-label">Permission</span>
                  <span>{confirmPreview.permission.replace(' -- ', ' — ')}</span>
                </div>
                <div className="confirm-row">
                  <span className="confirm-label">Intent digest</span>
                  <span className="digest-row">
                    <span className="mono">{shortDigest(confirmPreview.digest)}</span>
                    <button type="button" className="ghost" onClick={() => void copyText(confirmPreview.digest)}>Copy</button>
                  </span>
                </div>
                {confirmFirewall ? (
                  <div className="confirm-row">
                    <span className="confirm-label">Firewall</span>
                    <span>
                      <span className={`safety-badge ${firewallBadge(confirmFirewall).kind}${confirmFirewall.decision === 'require-step-up' ? ' step-up' : ''}`}>
                        {firewallBadge(confirmFirewall).label}
                      </span>
                      {confirmFirewall.decision === 'require-step-up' ? (
                        <span className="muted confirm-sub">A first-time recipient or amount over your per-transaction cap needs an extra look before you sign.</span>
                      ) : null}
                      {confirmFirewall.decision === 'block' ? (
                        <span className="muted confirm-sub">Approve &amp; Sign is disabled until this policy violation is resolved.</span>
                      ) : null}
                    </span>
                  </div>
                ) : null}
                <div className="confirm-actions">
                  <button type="button" className="btn btn-secondary" disabled={Boolean(busy)} onClick={rejectSend}>Reject</button>
                  <button type="button" className="btn btn-primary" disabled={Boolean(busy) || recipientBlocked || confirmFirewall?.decision === 'block'} onClick={() => void send()}>
                    {busy ? <span className="spinner" /> : null}
                    {busy ?? 'Approve & Sign'}
                  </button>
                </div>
              </div>
            ) : (
              <>
            <div className="field">
              <label htmlFor="send-recipient">Recipient (Sui address, name.sui, or name.eth)</label>
              <input
                id="send-recipient"
                name="send-recipient"
                autoComplete="off"
                value={recipient}
                placeholder="0x…, alice.sui, or alice.eth"
                onChange={(e) => { setRecipient(e.target.value); setResolved(null); setConfirmPreview(null); }}
                onBlur={() => void resolveIfNeeded()}
              />
              {resolved ? <span className="muted">Resolves to {shortAddress(resolved)}</span> : null}
              {recipientSafety?.name ? (
                <span className={`safety-badge ${nameGuardBadge(recipientSafety.name).kind}`}>
                  {nameGuardBadge(recipientSafety.name).label}
                </span>
              ) : null}
              {recipientSafety?.poisoning === 'high' ? (
                <span className="safety-badge danger">Looks like your address — possible poisoning</span>
              ) : null}
            </div>
            <div className="field">
              <label htmlFor="send-amount">Amount</label>
              <input
                id="send-amount"
                name="send-amount"
                inputMode="decimal"
                value={amount}
                placeholder="0.01"
                onChange={(e) => { setAmount(e.target.value); setConfirmPreview(null); }}
              />
              <span className="muted">Minimum 0.01 USDC · Available {formatUsdcFixed(units, 2)}</span>
            </div>
            <div className="badge"><i />{gasless ? 'No network fee · Gas Sponsored' : 'Will use the sponsor hook if configured'}</div>
            <div className="fw-settings">
              <div className="fw-title">Local wallet firewall</div>
              <p className="muted">Caps stay on this device. Default is 50 USDC per transaction and 200 USDC per UTC day.</p>
              <div className="fw-grid">
                <label htmlFor="fw-per-tx">Per-tx cap
                  <input id="fw-per-tx" name="fw-per-tx" inputMode="decimal" autoComplete="off" value={firewall?.perTxCapUsdc ?? '50.00'} onChange={(e) => setFirewall((prev) => ({ ...(prev ?? { perTxCapUsdc: '50.00', dailyCapUsdc: '200.00', dailySpentBaseUnits: '0', dayStamp: '', trustedRecipients: [] }), perTxCapUsdc: e.target.value }))} />
                </label>
                <label htmlFor="fw-daily">Daily cap
                  <input id="fw-daily" name="fw-daily" inputMode="decimal" autoComplete="off" value={firewall?.dailyCapUsdc ?? '200.00'} onChange={(e) => setFirewall((prev) => ({ ...(prev ?? { perTxCapUsdc: '50.00', dailyCapUsdc: '200.00', dailySpentBaseUnits: '0', dayStamp: '', trustedRecipients: [] }), dailyCapUsdc: e.target.value }))} />
                </label>
              </div>
              <button type="button" className="ghost" onClick={() => { if (firewall) void saveStoredFirewall(firewall); setNotice('Firewall caps saved on this device.'); }}>Save caps</button>
            </div>
            <button
              className="btn btn-primary btn-full"
              disabled={Boolean(busy) || !recipient || !amount || recipientBlocked}
              onClick={() => void reviewSend()}
            >
              {busy ? <span className="spinner" /> : null}
              {busy ?? 'Review transfer'}
            </button>
              </>
            )}
          </div>
          {!confirmPreview ? (
          <LookupCard
            value={lookupInput}
            onChange={setLookupInput}
            onLookup={() => void runLookup()}
            busy={lookupBusy}
            result={lookup}
          />
          ) : null}
          {sendResult ? (
            <div className="success">
              Sent. <a href={sendResult.explorerUrl} target="_blank" rel="noreferrer">View on Suiscan</a>
            </div>
          ) : null}
        </>
      ) : null}

      {view === 'receive' ? (
        <>
        <div className="card">
          <h2>Your Sui address</h2>
          <p className="muted">Share this address to receive Circle USDC. Incoming transfers have no network fee on mainnet when they use protocol-level gasless USDC.</p>
          <div className="receive-box">{session!.account!.address}</div>
          <button className="btn btn-secondary btn-full" onClick={() => void copyText(session!.account!.address)}>Copy address</button>
        </div>
        <div className="card">
          <h2>Create a Zero-Fee Pay Link</h2>
          <p className="muted">A portable payment request anyone can open. The official intent digest is computed only when the payer is known — we never invent a sender.</p>
          <div className="field">
            <label htmlFor="pay-link-amount">Amount (USDC)</label>
            <input id="pay-link-amount" name="pay-link-amount" inputMode="decimal" autoComplete="off" value={payAmount} onChange={(e) => setPayAmount(e.target.value)} placeholder="1.00" />
          </div>
          <div className="field">
            <label htmlFor="pay-link-memo">Memo (optional)</label>
            <input id="pay-link-memo" name="pay-link-memo" autoComplete="off" value={payMemo} onChange={(e) => setPayMemo(e.target.value)} placeholder="Coffee" />
          </div>
          {(() => {
            const origin = (session?.bridgeUrl ?? bridgeUrl ?? getConfiguredBridgeUrl()).replace(/\/$/, '');
            let url = '';
            try {
              url = buildPayLink({ to: session!.account!.address, amount: payAmount, memo: payMemo, network }, origin);
            } catch (err) {
              return <p className="muted">{err instanceof Error ? err.message : 'Enter a valid amount to create a link.'}</p>;
            }
            const alias = session!.account!.address;
            return (
              <>
                <div className="receive-box">{url}</div>
                <div className="pay-qr" dangerouslySetInnerHTML={{ __html: qrSvg(url, 5) }} />
                <button className="btn btn-secondary btn-full" onClick={() => void copyText(url)}>Copy pay link</button>
                <p className="muted">Recipient {shortAddress(alias)}. The Blake2b-256 digest includes the payer, so it appears when they open the link or connect WaaP.</p>
              </>
            );
          })()}
        </div>
        </>
      ) : null}

      {view === 'vault' ? (
        <VaultPanel
          owner={session!.account!.address}
          network={network}
          bridgeUrl={session?.bridgeUrl ?? bridgeUrl}
          onError={setError}
          onNotice={setNotice}
        />
      ) : null}

      {view === 'agents' ? (
        <>
        <AgentsPanel
          owner={session!.account!.address}
          network={network}
          bridgeUrl={session?.bridgeUrl ?? bridgeUrl}
          onError={setError}
          onNotice={setNotice}
        />
        <AmbassadorsPanel
          bridgeUrl={session?.bridgeUrl ?? bridgeUrl}
          onError={setError}
          onNotice={setNotice}
          onPreparePayout={(to, amountUsdc, resolvedAddress) => {
            setRecipient(to);
            setAmount(amountUsdc);
            setResolved(resolvedAddress);
            setSendResult(null);
            setView('send');
          }}
        />
        </>
      ) : null}

      {view === 'memory' ? (
        <MemoryPanel
          owner={session!.account!.address}
          network={network}
          bridgeUrl={session?.bridgeUrl ?? bridgeUrl}
          onError={setError}
          onNotice={setNotice}
        />
      ) : null}

      {view === 'ask' ? (
        <AskAiPanel
          owner={session!.account!.address}
          network={network}
          bridgeUrl={session?.bridgeUrl ?? bridgeUrl}
          tank={tank}
          ika={session?.ika}
          aliases={[
            ...(session?.ensName || session?.account?.ensName ? [{ name: session.ensName ?? session.account?.ensName ?? '', address: session.account!.address, kind: 'ens' }] : []),
            ...(session?.solanaAddress || session?.account?.solanaAddress ? [{ name: 'solana', address: (session.solanaAddress ?? session.account?.solanaAddress) as string, kind: 'sol' }] : []),
          ]}
          firewall={firewall}
          onError={setError}
          onNotice={setNotice}
          onReviewPayment={(input) => void reviewSend({ recipient: input.recipient, amount: input.amount, resolved: input.resolved })}
        />
      ) : null}

      {notice ? <div className="success">{notice}</div> : null}
      {error ? <div className="error">{error}</div> : null}
    </div>
  );
}

function LookupCard({
  value,
  onChange,
  onLookup,
  busy,
  result,
}: {
  value: string;
  onChange: (value: string) => void;
  onLookup: () => void;
  busy: string | null;
  result: EnsLookupResult | null;
}) {
  return (
    <div className="card lookup-card">
      <h2>Lookup</h2>
      <p className="muted">Paste any EVM, Sui, or Solana address — or a .eth / .sui name — to fetch the verified ENS username and its primary Solana address.</p>
      <div className="field">
        <label htmlFor="lookup-input">Address or name</label>
        <input
          id="lookup-input"
          name="lookup-input"
          autoComplete="off"
          value={value}
          placeholder="0x…, Base58 Solana, name.eth, or name.sui"
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') onLookup(); }}
        />
      </div>
      <button className="btn btn-primary btn-full" type="button" disabled={Boolean(busy) || !value.trim()} onClick={() => onLookup()}>
        {busy ?? 'Look up'}
      </button>
      {result ? (
        <div className="lookup-result">
          <div className="lookup-name">{result.name || result.suinsName || 'No primary name'}</div>
          <span className={`nautilus-badge ${result.verified ? '' : 'off'}`}>{result.verified ? 'Verified ENS' : 'Unverified'}</span>
          {result.attested ? <span className="nautilus-badge">Nautilus attested</span> : null}
          {result.primarySolanaAddress ? (
            <div className="lookup-primary">
              <span>Primary Solana (501)</span>
              <strong className="mono">{result.primarySolanaAddress}</strong>
              <button type="button" className="btn btn-secondary btn-full" onClick={() => void copyText(result.primarySolanaAddress!)}>Copy Solana address</button>
            </div>
          ) : <p className="muted">No primary Solana address is published yet.</p>}
          <div className="lookup-rows">
            {result.suiAddress ? <div className="lookup-row"><span>Sui</span><span className="mono">{shortAddress(result.suiAddress)}</span><button type="button" onClick={() => void copyText(result.suiAddress!)}>Copy</button></div> : null}
            {result.evmAddress ? <div className="lookup-row"><span>EVM</span><span className="mono">{shortAddress(result.evmAddress)}</span><button type="button" onClick={() => void copyText(result.evmAddress!)}>Copy</button></div> : null}
            {result.btcAddress ? <div className="lookup-row"><span>BTC</span><span className="mono">{shortAddress(result.btcAddress)}</span><button type="button" onClick={() => void copyText(result.btcAddress!)}>Copy</button></div> : null}
          </div>
          {result.walrusBlobId ? <p className="muted mono">Walrus {result.walrusBlobId}</p> : null}
        </div>
      ) : null}
    </div>
  );
}

