import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getConfiguredBridgeUrl, type SuiNetwork } from '../shared/config';
import { getVaultPackageIds } from '../shared/vault';
import {
  KIND_FILE,
  KIND_MEMORY,
  emptyVaultState,
  type StoredAgentRecord,
  type StoredBlobRecord,
  type StoredVaultState,
} from '../shared/vault';
import { DOMAIN_MEMORY, DOMAIN_VAULT, buildSealIdentity, encryptVaultBytes } from '../shared/seal';
import { fetchWalrusBlob, putWalrusBlob, walrusBlobUrl } from '../shared/walrus';
import {
  APPEND_MEMORY,
  READ_MEMORY,
  READ_VAULT,
  SPEND_USDC,
  WRITE_STORAGE,
  defaultExpiryMs,
  describeScopes,
  generateStrawmanKeypair,
  scopesFromFlags,
  type ScopeName,
} from '../shared/strawman';
import {
  getOrCreateVaultWrappingKey,
  isLocalEnvelope,
  loadVaultState,
  localDecrypt,
  localEncrypt,
  saveVaultState,
} from '../shared/vault-store';
import { parseUsdc } from '../shared/usdc';
import type { SwarmResult } from '../shared/swarm';
import { HostOpenModelCard, UseAnywhereMcpCard } from './McpAndHostCards';

function shortId(value: string): string {
  if (value.length <= 18) return value;
  return `${value.slice(0, 10)}…${value.slice(-6)}`;
}

function workerOrigin(bridgeUrl?: string): string {
  return (bridgeUrl || getConfiguredBridgeUrl()).replace(/\/+$/, '');
}

const SCOPE_OPTIONS: Array<{ bit: number; name: ScopeName; hint: string }> = [
  { bit: READ_VAULT, name: 'READ_VAULT', hint: 'Read files' },
  { bit: WRITE_STORAGE, name: 'WRITE_STORAGE', hint: 'Upload files' },
  { bit: READ_MEMORY, name: 'READ_MEMORY', hint: 'Read memory' },
  { bit: APPEND_MEMORY, name: 'APPEND_MEMORY', hint: 'Write memory' },
  { bit: SPEND_USDC, name: 'SPEND_USDC', hint: 'Spend USDC' },
];

async function encryptPayload(opts: {
  data: Uint8Array;
  vault: StoredVaultState;
  domain: 0 | 1;
  network: SuiNetwork;
}): Promise<{ bytes: Uint8Array; sealIdHex: string }> {
  const pkgs = getVaultPackageIds();
  if (pkgs.original && opts.vault.onChain && !opts.vault.vaultId.startsWith('local:')) {
    const { encryptedObject, identity } = await encryptVaultBytes({
      network: opts.network,
      packageId: pkgs.original,
      vaultId: opts.vault.vaultId,
      domain: opts.domain,
      keyVersion: opts.vault.keyVersion,
      data: opts.data,
    });
    return { bytes: encryptedObject, sealIdHex: identity.hex };
  }
  const key = await getOrCreateVaultWrappingKey(opts.vault.vaultId);
  const bytes = await localEncrypt(opts.data, key);
  const identity = buildSealIdentity({
    vaultId: opts.vault.vaultId.startsWith('local:') ? '0x' + '11'.repeat(32) : opts.vault.vaultId,
    domain: opts.domain,
    keyVersion: opts.vault.keyVersion,
  });
  return { bytes, sealIdHex: identity.hex };
}

async function decryptPayload(bytes: Uint8Array, vault: StoredVaultState): Promise<Uint8Array> {
  if (isLocalEnvelope(bytes)) {
    const key = await getOrCreateVaultWrappingKey(vault.vaultId);
    return localDecrypt(bytes, key);
  }
  throw new Error('Seal decrypt needs a published PersonalVault package and a WaaP session signature.');
}

