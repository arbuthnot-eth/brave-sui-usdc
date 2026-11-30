# personal_vault

Move package for the Brave Sui USDC personal private backend.

Defines `PersonalVault`, `VaultOwnerCap`, `BlobRecord`, `MemoryHead`, `AgentCap`, and `SpendPermit`, plus side-effect-free Seal hooks `seal_approve_owner` and `seal_approve_agent` (`id: vector<u8>` first). USDC limits are issued with official `sui::allowance` from TypeScript; this package stores the allowance object ID on the cap.

```bash
# Requires Sui CLI >= 1.80 (allowances). The official linux-x86_64 release tarball is ~1.1GB.
sui move test
sui client publish --dev
```

Then set `VITE_VAULT_PACKAGE_ID` (original-id, for Seal `SessionKey`) and `VITE_VAULT_PACKAGE_LATEST` (published-at, for PTB targets).


## Testnet publication

Published on Sui Testnet. IDs are also recorded in `Published.toml` and `src/shared/config.ts`.

- Package ID (original-id / published-at): `0xd101170585c7b0499365b55fbcad806365b86dcaee14692a9d704abd12bb454f`
- UpgradeCap: `0x64e8d1f5e9959329e6fffc71b477ad45b1e10c862d869eef3cbf56b576a89a79`
- Transaction: `3AWjuZHS2n8wydpzQmixD4eMrXF6SbiqPJTndFwdtAzS`
- Explorer: https://suiscan.xyz/testnet/object/0xd101170585c7b0499365b55fbcad806365b86dcaee14692a9d704abd12bb454f

Env overrides `VITE_VAULT_PACKAGE_ID` and `VITE_VAULT_PACKAGE_LATEST` still win when set.
