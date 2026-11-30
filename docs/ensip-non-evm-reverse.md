# ENSIP-XXXX: Non-EVM Reverse and Primary Name Resolution (Sui & Solana)

- **Status:** Draft
- **Type:** Standards Track
- **Created:** 2026-11-29
- **Requires:** [ENSIP-9](https://docs.ens.domains/ensip/9), [ENSIP-19](https://docs.ens.domains/ensip/19)
- **Authors:** Brandon Scott Arbuthnot ([@arbuthnot-eth](https://github.com/arbuthnot-eth))
- **Discussions-To:** To be opened against [ensdomains/ensips](https://github.com/ensdomains/ensips) / [ensdomains/ens-contracts](https://github.com/ensdomains/ens-contracts)
- **Reference implementation:** [`contracts/NonEvmReverseRegistrar.sol`](../contracts/NonEvmReverseRegistrar.sol)

## Abstract

ENSIP-19 defines primary-name resolution as a two-step process — a reverse record followed by **mandatory forward verification** — and introduces the reverse namespace `<addressAsHex>.<coinTypeAsHex>.reverse` for every coin type other than ETH (`addr.reverse`) and the default namespace (`default.reverse`).

That naming already covers non-EVM SLIP-44 coin types such as Sui (`784` = `0x310` → `310.reverse`) and Solana (`501` = `0x1f5` → `1f5.reverse`). What ENS today does **not** ship is a registrar that lets a Sui or Solana address *set* that reverse record, or prove it controls the name, because `chainFromCoinType(784|501) = 0` and the current default / L2 reverse registrars only intercept EVM coin types.

This ENSIP specifies:

1. Canonical address normalization for Sui and Solana when forming ENSIP-19 reverse names and `addr(node, coinType)` records.
2. Forward-verification rules identical in spirit to ENSIP-19, applied to coin types `784` and `501`.
3. A cryptographic ownership proof so a Sui or Solana address can trustlessly set its own ENS primary name — via an on-chain verifier, a CCIP-Read offchain verifier, or an Ika dWallet / L1 registrar flow — without wrapping the address as an ERC-721 or inventing an EVM key for it.

A Solidity reference registrar, `NonEvmReverseRegistrar`, accompanies this draft so it can be opened as a PR against `ensdomains/ens-contracts`.

## Motivation

Users already publish ENSIP-9 `addr` records for Sui and Solana under names they own. They cannot, today, point those addresses *back* at a primary name in a way wallets will honour, because:

- The ENSIP-19 reverse node for a Sui address is `<64-hex>.310.reverse`, not `<address>.784.reverse` and not `addr.reverse`.
- There is no deployed registrar that accepts an Ed25519 or Sui `PersonalMessage` signature as authorization to write that node.
- Without mandatory forward verification, a malicious name could spoof a reverse record for a well-known Sui or Solana address.

Brave, Ika dWallets, SuiNS, and other non-EVM wallets need the same “primary name” UX that Ethereum users have had since ENSIP-19.

## Specification

### Reverse namespace (normative, already implied by ENSIP-19)

Let `addressAsHex` be the prefix-free lowercase hex encoding of the ENSIP-9 `addressBytes` for the coin type. Let `coinTypeAsHex` be `BigInt(coinType).toString(16)` with no `0x` and no leading zeros.

| Coin type | SLIP-44 | Reverse name |
| --- | --- | --- |
| ETH | 60 | `<addressAsHex>.addr.reverse` |
| default | `0x80000000` | `<addressAsHex>.default.reverse` |
| Sui | 784 (`0x310`) | `<addressAsHex>.310.reverse` |
| Solana | 501 (`0x1f5`) | `<addressAsHex>.1f5.reverse` |
| any other | *n* | `<addressAsHex>.<coinTypeAsHex>.reverse` |

Clients MUST NOT use `<address>.784.reverse` or `<address>.501.reverse`. The coin-type label is the ENSIP-19 hex form.

### Address normalization

- **Sui (784):** `addressBytes` is the 32-byte Sui address. Input MAY be `0x`-prefixed or prefix-free hex, any capitalization, and MAY omit leading zeros; the canonical form is 64 lowercase hex characters (padded). Reverse name: `<64-hex>.310.reverse`.
- **Solana (501):** `addressBytes` is the 32-byte Ed25519 public key. Input MAY be canonical Base58 (Bitcoin alphabet, no check bytes) or 32-byte lowercase / `0x` hex. Clients MUST treat two encodings of the same 32 bytes as the same address. The reverse *name* always uses `addressAsHex` (64 lowercase hex chars): `<64-hex>.1f5.reverse`. Display MAY use Base58.
- **EVM (60):** unchanged from ENSIP-19 (`addressAsHex` of the 20-byte account, `.addr.reverse`).

### Primary name resolution

To resolve the primary name of an address for `coinType` ∈ {60, 784, 501}:

1. Compute the ENSIP-19 reverse name and its namehash `node`.
2. Resolve `name(node)` (via the Universal Resolver `reverse(bytes, uint256)` or an equivalent `name(bytes32)` lookup).
3. If no name is returned, the address has no primary ENS name. For Sui only, clients MAY fall back to a SuiNS reverse lookup; that fallback is not an ENS primary name.
4. If a name is returned, **mandatory forward verification:** resolve `addr(namehash(name), coinType)` (or `addr(namehash(name))` for coin 60) and require that the result equals the original `addressBytes`. If they differ, or the forward call fails, the client MUST ignore the reverse record (treat as unset). Spoofed reverse records MUST be rejected.

### Setting a reverse / primary name

An address *A* of coin type *C* may set its primary name to *N* if and only if:

1. The caller presents a valid **ownership proof** for *A* (see below).
2. *N* already forward-resolves to *A* for coin type *C* (`addr(namehash(N), C) == A`). The registrar MUST check this (or require a resolver that the registrar itself sets in the same transaction) so a name cannot be claimed as primary for an address it does not point at.
3. The registrar writes `name(<addressAsHex>.<coinTypeAsHex>.reverse) = N`.

The same proof is required to clear the name (`N = ""`).

### Cryptographic ownership proof

The signed message is domain-separated:

```
ens-non-evm-reverse:v1:\n
coinType: <decimal coin type>\n
address: <addressAsHex>\n
name: <normalized ENS name or empty>\n
registry: <ENS registry address as EIP-55 / lowercase hex>\n
chainId: <EIP-155 chain id of the registrar deployment>\n
nonce: <uint256, registrar-tracked per addressBytes+coinType>
```

Signature schemes:

- **Solana (501):** Ed25519 signature over the UTF-8 message bytes, produced by the public key `addressBytes`. Verification MAY be implemented on-chain with a dedicated verifier contract, or off-chain via CCIP-Read (`OffchainLookup`) whose gateway returns an attestation the registrar checks against a trusted verifier set.
- **Sui (784):** a Sui `PersonalMessage` intent signature over the same UTF-8 bytes, valid for the Sui address `addressBytes`. Because Ethereum L1 has no Sui intent precompile, the recommended path is CCIP-Read to an offchain verifier, *or* an L1 / Ika dWallet attestation: if an Ika dWallet whose on-chain `DWalletCap` is owned by `addressBytes` signs the message (or a keccak256 preimage of it) under a published verification key, the registrar MAY accept that signature through `INonEvmSignatureVerifier`.

The reference contract exposes:

```solidity
function setNameForNonEvmAddr(
    bytes calldata addressBytes,
    uint256 coinType,
    string calldata name,
    bytes calldata signature,
    bytes calldata extraData
) external;
```

`extraData` is either empty (on-chain verifier) or the CCIP-Read / Ika attestation payload defined by the verifier.

### Ika dWallet / L1 registrar flow (informative)

A Sui alias that already controls Ika dWallets can:

1. Publish ENSIP-9 `addr` records for coins 784 / 60 / 501 from the addresses controlled by that alias.
2. Sign the ownership message above with the Sui alias (`PersonalMessage`) or with the Ika Solana dWallet (Ed25519).
3. Submit `setNameForNonEvmAddr` on L1 (directly or through a CCIP-Read gateway). The registrar sets `.310.reverse` and/or `.1f5.reverse` for those addresses, so the same human-readable name becomes the primary name on Sui, Solana, and Ethereum once each forward record matches.

### Registrar interface

See `contracts/NonEvmReverseRegistrar.sol`. The contract:

- Restricts `coinType` to the allow-list `784` and `501` (ETH continues to use the existing reverse registrar).
- Namespaces storage by `keccak256(abi.encodePacked(addressBytes, coinType))`.
- Implements `INameResolver.name(bytes32)` for nodes under `310.reverse` and `1f5.reverse` when this registrar is the resolver, *or* calls `ENS.setSubnodeRecord` / a dedicated resolver so Universal Resolver `reverse(bytes, uint256)` keeps working.
- Reverts if forward verification fails (`ForwardMismatch()`).
- Exposes `nonce(addressBytes, coinType)` for replay protection.

## Rationale

Reusing ENSIP-19’s `<coinTypeAsHex>.reverse` avoids a competing namespace and stays compatible with Universal Resolver deployments that already hash those names. The gap is authorization, not naming. Ed25519 and Sui PersonalMessage cannot be verified cheaply on today’s Ethereum L1, so this draft makes a pluggable verifier + CCIP-Read path first-class rather than pretending a precompile exists. Mandatory forward verification is copied from ENSIP-19 because it is what makes primary names safe.

## Backwards Compatibility

No change to coin 60, `addr.reverse`, or `default.reverse`. Existing ENSIP-9 `addr` records for coins 784 and 501 are unchanged. Clients that already implemented ENSIP-19 reverse *lookups* for arbitrary coin types will resolve the names this registrar writes without further changes; they MUST already perform forward verification. Clients that only queried `addr.reverse` for Sui or Solana hex strings were incorrect under ENSIP-19 and SHOULD switch to `.310.reverse` / `.1f5.reverse`.

## Security Considerations

- Spoofed reverse records are rejected by mandatory forward verification. Registrars MUST also refuse to write a name that does not already (or atomically) point at the address.
- Signature messages are domain-separated by registry address, chain id, and nonce so a proof cannot be replayed across deployments.
- Offchain / CCIP-Read verifiers are trusted for signature validity. Deployments SHOULD use a narrow, auditable verifier set and allow the name owner to rotate it through ENS DAO governance.
- The registrar never takes custody of Sui or Solana keys. Ika dWallet signatures inherit the security of the user’s Sui-owned `DWalletCap`.

## Test vectors

- Sui coin type `784` → `coinTypeAsHex = "310"`. Address `0x` + 32×`ab` → reverse name `abab…ab.310.reverse` (64 hex chars).
- Solana coin type `501` → `coinTypeAsHex = "1f5"`. A 32-byte pubkey’s Base58 and `0x`+64-hex forms produce the same `addressBytes` and the same `<64-hex>.1f5.reverse` name.
- Forward mismatch: a reverse record of `alice.eth` whose `addr(node, 784)` is not the queried Sui address MUST be ignored.

## Copyright

Copyright and related rights waived via [CC0](https://creativecommons.org/publicdomain/zero/1.0/).
