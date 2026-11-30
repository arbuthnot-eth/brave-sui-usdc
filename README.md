# Sui USDC — Brave MV3 wallet

A consumer-grade Brave (Chromium) Manifest V3 extension for **Circle USDC on Sui** with:

- **WaaP social login** (`@human.tech/waap-sdk` 1.3.0) — Google, X, Discord, GitHub, email, or phone. No seed phrases. Keys never leave the official WaaP iframe / MPC boundary.
- **Ika dWallets** (`@ika.xyz/sdk` 0.3.1) — create or connect a 2PC-MPC dWallet under the WaaP Sui address for Bitcoin, Ethereum, and Solana readiness.
- **Protocol-level gasless USDC** on Sui mainnet via `@mysten/sui` + `SuiGrpcClient` and `0x2::balance::send_funds` (minimum 0.01 USDC). The popup shows a **No network fee** badge.
- **SuiNS** recipient resolution, Circle deny-list hook, and an optional Cloudflare Worker sponsor fallback for testnet or congestion.
- **`@mysten/wallet-standard`** injection so Sui dapps in Brave discover this wallet.
- **Personal private backend** — Seal-encrypted Walrus vault (Dropbox-like), revocable strawman `AgentCap`s with official `sui::allowance` USDC caps, and Walrus-backed agent memory. Move package: `move/personal_vault`.

