import { describe, expect, it } from 'vitest';
import { USDC_TYPES } from '../shared/config';
import { DOMAIN_VAULT, buildSealIdentity } from '../shared/seal';
import {
  KIND_FILE,
  buildCreateVault,
  buildIssueUsdcAllowance,
  buildMintAgent,
  buildRegisterBlob,
  buildRevokeAgentAndAllowance,
  buildSetMemoryHead,
  inspectMoveCalls,
  usdcBalanceType,
} from '../shared/vault';

const PKG = '0x' + 'aa'.repeat(32);
const VAULT = '0x' + 'bb'.repeat(32);
const OWNER_CAP = '0x' + 'cc'.repeat(32);
const AGENT_CAP = '0x' + 'dd'.repeat(32);
const AGENT = '0x' + '11'.repeat(32);

describe('PersonalVault PTB builders', () => {
  it('builds create_vault, register_blob, and set_memory_head against the package', () => {
    const created = inspectMoveCalls(buildCreateVault(PKG));
    expect(created[0]?.target).toBe(`${PKG}::vault::create_vault`);

    const identity = buildSealIdentity({ vaultId: VAULT, domain: DOMAIN_VAULT });
    const register = inspectMoveCalls(buildRegisterBlob({
      publishedAt: PKG,
      vaultId: VAULT,
      ownerCapId: OWNER_CAP,
      walrusBlobId: 'blob-1',
      sealId: identity,
      contentType: 'text/plain',
      sizeBytes: 12,
      kind: KIND_FILE,
    }));
    expect(register[0]?.target).toBe(`${PKG}::vault::register_blob`);

    const memory = inspectMoveCalls(buildSetMemoryHead({
      publishedAt: PKG,
      vaultId: VAULT,
      ownerCapId: OWNER_CAP,
      latestBlobId: 'mem-1',
      contentHash: new Uint8Array([1, 2, 3]),
    }));
    expect(memory[0]?.target).toBe(`${PKG}::vault::set_memory_head`);
  });

  it('pairs mint_agent with official sui::allowance for a USDC cap, and revokes both', () => {
    const allowance = inspectMoveCalls(buildIssueUsdcAllowance({
      network: 'mainnet',
      spender: AGENT,
      lifetimeCapUnits: 1_000_000n,
      expirationMs: Date.now() + 86_400_000,
    }));
    expect(allowance[0]?.target.endsWith('::allowance::new')).toBe(true);
    expect(allowance[0]?.typeArguments[0]?.replace(/^0x0+/, '0x')).toContain('::balance::Balance');
    expect(allowance[0]?.typeArguments[0]).toContain(USDC_TYPES.mainnet);
    expect(usdcBalanceType('mainnet')).toContain(USDC_TYPES.mainnet);

    const minted = inspectMoveCalls(buildMintAgent({
      publishedAt: PKG,
      vaultId: VAULT,
      ownerCapId: OWNER_CAP,
      agentAddress: AGENT,
      scopes: 8 | 4 | 16,
      expiresMs: Date.now() + 86_400_000,
      usdcAllowanceId: '0x' + 'ee'.repeat(32),
      label: 'runner',
    }));
    expect(minted[0]?.target).toBe(`${PKG}::vault::mint_agent`);

    const revoked = inspectMoveCalls(buildRevokeAgentAndAllowance({
      publishedAt: PKG,
      vaultId: VAULT,
      ownerCapId: OWNER_CAP,
      agentCapId: AGENT_CAP,
      network: 'mainnet',
      allowanceCapId: '0x' + '01'.repeat(32),
      allowanceId: '0x' + 'ee'.repeat(32),
    }));
    expect(revoked[0]?.target).toBe(`${PKG}::vault::revoke_agent`);
    expect(revoked[1]?.target.endsWith('::allowance::revoke')).toBe(true);
  });

  it('builds register_blob_as_agent when only an AgentCap is supplied', () => {
    const identity = buildSealIdentity({ vaultId: VAULT, domain: DOMAIN_VAULT });
    const calls = inspectMoveCalls(buildRegisterBlob({
      publishedAt: PKG,
      vaultId: VAULT,
      agentCapId: AGENT_CAP,
      walrusBlobId: 'blob-2',
      sealId: identity,
      contentType: 'application/octet-stream',
      sizeBytes: 4,
      kind: KIND_FILE,
    }));
    expect(calls[0]?.target).toBe(`${PKG}::vault::register_blob_as_agent`);
  });
});
