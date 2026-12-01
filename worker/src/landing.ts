/** Flagship Brave Shield Agents landing + live sandbox. No external CDNs. */

export const SHIELD_CONSOLE_JS = `(() => {
  const $ = (id) => document.getElementById(id);

  const SENDER = "0x8f3a1c2e9b74d056a0e18c4f27b9d3a1c6e5f8024b17d9c0a3e6f1b248c5d79e";
  const RECIPIENT = "0x2c91e8a04f5b6d1738a0c4e9f2b17d5a8c3e6f0194b2d7c5e8a1f3b046d9c27e";
  const KNOWN = "0xabcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";
  const LOOKALIKE = "0xabcdef01ffffffffffffffffffffffffffffffffffffffffffffffff23456789";

  const PRESETS = {
    safe: {
      recipient: RECIPIENT,
      amount: "1.00",
      body: {
        sender: SENDER,
        recipient: RECIPIENT,
        network: "mainnet",
        firewallPolicy: {
          firstTimeRecipient: false,
          trustedRecipients: [RECIPIENT],
          perTxCapBaseUnits: "50000000",
          dailyCapBaseUnits: "200000000",
          dailySpentBaseUnits: "0"
        }
      }
    },
    poison: {
      recipient: LOOKALIKE,
      amount: "1.00",
      body: {
        sender: SENDER,
        recipient: LOOKALIKE,
        network: "mainnet",
        knownAddresses: [KNOWN],
        firewallPolicy: {
          firstTimeRecipient: true,
          trustedRecipients: [KNOWN],
          perTxCapBaseUnits: "50000000",
          dailyCapBaseUnits: "200000000",
          dailySpentBaseUnits: "0"
        }
      }
    },
    oversized: {
      recipient: RECIPIENT,
      amount: "500.00",
      body: {
        sender: SENDER,
        recipient: RECIPIENT,
        network: "mainnet",
        firewallPolicy: {
          firstTimeRecipient: true,
          trustedRecipients: [],
          perTxCapBaseUnits: "50000000",
          dailyCapBaseUnits: "200000000",
          dailySpentBaseUnits: "0"
        }
      }
    }
  };

  const REASONS = {
    ADDRESS_POISONING: "The recipient looks like a known address — possible address poisoning.",
    NAME_REJECTED: "The recipient name failed an anti-spoofing check.",
    INVALID_TARGET: "Only a direct USDC transfer is allowed.",
    "Address-poisoning lookalike": "The recipient looks like a known address — possible address poisoning.",
    "Over per-transaction cap": "This amount is over the per-transaction cap.",
    "Daily cap exceeded": "This amount would exceed the daily spend cap.",
    "First-time recipient": "This is a first-time recipient.",
    "Invalid Move target": "Only a direct USDC transfer is allowed."
  };

  let selected = "safe";

  const setText = (id, value) => {
    const el = $(id);
    if (el) el.textContent = value;
  };

  async function loadStatus() {
    try {
      const res = await fetch("/api/cf/edge-status");
      if (!res.ok) throw new Error("status");
      const edge = await res.json();
      const colo = edge.colo || edge.edgeColo || "edge";
      const healthy = edge.ok !== false && (edge.sqliteHealthy || edge.durableObjects) && edge.kv !== false;
      const pill = $("edge-status");
      if (!pill) return;
      pill.dataset.state = healthy ? "ok" : "warn";
      setText("edge-status-label", "Edge · " + colo + " · " + (healthy ? "Healthy" : "Degraded"));
    } catch {
      const pill = $("edge-status");
      if (pill) pill.dataset.state = "warn";
      setText("edge-status-label", "Edge · unreachable");
    }
  }

  function plainReasons(data) {
    const out = [];
    const seen = new Set();
    const add = (text) => {
      if (!text || seen.has(text)) return;
      seen.add(text);
      out.push(text);
    };
    if (!data.ok && data.code && REASONS[data.code]) add(REASONS[data.code]);
    for (const label of data.firewall && data.firewall.labels ? data.firewall.labels : []) {
      add(REASONS[label] || label);
    }
    if (out.length === 0) {
      add(data.ok ? "This looks like a standard zero-fee USDC payment." : (data.error || "This transfer was rejected."));
    }
    return out.slice(0, 2);
  }

  function verdictLabel(verdict) {
    if (verdict === "allow") return "Allow";
    if (verdict === "require-step-up") return "Review";
    return "Block";
  }

  function applyPreset(key) {
    selected = key in PRESETS ? key : "safe";
    const preset = PRESETS[selected];
    const recipient = $("recipient");
    const amount = $("amount");
    if (recipient) recipient.value = preset.recipient;
    if (amount) amount.value = preset.amount;
    document.querySelectorAll("[data-preset]").forEach((other) => {
      const on = other.getAttribute("data-preset") === selected;
      other.classList.toggle("is-active", on);
      other.setAttribute("aria-selected", on ? "true" : "false");
    });
  }

  function buildBody() {
    const preset = PRESETS[selected];
    const recipient = (($("recipient") && $("recipient").value) || "").trim();
    const amount = (($("amount") && $("amount").value) || "").trim() || "1.00";
    const body = Object.assign({}, preset.body, {
      recipient: recipient || preset.recipient,
      amount: amount,
      knownAddresses: preset.body.knownAddresses || [KNOWN]
    });
    delete body.amountBaseUnits;
    return body;
  }

  async function runInspect() {
    const btn = $("inspect-btn");
    const result = $("result");
    const raw = $("inspect-raw");
    if (btn) btn.disabled = true;
    setText("inspect-btn-label", "Inspecting…");
    try {
      const res = await fetch("/api/tx/inspect", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(buildBody())
      });
      const data = await res.json();
      const verdict = data.verdict || (data.ok ? "allow" : "block");
      const score = typeof data.riskScore === "number" ? data.riskScore : (data.ok ? 8 : 90);
      result.hidden = false;
      result.dataset.verdict = verdict;
      setText("verdict-badge", verdictLabel(verdict));
      setText("risk-num", String(score));
      const bar = $("risk-bar");
      if (bar) bar.style.width = Math.max(4, Math.min(100, score)) + "%";
      const list = $("reason-list");
      if (list) {
        list.replaceChildren();
        for (const reason of plainReasons(data)) {
          const li = document.createElement("li");
          li.textContent = reason;
          list.append(li);
        }
      }
      setText(
        "approval-note",
        (data.humanApproval && data.humanApproval.reason) ||
          "Human approval required. This Worker never auto-signs USDC transfers."
      );
      if (raw) raw.textContent = JSON.stringify(data, null, 2);
    } catch (err) {
      result.hidden = false;
      result.dataset.verdict = "block";
      setText("verdict-badge", "Error");
      setText("risk-num", "—");
      const list = $("reason-list");
      if (list) {
        list.replaceChildren();
        const li = document.createElement("li");
        li.textContent = err instanceof Error ? err.message : "Inspection failed.";
        list.append(li);
      }
    } finally {
      if (btn) btn.disabled = false;
      setText("inspect-btn-label", "Inspect");
    }
  }

  document.querySelectorAll("[data-preset]").forEach((btn) => {
    btn.addEventListener("click", () => {
      applyPreset(btn.getAttribute("data-preset") || "safe");
    });
  });

  $("inspect-btn")?.addEventListener("click", () => { void runInspect(); });

  const AGENT_LABELS = {
    allow: "Allow",
    warn: "Review",
    block: "Block",
    ok: "Clear",
    skipped: "Skipped",
    error: "Error",
    idle: "Idle",
    running: "Running"
  };

  function stampFor(status) {
    return AGENT_LABELS[status] || status || "Idle";
  }

  function setAgentRow(id, status, summary) {
    const row = document.querySelector('[data-agent="' + id + '"]');
    if (!row) return;
    row.dataset.status = status || "idle";
    const stamp = row.querySelector("[data-stamp]");
    if (stamp) stamp.textContent = stampFor(status);
    const detail = row.querySelector(".who span");
    if (detail && summary) detail.textContent = summary;
  }

  function resetRoster() {
    document.querySelectorAll("[data-agent]").forEach((row) => {
      const id = row.getAttribute("data-agent");
      const defaults = {
        vale: "Director — coordinates the mission and never signs.",
        wren: "Name and identity — ENS, SuiNS, and homoglyph checks.",
        ives: "Threat analyst — poisoning, known-bad lists, memory recall.",
        mora: "Tech specialist — transaction decode and Sui dry-run.",
        pritchard: "Memory handler — writes findings when permitted.",
        quinn: "Communications — optional advisory briefing."
      };
      setAgentRow(id, "running", defaults[id]);
    });
  }

  async function runMission() {
    const btn = $("mission-btn");
    const result = $("mission-result");
    const raw = $("mission-raw");
    if (btn) btn.disabled = true;
    setText("mission-btn-label", "Running…");
    resetRoster();
    try {
      const brief = (($("mission-brief") && $("mission-brief").value) || "").trim()
        || "check this transfer to alice.eth for 50 USDC on Sui";
      const res = await fetch("/api/shield/mission", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          brief: brief,
          useDemoSender: true,
          knownAddresses: [KNOWN],
          remember: false,
          reason: false
        })
      });
      const data = await res.json();
      const verdict = data.verdict || "block";
      const score = typeof data.riskScore === "number" ? data.riskScore : 0;
      if (result) {
        result.hidden = false;
        result.dataset.verdict = verdict === "warn" ? "require-step-up" : verdict;
      }
      setText("mission-badge", verdictLabel(verdict === "warn" ? "require-step-up" : verdict));
      setText("mission-risk", String(score));
      const bar = $("mission-risk-bar");
      if (bar) bar.style.width = Math.max(4, Math.min(100, score)) + "%";
      setText("mission-summary", data.summary || data.error || "Mission finished.");
      setText(
        "mission-approval",
        (data.humanApproval && data.humanApproval.reason) ||
          "Human approval required. This Worker never auto-signs USDC transfers."
      );
      for (const agent of data.agents || []) {
        setAgentRow(agent.id, agent.status, agent.summary);
      }
      if (raw) raw.textContent = JSON.stringify(data, null, 2);
    } catch (err) {
      if (result) {
        result.hidden = false;
        result.dataset.verdict = "block";
      }
      setText("mission-badge", "Error");
      setText("mission-risk", "—");
      setText("mission-summary", err instanceof Error ? err.message : "Mission failed.");
    } finally {
      if (btn) btn.disabled = false;
      setText("mission-btn-label", "Run mission");
    }
  }

  $("mission-btn")?.addEventListener("click", () => { void runMission(); });
  applyPreset("safe");
  void loadStatus();
})();
`;

