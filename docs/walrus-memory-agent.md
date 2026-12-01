# Walrus memory agent

First slice of portable, Sui-native threat memory for Brave Shield Agents. Transfers and storage payments are never auto-signed. Mainnet writes stay off until they are explicitly approved.

## What Walrus Memory / MemWal is

[Walrus Memory](https://walrus.xyz/products/walrus-memory/) (announced as MemWal, now the product name) is Mysten / the Walrus Foundation’s portable memory layer for AI agents. Memories are Seal-encrypted, stored on Walrus, and indexed for semantic recall. Ownership and access live on Sui. Official overview: [What is Walrus Memory?](https://docs.wal.app/walrus-memory/getting-started/what-is-walrus-memory).

The TypeScript SDK is [`@mysten-incubation/memwal`](https://docs.wal.app/walrus-memory/sdk/quick-start). Recommended entry point:

```ts
import { MemWal } from "@mysten-incubation/memwal";
const memwal = MemWal.create({
  key: process.env.MEMWAL_PRIVATE_KEY,
  accountId: process.env.MEMWAL_ACCOUNT_ID,
  serverUrl: "https://relayer.dev.memwal.ai", // Testnet; mainnet default is https://relayer.memory.walrus.xyz
  namespace: "shield",
});
const job = await memwal.remember("…");
await memwal.waitForRememberJob(job.job_id);
const result = await memwal.recall({ query: "…" });
```

Known-good peer versions from the same docs: `@mysten/sui@^2.16.2`, `@mysten/seal@^1.1.3`, `@mysten/walrus@^1.1.7` when using `MemWalManual`. This repo already depends on newer `@mysten/sui` / `@mysten/seal` / `@mysten/walrus` for the vault path.

Hosted endpoints (Walrus Foundation):

| Network | Account signup | Relayer |
| --- | --- | --- |
| Testnet / staging | https://dev.memwal.ai | https://relayer.dev.memwal.ai |
| Mainnet | https://memory.walrus.xyz | https://relayer.memory.walrus.xyz |

The relayer handles embeddings, Seal, and Walrus upload. It needs a MemWal account ID plus a delegate Ed25519 key, and a wallet funded with WAL and SUI (the managed relayer holds that wallet). Official MCP tools are `memwal_remember`, `memwal_recall`, `memwal_analyze`, and related helpers — not a `forget` tool. The relayer exposes `POST /api/forget`, which drops vector-index rows; blobs remain and can be restored. API reference: [SDK](https://docs.wal.app/walrus-memory/sdk/api-reference), [MCP](https://docs.wal.app/walrus-memory/mcp/reference).

## Walrus HTTP APIs used in this slice

This slice talks to the public Testnet publisher and aggregator, not the MemWal relayer and not a Worker-held Sui wallet.

- Docs: [Storing blobs](https://docs.wal.app/docs/http-api/storing-blobs), [Network reference](https://docs.wal.app/docs/network-reference), [Testnet reference](https://docs.wal.app/docs/testnet-reference)
- Publisher: `PUT https://publisher.walrus-testnet.walrus.space/v1/blobs?epochs=5`
- Aggregator: `GET https://aggregator.walrus-testnet.walrus.space/v1/blobs/<BLOB_ID>`
- Upload relay (not used here): `https://upload-relay.testnet.walrus.space`
- Shared helpers already live in `src/shared/walrus.ts`. There is no public unauthenticated Mainnet publisher.

A first store returns `newlyCreated.blobObject.blobId`; a repeat store returns `alreadyCertified.blobId`. Walrus blobs are public, so this agent never writes plaintext memory.

Seal remains the intended owner-controlled encryption layer (`src/shared/seal.ts`, `DOMAIN_MEMORY`, PersonalVault `seal_approve_*`). Worker-side Seal decrypt needs a user-signed session key and the deployed vault package, so this slice uses AES-GCM envelopes (`SHM1`) with `MEMORY_ENCRYPTION_KEY` or `AGENT_STORE_KEY` until Seal/MemWal can be wired.

## Design

1. `worker/src/walrus-client.ts` — injectable Testnet HTTP client. Mainnet `putBlob` is refused unless `WALRUS_PUBLISHER_URL` and `WALRUS_ALLOW_MAINNET=true` are both set.
2. `worker/src/memory-store.ts` — `MemoryStore` with an in-memory fake for tests and a Walrus-backed implementation. Records are typed (`flagged_address`, `poisoning_attempt`, `homoglyph_ens`, `allowlist`, `note`). The private index is `AGENT_STORE` KV with an in-memory fallback (same shape as StrawmanAgentDO). `forget` drops index rows only; blobs stay, matching MemWal.
3. `worker/src/memory-agent.ts` — HTTP + MCP. `AgentCap` bearer token required. Scopes: `APPEND_MEMORY` to remember, `READ_MEMORY` to recall, `WRITE_STORAGE` to forget. Credentials in memory text are redacted. Auto-sign is always false.
4. MemWal is detected from env and reported on `GET /api/memory`, but the SDK is not instantiated. Creating an account or spending relayer WAL/SUI needs an explicit decision.

## Endpoints

- `GET /api/memory` and `GET /api/memory/status`
- `POST /api/memory/remember`
- `POST /api/memory/recall`
- `POST /api/memory/forget`
- MCP tools `memory_remember`, `memory_recall`, `memory_forget`

## Blocked on a decision

- A MemWal testnet account + delegate key from https://dev.memwal.ai, and approval to use `https://relayer.dev.memwal.ai` (the relayer spends testnet WAL/SUI).
- Seal-encrypted envelopes (owner-signed session keys) instead of Worker AES-GCM.
- A SQLite Durable Object table for the index (the store is already DO-shaped; this slice uses KV/memory so tests and undeployed migrations stay green).
- Mainnet publishers / MemWal mainnet.

## Live Testnet proof

A non-secret smoke blob (not a memory envelope) was stored on Walrus Testnet on 2026-12-01 to prove the HTTP path. The official Mysten publisher (`https://publisher.walrus-testnet.walrus.space`) returned HTTP 500 `could not find WAL coins with sufficient balance` at that moment, so the store used the Nodes.Guru publisher from the official operator list (`https://docs.wal.app/operators.json`). The blob is readable from the official Mysten aggregator.

- Blob ID: `RAR7he1dK58i1Jv6g6peBTCrQrXQZIF4ZCkAhclPdGI`
- Aggregator: https://aggregator.walrus-testnet.walrus.space/v1/blobs/RAR7he1dK58i1Jv6g6peBTCrQrXQZIF4ZCkAhclPdGI
- Sui blob object: `0xe42105ca91cc70c8a1ade53000eef6cee64711ac04cc66976edd0035785c0b31`
- Payload: `Brave Shield Agents walrus-memory-agent smoke 2026-12-01T01:13:00Z af0cf2d8efe007c3`
- Publisher used: `https://walrus-testnet-publisher.nodes.guru`
- Storage: 5 epochs ahead, deletable (Walrus default since v1.33)

The default client still targets the Mysten Testnet publisher. Override with `WALRUS_PUBLISHER_URL` when that publisher is unfunded; do not hardcode a single community endpoint in production.
