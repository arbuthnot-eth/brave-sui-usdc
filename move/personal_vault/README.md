# personal_vault

Move package for the Brave Sui USDC personal private backend.

Defines `PersonalVault`, `VaultOwnerCap`, `BlobRecord`, `MemoryHead`, `AgentCap`, and `SpendPermit`, plus side-effect-free Seal hooks `seal_approve_owner` and `seal_approve_agent` (`id: vector<u8>` first). USDC limits are issued with official `sui::allowance` from TypeScript; this package stores the allowance object ID on the cap.

```bash
# Requires Sui CLI >= 1.80 (allowances). The official linux-x86_64 release tarball is ~1.1GB.
sui move test
sui client publish --dev
```

Then set `VITE_VAULT_PACKAGE_ID` (original-id, for Seal `SessionKey`) and `VITE_VAULT_PACKAGE_LATEST` (published-at, for PTB targets).