export const LANDING_HEADERS: Record<string, string> = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'content-security-policy': [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "connect-src 'self'",
    "frame-src 'none'",
    "worker-src 'none'",
    "object-src 'none'",
    "base-uri 'self'",
  ].join('; '),
};

export const SHIELD_CONSOLE_HEADERS: Record<string, string> = {
  'content-type': 'application/javascript; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
};

export function braveShieldAgentsLandingHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="description" content="Brave Shield Agents — zero-fee Sui USDC agent payments with human-approved wallet shields." />
  <title>Brave Shield Agents</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #0a0a0b;
      --fg: #f4f1ec;
      --muted: #8d8983;
      --quiet: #6b6762;
      --line: rgba(255,255,255,.08);
      --fill: rgba(255,255,255,.045);
      --fill-2: rgba(255,255,255,.07);
      --flame: #fb542b;
      --ok: #3dd68c;
      --warn: #f0b429;
      --bad: #ff6b6b;
      --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
    }
    * { box-sizing: border-box; }
    html, body { margin: 0; padding: 0; }
    body {
      min-height: 100vh;
      font-family: var(--sans);
      background:
        radial-gradient(800px 420px at 50% -120px, rgba(251,84,43,.10), transparent 60%),
        var(--bg);
      color: var(--fg);
      -webkit-font-smoothing: antialiased;
    }
    a { color: inherit; text-decoration: none; }
    a:hover { color: var(--fg); }
    .wrap { width: min(760px, calc(100% - 40px)); margin: 0 auto; }
    header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      padding: 22px 0 8px;
    }
    .brand {
      display: flex;
      align-items: center;
      gap: 10px;
      font-size: 14px;
      font-weight: 600;
      letter-spacing: -.02em;
    }
    .brand svg { display: block; }
    nav.top {
      display: flex;
      gap: 22px;
      font-size: 13px;
      color: var(--muted);
    }
    nav.top a { transition: color .15s ease; }
    .hero { padding: 72px 0 40px; }
    h1 {
      margin: 0 0 16px;
      font-size: clamp(36px, 6.4vw, 60px);
      font-weight: 560;
      letter-spacing: -.046em;
      line-height: 1.04;
    }
    .lede {
      margin: 0 0 22px;
      max-width: 34em;
      font-size: 17px;
      line-height: 1.55;
      color: var(--muted);
    }
    .status {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      font-size: 12px;
      letter-spacing: .01em;
      color: var(--quiet);
    }
    .dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: var(--quiet);
      box-shadow: 0 0 0 3px rgba(255,255,255,.04);
    }
    .status[data-state="ok"] .dot { background: var(--ok); box-shadow: 0 0 0 3px rgba(61,214,140,.12); }
    .status[data-state="warn"] .dot { background: var(--warn); box-shadow: 0 0 0 3px rgba(240,180,41,.12); }
    .card {
      padding: 22px;
      border: 1px solid var(--line);
      border-radius: 20px;
      background: linear-gradient(180deg, rgba(255,255,255,.035), rgba(255,255,255,.015));
      box-shadow: 0 24px 80px rgba(0,0,0,.28);
    }
    .card h2 {
      margin: 0 0 16px;
      font-size: 13px;
      font-weight: 600;
      letter-spacing: .08em;
      text-transform: uppercase;
      color: var(--quiet);
    }
    .fields {
      display: grid;
      grid-template-columns: minmax(0, 1fr) 120px;
      gap: 8px;
      margin: 0 0 8px;
    }
    .field { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
    .field label {
      font-size: 11px;
      font-weight: 600;
      letter-spacing: .04em;
      text-transform: uppercase;
      color: var(--quiet);
    }
    .field input {
      appearance: none;
      width: 100%;
      border: 1px solid var(--line);
      background: var(--fill);
      color: var(--fg);
      border-radius: 10px;
      padding: 10px 12px;
      font: 13px/1.4 ui-monospace, SFMono-Regular, Menlo, monospace;
      outline: none;
      transition: border-color .15s ease;
    }
    .field input:focus { border-color: rgba(251,84,43,.45); }
    .hint {
      margin: 0 0 14px;
      font-size: 12px;
      line-height: 1.45;
      color: var(--quiet);
    }
    .tabs {
      display: flex;
      padding: 4px;
      margin-bottom: 14px;
      border-radius: 12px;
      background: var(--fill);
    }
    .tabs button {
      flex: 1;
      appearance: none;
      border: 0;
      background: transparent;
      color: var(--muted);
      font: inherit;
      font-size: 13px;
      font-weight: 550;
      padding: 9px 10px;
      border-radius: 9px;
      cursor: pointer;
      transition: background .16s ease, color .16s ease, box-shadow .16s ease;
    }
    .tabs button.is-active {
      color: var(--fg);
      background: #1a1a1d;
      box-shadow: 0 1px 0 rgba(255,255,255,.06), 0 6px 16px rgba(0,0,0,.25);
    }
    .primary {
      appearance: none;
      width: 100%;
      border: 0;
      cursor: pointer;
      font: inherit;
      font-weight: 600;
      font-size: 14px;
      color: #fff;
      padding: 12px 16px;
      border-radius: 12px;
      background: var(--flame);
      transition: filter .15s ease, transform .15s ease;
    }
    .primary:hover { filter: brightness(1.06); }
    .primary:disabled { opacity: .6; cursor: default; }
    .result {
      margin-top: 18px;
      padding-top: 18px;
      border-top: 1px solid var(--line);
    }
    .verdict-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      margin-bottom: 14px;
    }
    .badge {
      display: inline-flex;
      align-items: center;
      height: 28px;
      padding: 0 10px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 650;
      letter-spacing: .04em;
      text-transform: uppercase;
      border: 1px solid var(--line);
      color: var(--muted);
    }
    .result[data-verdict="allow"] .badge { color: var(--ok); border-color: rgba(61,214,140,.28); background: rgba(61,214,140,.08); }
    .result[data-verdict="require-step-up"] .badge { color: var(--warn); border-color: rgba(240,180,41,.3); background: rgba(240,180,41,.1); }
    .result[data-verdict="block"] .badge { color: var(--bad); border-color: rgba(255,107,107,.3); background: rgba(255,107,107,.08); }
    .risk { flex: 1; max-width: 220px; text-align: right; }
    .risk span { font-size: 12px; color: var(--quiet); }
    .risk strong { display: inline-block; min-width: 1.5em; margin-left: 6px; font-size: 16px; font-weight: 600; color: var(--fg); }
    .bar {
      margin-top: 8px;
      height: 4px;
      border-radius: 99px;
      background: var(--fill-2);
      overflow: hidden;
    }
    .bar > i {
      display: block;
      width: 0;
      height: 100%;
      border-radius: inherit;
      background: var(--ok);
      transition: width .28s ease;
    }
    .result[data-verdict="require-step-up"] .bar > i { background: var(--warn); }
    .result[data-verdict="block"] .bar > i { background: var(--bad); }
    .reasons {
      margin: 0 0 14px;
      padding: 0;
      list-style: none;
      color: var(--fg);
      font-size: 15px;
      line-height: 1.5;
    }
    .reasons li + li { margin-top: 6px; }
    .note { margin: 0; font-size: 13px; line-height: 1.5; color: var(--muted); }
    details {
      margin-top: 14px;
      color: var(--quiet);
      font-size: 12px;
    }
    details summary { cursor: pointer; color: var(--muted); }
    pre {
      margin: 8px 0 0;
      max-height: 220px;
      overflow: auto;
      padding: 12px;
      border-radius: 10px;
      background: #080809;
      border: 1px solid var(--line);
      font: 11px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace;
      color: #c9c4bc;
    }
    .features {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 20px 24px;
      padding: 36px 0 56px;
    }
    .features h3 {
      margin: 0 0 6px;
      font-size: 13px;
      font-weight: 600;
      letter-spacing: -.01em;
    }
    .features p { margin: 0; font-size: 13px; line-height: 1.5; color: var(--muted); }
    footer {
      display: flex;
      justify-content: space-between;
      gap: 16px;
      padding: 0 0 40px;
      border-top: 0;
      color: var(--quiet);
      font-size: 12px;
    }
    footer nav { display: flex; gap: 16px; }
    footer a { color: var(--quiet); transition: color .15s ease; }
    footer a:hover { color: var(--muted); }

    .mission { margin-top: 18px; }
    .roster {
      list-style: none;
      margin: 0 0 4px;
      padding: 0;
    }
    .agent {
      display: grid;
      grid-template-columns: 8px minmax(0, 1fr) auto;
      gap: 10px;
      align-items: start;
      padding: 10px 0;
      border-top: 1px solid var(--line);
    }
    .agent:first-child { border-top: 0; }
    .agent .dot { margin-top: 5px; }
    .agent[data-status="ok"] .dot { background: var(--ok); box-shadow: 0 0 0 3px rgba(61,214,140,.12); }
    .agent[data-status="warn"] .dot { background: var(--warn); box-shadow: 0 0 0 3px rgba(240,180,41,.12); }
    .agent[data-status="block"], .agent[data-status="error"] { }
    .agent[data-status="block"] .dot, .agent[data-status="error"] .dot { background: var(--bad); box-shadow: 0 0 0 3px rgba(255,107,107,.12); }
    .agent[data-status="skipped"] .dot, .agent[data-status="idle"] .dot, .agent[data-status="running"] .dot { background: var(--quiet); }
    .agent .who { min-width: 0; }
    .agent .who strong { display: block; font-size: 14px; font-weight: 600; letter-spacing: -.01em; }
    .agent .who span { display: block; margin-top: 2px; font-size: 12px; color: var(--muted); line-height: 1.45; }
    .agent .stamp {
      font-size: 11px;
      font-weight: 650;
      letter-spacing: .04em;
      text-transform: uppercase;
      color: var(--quiet);
      padding-top: 2px;
    }
    .brief-field { margin-bottom: 14px; }
    .brief-field input { font: 13px/1.4 var(--sans); }

    @media (max-width: 680px) {
      .wrap { width: min(760px, calc(100% - 32px)); }
      .hero { padding: 44px 0 28px; }
      .tabs { flex-direction: column; }
      .fields { grid-template-columns: 1fr; }
      .features { grid-template-columns: 1fr; gap: 16px; padding-bottom: 40px; }
      header, footer { flex-wrap: wrap; }
      .risk { max-width: none; }
    }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <div class="brand">
        <svg width="22" height="22" viewBox="0 0 32 32" aria-hidden="true">
          <path fill="#fb542b" d="M16 2l12 5v9c0 8.2-5.4 14.3-12 16.8C9.4 30.3 4 24.2 4 16V7l12-5z"/>
          <path fill="#0a0a0b" d="M16 8.2l6.5 2.4v5.1c0 4.3-2.8 7.5-6.5 8.8-3.7-1.3-6.5-4.5-6.5-8.8v-5.1L16 8.2z"/>
          <path fill="#ff7a3d" d="M14.6 16.7l-2.1-2.1-1.5 1.5 3.6 3.6 6.1-6.1-1.5-1.5z"/>
        </svg>
        Brave Shield Agents
      </div>
      <nav class="top" aria-label="Primary">
        <a href="/waap-bridge">Sign in</a>
        <a href="/demo/creator">Demo</a>
        <a href="https://github.com/arbuthnot-eth/brave-sui-usdc">GitHub</a>
      </nav>
    </header>

    <section class="hero">
      <h1>Human shields for agent payments.</h1>
      <p class="lede">Zero-fee Sui USDC agent payments, protected by human-approved wallet shields. Nothing is signed until you say so.</p>
      <div class="status" id="edge-status" data-state="">
        <span class="dot" aria-hidden="true"></span>
        <span id="edge-status-label">Edge · …</span>
      </div>
    </section>

    <section class="card" aria-labelledby="check-title">
      <h2 id="check-title">Shield Check</h2>
      <div class="tabs" role="tablist" aria-label="Inspection presets">
        <button type="button" class="is-active" role="tab" aria-selected="true" data-preset="safe">Safe Payment</button>
        <button type="button" role="tab" aria-selected="false" data-preset="poison">Address Poisoning</button>
        <button type="button" role="tab" aria-selected="false" data-preset="oversized">Oversized Spend</button>
      </div>
      <div class="fields">
        <div class="field">
          <label for="recipient">Recipient</label>
          <input id="recipient" name="recipient" type="text" spellcheck="false" autocomplete="off" placeholder="0x… or name" />
        </div>
        <div class="field">
          <label for="amount">USDC</label>
          <input id="amount" name="amount" type="text" inputmode="decimal" spellcheck="false" autocomplete="off" placeholder="1.00" />
        </div>
      </div>
      <p class="hint">Use a preset, or paste a Sui address or a spoofed name such as аlice.eth.</p>
      <button type="button" class="primary" id="inspect-btn"><span id="inspect-btn-label">Inspect</span></button>
      <div class="result" id="result" hidden>
        <div class="verdict-row">
          <span class="badge" id="verdict-badge">Allow</span>
          <div class="risk">
            <span>Risk</span><strong id="risk-num">—</strong>
            <div class="bar"><i id="risk-bar"></i></div>
          </div>
        </div>
        <ul class="reasons" id="reason-list"></ul>
        <p class="note" id="approval-note">Human approval required. This Worker never auto-signs USDC transfers.</p>
        <details>
          <summary>Raw response</summary>
          <pre id="inspect-raw"></pre>
        </details>
      </div>
    </section>


    <section class="card mission" aria-labelledby="mission-title">
      <h2 id="mission-title">Shield Mission</h2>
      <div class="field brief-field">
        <label for="mission-brief">Brief</label>
        <input id="mission-brief" name="mission-brief" type="text" spellcheck="false" autocomplete="off" value="check this transfer to alice.eth for 50 USDC on Sui" />
      </div>
      <p class="hint">Director Vale sends the brief to specialists in parallel. Each one reports findings. Nothing is signed.</p>
      <button type="button" class="primary" id="mission-btn"><span id="mission-btn-label">Run mission</span></button>
      <ul class="roster" id="mission-roster" aria-label="Specialist team">
        <li class="agent" data-agent="vale" data-status="idle"><span class="dot" aria-hidden="true"></span><div class="who"><strong>Vale</strong><span>Director — coordinates the mission and never signs.</span></div><div class="stamp" data-stamp>Idle</div></li>
        <li class="agent" data-agent="wren" data-status="idle"><span class="dot" aria-hidden="true"></span><div class="who"><strong>Wren</strong><span>Name and identity — ENS, SuiNS, and homoglyph checks.</span></div><div class="stamp" data-stamp>Idle</div></li>
        <li class="agent" data-agent="ives" data-status="idle"><span class="dot" aria-hidden="true"></span><div class="who"><strong>Ives</strong><span>Threat analyst — poisoning, known-bad lists, memory recall.</span></div><div class="stamp" data-stamp>Idle</div></li>
        <li class="agent" data-agent="mora" data-status="idle"><span class="dot" aria-hidden="true"></span><div class="who"><strong>Mora</strong><span>Tech specialist — transaction decode and Sui dry-run.</span></div><div class="stamp" data-stamp>Idle</div></li>
        <li class="agent" data-agent="pritchard" data-status="idle"><span class="dot" aria-hidden="true"></span><div class="who"><strong>Pritchard</strong><span>Memory handler — writes findings when permitted.</span></div><div class="stamp" data-stamp>Idle</div></li>
        <li class="agent" data-agent="quinn" data-status="idle"><span class="dot" aria-hidden="true"></span><div class="who"><strong>Quinn</strong><span>Communications — optional advisory briefing.</span></div><div class="stamp" data-stamp>Idle</div></li>
      </ul>
      <div class="result" id="mission-result" hidden>
        <div class="verdict-row">
          <span class="badge" id="mission-badge">Allow</span>
          <div class="risk">
            <span>Risk</span><strong id="mission-risk">—</strong>
            <div class="bar"><i id="mission-risk-bar"></i></div>
          </div>
        </div>
        <p class="note" id="mission-summary"></p>
        <p class="note" id="mission-approval">Human approval required. This Worker never auto-signs USDC transfers.</p>
        <details>
          <summary>Mission trace</summary>
          <pre id="mission-raw"></pre>
        </details>
      </div>
    </section>

    <section class="features" aria-label="Capabilities">
      <div>
        <h3>Zero-Fee Sui USDC</h3>
        <p>Protocol-level gasless Circle USDC for agent payments.</p>
      </div>
      <div>
        <h3>Native C++/Rust Firewall</h3>
        <p>Homoglyph and address-poisoning checks before you sign.</p>
      </div>
      <div>
        <h3>Cloudflare Edge Ledger</h3>
        <p>SQLite Durable Objects for leases, receipts, and audit.</p>
      </div>
    </section>

    <footer>
      <span>Proof</span>
      <nav aria-label="Proof">
        <a href="https://github.com/arbuthnot-eth/brave-sui-usdc/actions/workflows/ci.yml">CI</a>
        <a href="https://suiscan.xyz/testnet/object/0xd101170585c7b0499365b55fbcad806365b86dcaee14692a9d704abd12bb454f">Testnet package</a>
        <a href="/metrics">/metrics</a>
        <a href="/api/v1/slo">/api/v1/slo</a>
        <a href="/api/mcp">/api/mcp</a>
      </nav>
    </footer>
  </div>
  <script src="/shield-console.js" defer></script>
</body>
</html>
`;
}

export function shieldConsoleJs(): string {
  return SHIELD_CONSOLE_JS;
}
