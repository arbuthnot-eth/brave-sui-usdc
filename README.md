# Sui USDC — Brave MV3 wallet

A consumer-grade Brave (Chromium) Manifest V3 extension for **Circle USDC on Sui** with:

- **WaaP social login** (`@human.tech/waap-sdk` 1.3.0) — Google, X, Discord, GitHub, email, or phone. No seed phrases. Keys never leave the official WaaP iframe / MPC boundary.
- **Ika dWallets** (`@ika.xyz/sdk` 0.3.1) — create or connect a 2PC-MPC dWallet under the WaaP Sui address for Bitcoin, Ethereum, and Solana readiness.
- **Protocol-level gasless USDC** on Sui mainnet via `@mysten/sui` + `SuiGrpcClient` and `0x2::balance::send_funds` (minimum 0.01 USDC). The popup shows a **No network fee** badge.
- **SuiNS** recipient resolution, Circle deny-list hook, and an optional Cloudflare Worker sponsor fallback for testnet or congestion.
- **`@mysten/wallet-standard`** injection so Sui dapps in Brave discover this wallet.

This follows the production flows already used in [`arbuthnot-eth/passki`](https://github.com/arbuthnot-eth/passki) and the published Ika SDK documented by [`arbuthnot-eth/dika`](https://github.com/arbuthnot-eth/dika). WaaP is the Sui signer. Ika does not sign the USDC transfer; it adds multi-chain addresses under the same account.

## Architecture

```
Sui dapp  --Wallet Standard-->  inpage.js  -->  content.js  -->  background
                                                                  |     |
                                                         chrome.storage  |
                                                                  |     v
Popup / side panel / onboarding tab  <------------------>  offscreen document
                                                                  |
                                                    WaaP iframe (waap.xyz)
                                                                  |
                                                          Ika WASM (DKG)
                                                                  |
                                               Sui gRPC-Web (SuiGrpcClient)
```

1. **Sign in** happens in a full **onboarding tab** so the WaaP OAuth / social iframe can complete. The popup is too small and would close mid-login. An offscreen document keeps the WaaP iframe alive afterward for signing.
2. WaaP returns a Sui address. The extension stores only that address and UI state — never a seed, never a user share.
3. **Send USDC** builds a PTB of `0x2::balance::send_funds` with the canonical Circle USDC type, empty `gasPayment`, and `gasPrice` / `gasBudget` of 0 when the SDK exposes `tx.balance()`. WaaP signs and executes. Below 0.01 USDC, self-sends, the zero address, and Circle deny-listed recipients are rejected.
4. **Ika**: existing `DWalletCap` objects on the Sui address are discovered and shown (BTC / ETH / SOL). Creating a new dWallet derives a recoverable 32-byte seed in memory only: `sha256("brave-sui-usdc-ika-user-share-seed:v1" ‖ signatureBytes)` from two identical WaaP personal-message signatures (same method as passki, with this product’s own domain). Ika DKG currently uses **mainnet** table IDs only.

Canonical USDC types:

- Mainnet: `0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC`
- Testnet: `0xa1ec7fc00a6f40db9693ad1415d0c193ad3906494428cf252621037bd7117e29::usdc::USDC`

## Setup

```bash
cd /workspace/projects/brave-sui-usdc
cp .env.example .env        # optional
npm install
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
| `VITE_SPONSOR_URL` | _(empty)_ | Optional Worker: `POST { transactionBlockB64, sender, network }` → `{ signature, digest? }` |
| `VITE_CIRCLE_DENYLIST_URL` | _(empty)_ | Optional JSON deny list (array or `{ "addresses": [...] }`) |
| `VITE_SUI_GRPC_URL` | official fullnode | Override the primary gRPC-Web URL |

Ika network config comes from `getNetworkConfig('mainnet' \| 'testnet')` in `@ika.xyz/sdk`. No extra Ika API key is required.

## Load unpacked in Brave

1. Build as above (`npm run build`).
2. Open `brave://extensions`.
3. Turn on **Developer mode**.
4. Click **Load unpacked** and select the `dist/` folder (not the repo root).
5. Pin **Sui USDC**. Click the icon for the popup, or open the side panel. **Sign in** opens the onboarding tab for WaaP.

## Push to GitHub

This directory is a local git repo with an initial commit. It is not pushed until a repository URL exists.

```bash
cd /workspace/projects/brave-sui-usdc
git remote add origin git@github.com:<org>/<repo>.git   # or https://github.com/<org>/<repo>.git
git push -u origin main
```

## Security notes

- Keys never leave WaaP. This extension does not generate, import, or persist seed phrases or Ika user shares (the share seed is memory-only for DKG).
- The Wallet Standard inpage script cannot see keys; it only forwards sign requests.
- Extension CSP allows `wasm-unsafe-eval` (Ika WASM), WaaP frames at `https://waap.xyz` (and Silk aliases), and Sui / Ika HTTPS / WSS endpoints.
- DKG is not a gasless USDC transfer and may need a little SUI or the optional sponsor hook. USDC sends on mainnet do not.