export function VaultPanel({
  owner,
  network,
  bridgeUrl,
  onError,
  onNotice,
}: {
  owner: string;
  network: SuiNetwork;
  bridgeUrl?: string;
  onError: (msg: string | null) => void;
  onNotice: (msg: string | null) => void;
}) {
  const [vault, setVault] = useState<StoredVaultState | null>(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const pkgs = getVaultPackageIds();

  const persist = useCallback(async (next: StoredVaultState) => {
    await saveVaultState(next);
    setVault(next);
  }, []);

  useEffect(() => {
    void loadVaultState(owner, network).then((existing) => setVault(existing));
  }, [owner, network]);

  const ensureVault = async (): Promise<StoredVaultState> => {
    if (vault) return vault;
    const created = emptyVaultState(owner, network);
    await persist(created);
    return created;
  };

  const uploadBytes = async (name: string, contentType: string, data: Uint8Array) => {
    setBusy('Encrypting and storing on Walrus…');
    onError(null);
    try {
      const current = await ensureVault();
      const { bytes, sealIdHex } = await encryptPayload({
        data, vault: current, domain: DOMAIN_VAULT, network,
      });
      const put = await putWalrusBlob(bytes, { network, bridgeUrl, deletable: true, sendObjectTo: owner });
      const record: StoredBlobRecord = {
        id: crypto.randomUUID?.() ?? `${Date.now()}`,
        name,
        walrusBlobId: put.blobId,
        walrusObjectId: put.objectId,
        sealIdHex,
        contentType,
        sizeBytes: data.byteLength,
        kind: KIND_FILE,
        createdMs: Date.now(),
        domain: DOMAIN_VAULT,
      };
      await persist({ ...current, blobs: [record, ...current.blobs] });
      onNotice(pkgs.original
        ? 'Stored on Walrus. Sign the register_blob transaction when you are ready to anchor it on Sui.'
        : 'Stored privately on Walrus. On-chain registration starts after the PersonalVault package is published.');
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const uploadNote = async () => {
    const text = note.trim();
    if (!text) return;
    await uploadBytes(text.slice(0, 32) || 'note', 'text/plain', new TextEncoder().encode(text));
    setNote('');
  };

  const onFile = async (file: File) => {
    const data = new Uint8Array(await file.arrayBuffer());
    await uploadBytes(file.name, file.type || 'application/octet-stream', data);
  };

  const download = async (record: StoredBlobRecord) => {
    setBusy('Fetching from Walrus…');
    onError(null);
    try {
      const current = await ensureVault();
      const bytes = await fetchWalrusBlob(record.walrusBlobId, { network, bridgeUrl });
      const plain = await decryptPayload(bytes, current);
      const blob = new Blob([plain.buffer.slice(plain.byteOffset, plain.byteOffset + plain.byteLength) as ArrayBuffer], { type: record.contentType });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = record.name || 'vault-item';
      a.click();
      URL.revokeObjectURL(url);
      onNotice('Decrypted and downloaded.');
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  return (
    <>
      <div className="card">
        <h2>Private vault</h2>
        <p className="muted">
          Files are encrypted, stored on Walrus, and registered to you. Agents never see your WaaP key.
        </p>
        <div className="field">
          <label htmlFor="vault-quick-note">Quick note</label>
          <input id="vault-quick-note" name="vault-quick-note" value={note} placeholder="Something only you should read" onChange={(e) => setNote(e.target.value)} />
        </div>
        <button className="btn btn-primary btn-full" disabled={Boolean(busy) || !note.trim()} onClick={() => void uploadNote()}>
          {busy ?? 'Encrypt & store'}
        </button>
        <input ref={fileRef} id="vault-file" name="vault-file" type="file" hidden aria-label="Upload a vault file" onChange={(e) => { const f = e.target.files?.[0]; if (f) void onFile(f); e.target.value = ''; }} />
        <button className="btn btn-secondary btn-full" disabled={Boolean(busy)} onClick={() => fileRef.current?.click()}>
          Upload a file
        </button>
      </div>
      <div className="card">
        <h2>Stored items</h2>
        {!vault?.blobs.length ? <p className="muted">Nothing stored yet.</p> : null}
        {vault?.blobs.filter((b) => b.kind === KIND_FILE).map((item) => (
          <div className="file-row" key={item.id}>
            <div>
              <div>{item.name}</div>
              <div className="mono">{shortId(item.walrusBlobId)}</div>
            </div>
            <span className="chip">{item.domain === DOMAIN_VAULT ? 'Vault' : 'Memory'}</span>
            <button type="button" className="ghost" onClick={() => void download(item)}>Open</button>
          </div>
        ))}
      </div>
    </>
  );
}

export function AgentsPanel({
  owner,
  network,
  bridgeUrl,
  onError,
  onNotice,
}: {
  owner: string;
  network: SuiNetwork;
  bridgeUrl?: string;
  onError: (msg: string | null) => void;
  onNotice: (msg: string | null) => void;
}) {
  const [vault, setVault] = useState<StoredVaultState | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [label, setLabel] = useState('Personal runner');
  const [usdcCap, setUsdcCap] = useState('0');
  const [days, setDays] = useState('7');
  const [swarmInput, setSwarmInput] = useState('');
  const [swarm, setSwarm] = useState<SwarmResult | null>(null);
  const [flags, setFlags] = useState<Partial<Record<ScopeName, boolean>>>({
    READ_MEMORY: true,
    APPEND_MEMORY: true,
  });

  const persist = useCallback(async (next: StoredVaultState) => {
    await saveVaultState(next);
    setVault(next);
  }, []);

  useEffect(() => {
    void loadVaultState(owner, network).then((existing) => setVault(existing));
  }, [owner, network]);

  const mint = async () => {
    setBusy('Creating a strawman agent…');
    onError(null);
    try {
      const current = vault ?? emptyVaultState(owner, network);
      const key = generateStrawmanKeypair();
      const expiresMs = defaultExpiryMs(Date.now(), Math.max(1, Number(days) || 7));
      let usdcCapUnits: string | undefined;
      if (usdcCap.trim() && usdcCap.trim() !== '0') {
        usdcCapUnits = parseUsdc(usdcCap).toString();
      }
      const scopes = scopesFromFlags({
        ...flags,
        SPEND_USDC: Boolean(usdcCapUnits) || flags.SPEND_USDC,
      });
      const agentCapId = `local:${crypto.randomUUID?.() ?? key.address.slice(2, 10)}`;
      const register = await fetch(`${workerOrigin(bridgeUrl)}/api/agent/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          secretKey: key.secretKey,
          agentCapId,
          vaultId: current.vaultId,
          agentAddress: key.address,
          scopes,
          expiresMs,
          label,
          owner,
        }),
      });
      const body = await register.json() as { ok?: boolean; error?: string };
      if (!register.ok || body.ok === false) throw new Error(body.error || 'Worker could not register the agent.');
      const record: StoredAgentRecord = {
        agentCapId,
        agentAddress: key.address,
        scopes,
        expiresMs,
        revoked: false,
        label,
        usdcCapUnits,
        registeredWithRunner: true,
      };
      await persist({ ...current, agents: [record, ...current.agents] });
      onNotice('Strawman agent is ready. Its disposable key lives only in the Worker runner — not in this wallet.');
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const revoke = async (agent: StoredAgentRecord) => {
    setBusy('Revoking…');
    onError(null);
    try {
      if (!vault) return;
      await fetch(`${workerOrigin(bridgeUrl)}/api/agent/${encodeURIComponent(agent.agentCapId)}`, { method: 'DELETE' });
      await persist({
        ...vault,
        agents: vault.agents.map((row) => row.agentCapId === agent.agentCapId ? { ...row, revoked: true, registeredWithRunner: false } : row),
      });
      onNotice('Agent revoked. Its Worker key was wiped.');
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };


  const runSwarm = async () => {
    const address = swarmInput.trim();
    if (!address) {
      onError('Paste an address for the swarm to look up.');
      return;
    }
    const active = (vault?.agents ?? []).filter((row) => !row.revoked);
    if (active.length === 0) {
      onError('Create a strawman agent first.');
      return;
    }
    setBusy('Running swarm…');
    onError(null);
    try {
      const res = await fetch(`${workerOrigin(bridgeUrl)}/api/swarm/fanout`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          owner,
          agentCapIds: active.map((row) => row.agentCapId),
          pinWalrus: active.some((row) => (row.scopes & WRITE_STORAGE) !== 0),
          network,
          tasks: [
            { type: 'address_lookup', address },
            { type: 'tank_quote', usdcUnits: '1000000' },
          ],
        }),
      });
      const body = await res.json() as SwarmResult & { error?: string };
      if (!res.ok || body.ok === false) {
        throw new Error(body.error || 'Swarm fan-out failed.');
      }
      setSwarm(body);
      const blob = body.walrusBlobId ? ` Walrus ${body.walrusBlobId}` : '';
      onNotice(`Swarm finished: ${body.succeeded} ok, ${body.failed} failed.${blob}`);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  return (
    <>
      <div className="card">
        <h2>New strawman agent</h2>
        <p className="muted">A disposable key with on-chain-style limits. Revoke in one click. It cannot use your WaaP or Ika keys.</p>
        <div className="field">
          <label htmlFor="agent-label">Label</label>
          <input id="agent-label" name="agent-label" value={label} onChange={(e) => setLabel(e.target.value)} />
        </div>
        <div className="scope-grid">
          {SCOPE_OPTIONS.map((opt) => (
            <label key={opt.name} className={`chip ${flags[opt.name] ? 'chip-on' : ''}`}>
              <input
                type="checkbox"
                checked={Boolean(flags[opt.name])}
                onChange={(e) => setFlags((prev) => ({ ...prev, [opt.name]: e.target.checked }))}
              />
              {opt.hint}
            </label>
          ))}
        </div>
        <div className="field">
          <label htmlFor="agent-usdc-cap">USDC spending cap (0 = none)</label>
          <input id="agent-usdc-cap" name="agent-usdc-cap" inputMode="decimal" value={usdcCap} onChange={(e) => setUsdcCap(e.target.value)} />
        </div>
        <div className="field">
          <label htmlFor="agent-expires-days">Expires in days</label>
          <input id="agent-expires-days" name="agent-expires-days" inputMode="numeric" value={days} onChange={(e) => setDays(e.target.value)} />
        </div>
        <button className="btn btn-primary btn-full" disabled={Boolean(busy)} onClick={() => void mint()}>
          {busy ?? 'Create agent'}
        </button>
      </div>
      <div className="card">
        <h2>Agents</h2>
        {!vault?.agents.length ? <p className="muted">No agents yet.</p> : null}
        {vault?.agents.map((agent) => (
          <div className="file-row" key={agent.agentCapId}>
            <div>
              <div>{agent.label} {agent.revoked ? <span className="chip">Revoked</span> : <span className="chip chip-on">Active</span>}</div>
              <div className="mono">{shortId(agent.agentAddress)}</div>
              <div className="muted">{describeScopes(agent.scopes).join(' · ')}</div>
            </div>
            {!agent.revoked ? (
              <button type="button" className="btn btn-danger" onClick={() => void revoke(agent)}>Revoke</button>
            ) : null}
          </div>
        ))}
      </div>

      <div className="card">
        <h2>Swarm</h2>
        <p className="muted">Fan out an address lookup and a tank quote across your scoped strawman agents. Results can be pinned to Walrus and, when a Nautilus enclave key is configured, attested.</p>
        <div className="field">
          <label htmlFor="swarm-lookup-input">Address for value lookup</label>
          <input id="swarm-lookup-input" name="swarm-lookup-input" value={swarmInput} placeholder="0xd8dA… or a Solana pubkey" onChange={(e) => setSwarmInput(e.target.value)} />
        </div>
        <button className="btn btn-primary btn-full" type="button" disabled={Boolean(busy)} onClick={() => void runSwarm()}>
          {busy ?? 'Run lookup swarm'}
        </button>
        {swarm ? (
          <div className="lookup-result">
            <span className={`nautilus-badge ${swarm.attested ? '' : 'off'}`}>{swarm.attested ? 'Nautilus attested' : 'No TEE attestation'}</span>
            {swarm.walrusBlobId ? <p className="muted mono">Walrus {swarm.walrusBlobId}</p> : null}
            <p className="muted">{swarm.succeeded} succeeded · {swarm.failed} failed</p>
          </div>
        ) : null}
      </div>

      <UseAnywhereMcpCard
        bridgeUrl={bridgeUrl}
        agentCapId={vault?.agents.find((row) => !row.revoked)?.agentCapId}
        onNotice={onNotice}
        onError={onError}
      />
      <HostOpenModelCard
        bridgeUrl={bridgeUrl}
        defaultPayout={owner}
        network={network}
        onNotice={onNotice}
        onError={onError}
      />
    </>
  );
}

export function MemoryPanel({
  owner,
  network,
  bridgeUrl,
  onError,
  onNotice,
}: {
  owner: string;
  network: SuiNetwork;
  bridgeUrl?: string;
  onError: (msg: string | null) => void;
  onNotice: (msg: string | null) => void;
}) {
  const [vault, setVault] = useState<StoredVaultState | null>(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const agent = useMemo(() => vault?.agents.find((row) => !row.revoked), [vault]);

  const persist = useCallback(async (next: StoredVaultState) => {
    await saveVaultState(next);
    setVault(next);
  }, []);

  useEffect(() => {
    void loadVaultState(owner, network).then((existing) => setVault(existing));
  }, [owner, network]);

  const run = async (task: 'append_note' | 'summarize') => {
    if (!agent) {
      onError('Create a strawman agent first.');
      return;
    }
    setBusy(task === 'summarize' ? 'Summarizing…' : 'Appending memory…');
    onError(null);
    try {
      const current = vault ?? emptyVaultState(owner, network);
      const source = task === 'summarize'
        ? current.blobs[0]
        : undefined;
      let vaultRecordText: string | undefined;
      if (task === 'summarize' && source) {
        const bytes = await fetchWalrusBlob(source.walrusBlobId, { network, bridgeUrl });
        vaultRecordText = new TextDecoder().decode(await decryptPayload(bytes, current));
      }
      const res = await fetch(`${workerOrigin(bridgeUrl)}/api/agent/run`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          agentCapId: agent.agentCapId,
          task,
          note: note.trim() || undefined,
          vaultRecordText,
          sourceDomain: task === 'summarize' ? 'vault' : 'memory',
        }),
      });
      const body = await res.json() as { ok?: boolean; error?: string; memoryEntry?: { text: string; contentHash: string } };
      if (!res.ok || !body.memoryEntry) throw new Error(body.error || 'Agent run failed.');
      const payload = new TextEncoder().encode(JSON.stringify(body.memoryEntry));
      const { bytes, sealIdHex } = await encryptPayload({
        data: payload, vault: current, domain: DOMAIN_MEMORY, network,
      });
      const put = await putWalrusBlob(bytes, { network, bridgeUrl, deletable: true, sendObjectTo: owner });
      const record: StoredBlobRecord = {
        id: crypto.randomUUID?.() ?? `${Date.now()}`,
        name: `${task} ${new Date().toLocaleTimeString()}`,
        walrusBlobId: put.blobId,
        walrusObjectId: put.objectId,
        sealIdHex,
        contentType: 'application/json',
        sizeBytes: payload.byteLength,
        kind: KIND_MEMORY,
        createdMs: Date.now(),
        domain: DOMAIN_MEMORY,
      };
      await persist({
        ...current,
        blobs: [record, ...current.blobs],
        memory: {
          latestBlobId: put.blobId,
          version: current.memory.version + 1,
          contentHash: body.memoryEntry.contentHash,
        },
      });
      setNote('');
      onNotice('Memory snapshot stored on Walrus.');
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  return (
    <>
      <div className="card">
        <h2>Agent memory</h2>
        <p className="muted">
          The runner can only write encrypted snapshots within the agent’s scopes. Head version {vault?.memory.version ?? 0}.
        </p>
        {vault?.memory.latestBlobId ? (
          <div className="mono">{shortId(vault.memory.latestBlobId)}</div>
        ) : <p className="muted">No memory snapshots yet.</p>}
        {vault?.memory.contentHash ? <div className="mono">hash {shortId(vault.memory.contentHash)}</div> : null}
        <div className="field">
          <label htmlFor="agent-memory-note">Note for the agent</label>
          <input id="agent-memory-note" name="agent-memory-note" value={note} placeholder="Remember this…" onChange={(e) => setNote(e.target.value)} />
        </div>
        <button className="btn btn-primary btn-full" disabled={Boolean(busy)} onClick={() => void run('append_note')}>
          {busy ?? 'Append to memory'}
        </button>
        <button className="btn btn-secondary btn-full" disabled={Boolean(busy)} onClick={() => void run('summarize')}>
          Summarize latest vault item
        </button>
        {agent ? <p className="muted">Running as {agent.label} ({describeScopes(agent.scopes).join(', ')}).</p> : <p className="muted">Create an agent in the Agents tab first.</p>}
      </div>
      <div className="card">
        <h2>Memory chain</h2>
        {vault?.blobs.filter((b) => b.kind === KIND_MEMORY).map((item) => (
          <div className="file-row" key={item.id}>
            <div>
              <div>{item.name}</div>
              <div className="mono">{shortId(item.walrusBlobId)}</div>
            </div>
            <span className="chip">Memory</span>
            <a className="ghost" href={walrusBlobUrl(item.walrusBlobId, network)} target="_blank" rel="noreferrer">Walrus</a>
          </div>
        ))}
      </div>
    </>
  );
}
