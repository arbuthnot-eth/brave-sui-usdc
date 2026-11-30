import { describe, expect, it } from 'vitest';
import { EDGE_SQLITE_TABLES, MemoryEdgeStore, nextEdgeAlarmMs } from '../src/edge-store';
import { handleEdgeDoRequest } from '../src/edge-plane';
import { flagsFromEnv } from '../src/atlas-observability';

describe('Atlas SQLite edge store (memory twin of StrawmanAgentDO)', () => {
  it('creates the five SQLite tables including feature_flags', () => {
    expect(EDGE_SQLITE_TABLES).toEqual(['leases', 'x402_receipts', 'tank_ledger', 'firewall_audit', 'feature_flags']);
  });

  it('persists leases, expires them on alarm, and reschedules the next expiry', () => {
    const store = new MemoryEdgeStore();
    const now = 1_700_000_000_000;
    store.insertLease({
      lease_id: 'lease_a',
      payer: '0x1',
      model: '@cf/google/gemma-4-26b-a4b-it',
      tier: '1h',
      amount_usdc: '0.15',
      digest: '0xabc',
      status: 'active',
      created_at: now,
      expires_at: now + 1_000,
    });
    store.insertLease({
      lease_id: 'lease_b',
      payer: '0x1',
      model: 'gemma-3-4b-it',
      tier: '4h',
      amount_usdc: '0.50',
      digest: '0xdef',
      status: 'active',
      created_at: now,
      expires_at: now + 10_000,
    });
    expect(store.nextLeaseExpiryMs(now)).toBe(now + 1_000);
    const first = store.expireDueLeases(now + 1_000);
    expect(first.expiredIds).toEqual(['lease_a']);
    expect(store.getLease('lease_a')?.status).toBe('expired');
    expect(store.getLease('lease_b')?.status).toBe('active');
    expect(nextEdgeAlarmMs(store, now + 1_000)).toBe(now + 10_000);
  });

  it('deduplicates x402 receipts and records firewall + flag overrides', async () => {
    const store = new MemoryEdgeStore();
    const once = store.putReceipt({ digest: '0xpay', payer: '0x1', pay_to: '0x2', amount_usdc: '0.15', resource: '/api/rentals/lease', created_at: 1 });
    const twice = store.putReceipt({ digest: '0xpay', payer: '0x1', pay_to: '0x2', amount_usdc: '0.15', resource: '/api/rentals/lease', created_at: 2 });
    expect(once.inserted).toBe(true);
    expect(twice.inserted).toBe(false);
    store.appendFirewallAudit({ id: 'fw1', wallet: '0x1', decision: 'REQUIRE_STEP_UP', reason: 'first-time', recipient: '0x2', amount_usdc: '0.15', created_at: 1 });
    expect(store.listFirewallAudit('0x1')[0]?.decision).toBe('REQUIRE_STEP_UP');
    store.upsertFlag({ key: 'workers_ai_gemma', enabled: false, updated_at: 1, updated_by: 'kill-switch', note: 'rollback' });
    const flags = await handleEdgeDoRequest({
      request: new Request('https://edge.internal/internal/edge/flags'),
      store,
    });
    expect(flags?.status).toBe(200);
    const body = await flags!.json() as { flags: Array<{ key: string; enabled: boolean }> };
    expect(body.flags[0]).toMatchObject({ key: 'workers_ai_gemma', enabled: false });
    const merged = flagsFromEnv({ ATLAS_DISABLED_FLAGS: 'google_strawman_rentals' });
    expect(merged.find((flag) => flag.key === 'google_strawman_rentals')?.enabled).toBe(false);
  });
});