This follows the production flows already used in [`arbuthnot-eth/passki`](https://github.com/arbuthnot-eth/passki) and the published Ika SDK documented by [`arbuthnot-eth/dika`](https://github.com/arbuthnot-eth/dika). WaaP is the Sui signer. Ika does not sign the USDC transfer; it adds multi-chain addresses under the same account.

## Architecture

```
Sui dapp  --Wallet Standard-->  inpage.js  -->  content.js  -->  background
                                                                  |
                                                         chrome.storage
                                                                  |
Popup / side panel  --opens-->  HTTPS WaaP bridge (Cloudflare Worker
                                or cloudflared tunnel)
                                                                  |
                                                    WaaP iframe (waap.xyz)
                                                                  |
                                                          Ika WASM (DKG)
                                                                  |
                                               Sui gRPC-Web (SuiGrpcClient)
                                               POST /api/sponsor (fallback)
```

1. **Sign in** opens the **HTTPS WaaP bridge** served by the Cloudflare Worker (`GET /waap-bridge`). `initWaaPSui` cannot complete its iframe ping from a `chrome-extension://` parent (`Wallet ping timed out` in Brave Nightly). The official `waap.xyz` iframe only handshakes with a real `https://` (or localhost) origin. The extension does **not** mount WaaP in the offscreen document when the bridge URL is set. The bridge tab talks back over `chrome.runtime.connect` (`externally_connectable`) with a one-time `state` nonce so random sites cannot spoof login.
2. WaaP returns a Sui address. The extension stores only that address and UI state — never a seed, never a user share. Keep the bridge tab open to approve sends.
3. **Send USDC** builds a PTB of `0x2::balance::send_funds` with the canonical Circle USDC type, empty `gasPayment`, and `gasPrice` / `gasBudget` of 0 when the SDK exposes `tx.balance()`. WaaP signs and executes. Below 0.01 USDC, self-sends, the zero address, and Circle deny-listed recipients are rejected.
4. **Ika**: existing `DWalletCap` objects on the Sui address are discovered and shown (BTC / ETH / SOL). Creating a new dWallet derives a recoverable 32-byte seed in memory only: `sha256("brave-sui-usdc-ika-user-share-seed:v1" ‖ signatureBytes)` from two identical WaaP personal-message signatures (same method as passki, with this product’s own domain). Ika DKG currently uses **mainnet** table IDs only.

Canonical USDC types:

- Mainnet: `0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC`
- Testnet: `0xa1ec7fc00a6f40db9693ad1415d0c193ad3906494428cf252621037bd7117e29::usdc::USDC`

## Setup

```bash
cd /workspace/projects/brave-sui-usdc
cp .env.example .env        # optional
npm install --legacy-peer-deps
npm test
npm run typecheck
npm run build
```

The packed extension is written to `dist/`.

### Environment variables

There is **no WaaP app ID**. Passki also uses none — only `initWaaPSui({ useStaging, config })`.

| Variable | Default | Purpose |
| --- | --- | --- |
| `VITE_SUI_NETWORK` | `mainnet` | `mainnet` or `testnet` |
| `VITE_WAAP_STAGING` | `false` | `true` to point WaaP at staging |
| `VITE_WAAP_BRIDGE_URL` | `https://sui-usdc-worker.brandon-arbuthnot.workers.dev` | HTTPS Worker origin for WaaP login. Override with `http://localhost:8787` for local wrangler, or a trycloudflare.com URL. Set to `off` only to force the legacy in-extension iframe (broken in Brave). |
| `VITE_SPONSOR_URL` | `${VITE_WAAP_BRIDGE_URL}/api/sponsor` | Worker gas station: `POST { transactionBlockB64, sender, network, mode? }` → `{ signature, digest? }` |
| `VITE_CIRCLE_DENYLIST_URL` | _(empty)_ | Optional JSON deny list (array or `{ "addresses": [...] }`) |
| `VITE_SUI_GRPC_URL` | official fullnode | Override the primary gRPC-Web URL |

Ika network config comes from `getNetworkConfig('mainnet' \| 'testnet')` in `@ika.xyz/sdk`. No extra Ika API key is required.

## Sign-in

The popup's primary CTA is **Continue with Passkey**. That opens the HTTPS Worker bridge at `https://sui-usdc-worker.brandon-arbuthnot.workers.dev` (`/auth-bridge` or `/waap-bridge`) and uses Sui native WebAuthn secp256r1 passkeys (`@mysten/sui/keypairs/passkey`, `rpId = location.hostname`). The private key never leaves Brave / the OS authenticator. **Connect Brave Wallet** uses Wallet Standard on that same HTTPS page. **Continue with WaaP** remains as a third option (started only after a click — auto-starting WaaP on page load is what previously hit `Wallet ping timed out.`).

## Load unpacked in Brave

1. Build as above (`npm run build`).
2. Open `brave://extensions`.
3. Turn on **Developer mode**.
4. Click **Load unpacked** and select the `dist/` folder (not the repo root).
5. Start the Worker and (for real WaaP) a cloudflared HTTPS tunnel — see [`worker/README.md`](worker/README.md):
   `npm run worker:dev` and `cloudflared tunnel --url http://localhost:8787`.
6. Pin **Sui USDC**. The popup defaults to the deployed Worker at `https://sui-usdc-worker.brandon-arbuthnot.workers.dev`. Paste `http://localhost:8787` or a `*.trycloudflare.com` URL to override, then click **Continue with WaaP**. Complete social login in the HTTPS tab and keep that tab open to approve sends.


## Personal private backend

The **Vault**, **Agents**, and **Memory** tabs turn the wallet into a consumer private backend on Sui + Walrus:

- **Vault** — encrypt a note or file (Seal when `VITE_VAULT_PACKAGE_ID` is set; otherwise a local AES-GCM envelope), upload a deletable Walrus blob via the Worker proxy, and keep a user-owned blob registry.
- **Agents** — mint a disposable Ed25519 “strawman” key with scoped rights (`READ_VAULT`, `WRITE_STORAGE`, `READ_MEMORY`, `APPEND_MEMORY`, `SPEND_USDC`), optional official `sui::allowance` USDC cap, and one-click revoke (wipes the Worker-held key). The agent never receives the WaaP / Ika root key.
- **Memory** — run a bounded Worker task (`append_note` or `summarize`) under those scopes and append an encrypted snapshot to the `MemoryHead` chain on Walrus.

The Move package lives at `move/personal_vault` (`PersonalVault`, `AgentCap`, `seal_approve_owner`, `seal_approve_agent`). Publish it with Sui CLI ≥ 1.80, then set `VITE_VAULT_PACKAGE_ID` / `VITE_VAULT_PACKAGE_LATEST`. Until then the UI works against local state + Walrus.

## Cloudflare Worker

The Worker in `worker/` serves the HTTPS WaaP bridge, the locked-down `POST /api/sponsor` gas station, a CORS-clean Walrus proxy (`/api/walrus/*`), and the strawman agent runner (`/api/agent/*`). Full commands are in [`worker/README.md`](worker/README.md).

```bash
npm run worker:dev
# in another terminal:
cloudflared tunnel --url http://localhost:8787
```

## Push to GitHub

This directory is a local git repo with an initial commit. It is not pushed until a repository URL exists.

```bash
cd /workspace/projects/brave-sui-usdc
git remote add origin git@github.com:<org>/<repo>.git   # or https://github.com/<org>/<repo>.git
git push -u origin main
```

## Security notes

- Keys never leave WaaP. This extension does not generate, import, or persist seed phrases or Ika user shares (the share seed is memory-only for DKG). Strawman agent secrets are sent only to the Worker runner and are wiped on revoke; they are never stored next to the WaaP session.
- The Wallet Standard inpage script cannot see keys; it only forwards sign requests.
- Extension CSP allows `wasm-unsafe-eval` (Ika WASM), WaaP frames at `https://waap.xyz` (and Silk aliases), and Sui / Ika HTTPS / WSS endpoints.
- DKG is not a gasless USDC transfer and may need a little SUI or the optional sponsor hook. USDC sends on mainnet do not.
