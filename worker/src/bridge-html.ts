/** HTTPS auth bridge page. The JS bundle is at /bridge.js. */
export function bridgePageHtml(): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Brave Shield Agents — Sign in</title>
    <style>
      :root { color-scheme: dark; }
      * { box-sizing: border-box; }
      body {
        margin: 0; min-height: 100vh; font-family: "Segoe UI", "SF Pro Display", system-ui, sans-serif;
        background:
          radial-gradient(1200px 400px at 50% -10%, rgba(39, 117, 202, 0.28), transparent 60%),
          #070b14;
        color: #f6f7fb;
        display: flex; align-items: center; justify-content: center; padding: 24px;
      }
      .card {
        width: min(440px, 100%);
        background: #161e2e;
        border: 1px solid rgba(255,255,255,0.08);
        border-radius: 24px;
        padding: 28px 24px;
        box-shadow: 0 18px 50px rgba(0,0,0,0.35);
      }
      h1 { margin: 0 0 8px; font-size: 24px; letter-spacing: -0.03em; }
      p { color: #8d95a8; line-height: 1.5; font-size: 14px; }
      #blurb { margin: 0 0 18px; }
      .actions { display: grid; gap: 10px; }
      button {
        font: inherit; cursor: pointer; border: 0; border-radius: 16px;
        padding: 13px 14px; font-weight: 650; color: #f6f7fb;
      }
      button:disabled { opacity: 0.55; cursor: not-allowed; }
      .btn-primary { background: linear-gradient(180deg, #3d8ee0, #2775ca); color: white; }
      .btn-secondary { background: #101826; color: #f6f7fb; border: 1px solid rgba(255,255,255,0.08); }
      .hint { margin: 0; font-size: 12px; color: #8d95a8; }
      .status { margin-top: 18px; font-size: 14px; }
      .ok { color: #3ee0b0; }
      .err { color: #ff6b7a; }
      #wallet-status, #provider-notes { margin: 0; font-size: 12px; }
      #signed-in { display: grid; gap: 10px; margin-top: 6px; }
      #signed-in[hidden] { display: none; }
      #signed-in-label { margin: 0; font-size: 15px; font-weight: 650; }
      #signed-in-detail { margin: 0; }
    </style>
  </head>
  <body>
    <div class="card">
      <h1>Brave Shield Agents</h1>
      <p class="hint">Atlas Edge Plane · WaaP / Passkey / Brave Wallet</p>
      <p id="blurb">Sign in on this HTTPS page hosted by Atlas. Passkeys stay in Brave / your device authenticator — this tab never sees a private key or seed phrase.</p>
      <div id="chooser" class="actions" hidden>
        <button type="button" class="btn-primary" id="btn-passkey-create">Create Passkey</button>
        <button type="button" class="btn-secondary" id="btn-passkey-signin">Sign in with existing Passkey</button>
        <p class="hint">Biometric sign-in in Brave — no seed phrase, no cookies.</p>
        <button type="button" class="btn-secondary" id="btn-wallet">Connect Brave Wallet</button>
        <button type="button" class="btn-secondary" id="btn-solana">Connect Brave Solana</button>
        <p id="wallet-status" class="hint"></p>
        <button type="button" class="btn-secondary" id="btn-waap">Continue with WaaP</button>
        <p id="provider-notes" class="hint"></p>
      </div>
      <div id="signed-in" hidden>
        <p id="signed-in-label" class="ok"></p>
        <p id="signed-in-detail" class="hint"></p>
        <button type="button" class="btn-secondary" id="btn-signout">Sign out</button>
      </div>
      <div id="status" class="status">Loading…</div>
    </div>
    <script type="module" src="/bridge.js"></script>
  </body>
</html>`;
}
