/** Minimal HTTPS WaaP bridge page. The JS bundle is at /bridge.js. */
export function bridgePageHtml(): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Sui USDC — WaaP sign-in</title>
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
      .status { margin-top: 18px; font-size: 14px; }
      .ok { color: #3ee0b0; }
      .err { color: #ff6b7a; }
    </style>
  </head>
  <body>
    <div class="card">
      <h1>Sui USDC</h1>
      <p>Sign in with WaaP on this HTTPS page. Keys stay in the official WaaP iframe — this tab only relays your Sui address and signatures back to the Brave extension.</p>
      <div id="status" class="status">Starting WaaP…</div>
    </div>
    <script type="module" src="/bridge.js"></script>
  </body>
</html>`;
}
