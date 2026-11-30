/**
 * Strongly-consistent edge state for StrawmanAgentDO.
 *
 * Tables live in Durable Object SQLite (`ctx.storage.sql.exec`) when the
 * binding is present. Unit tests use `MemoryEdgeStore`, which implements the
 * same contract without a Workers runtime.
 */
export const EDGE_SQLITE_TABLES = ['leases', 'x402_receipts', 'tank_ledger', 'firewall_audit', 'feature_flags'] as const;
export type EdgeSqliteTable = (typeof EDGE_SQLITE_TABLES)[number];

export type LeaseStatus = 'active' | 'expired';
export type FirewallDecision = 'ALLOW' | 'REQUIRE_STEP_UP' | 'BLOCK';

export interface EdgeLeaseRecord {
  lease_id: string;
  payer: string;
  model: string;
  tier: string;
  amount_usdc: string;
  digest: string;
  status: LeaseStatus;
  created_at: number;
  expires_at: number;
  payload?: string;
}

export interface X402ReceiptRecord {
  digest: string;
  payer: string;
  pay_to: string;
  amount_usdc: string;
  resource: string;
  created_at: number;
}

export interface TankLedgerRecord {
  wallet: string;
  balance_usdc: string;
  threshold_usdc: string;
  updated_at: number;
}

export interface FirewallAuditRecord {
  id: string;
  wallet: string;
  decision: FirewallDecision;
  reason: string;
  recipient: string;
  amount_usdc: string;
  created_at: number;
}

export interface FeatureFlagRecord {
  key: string;
  enabled: boolean;
  updated_at: number;
  updated_by: string;
  note: string;
}

export interface EdgeStoreHealth {
  tables: readonly string[];
  leaseCount: number;
  activeLeases: number;
  receiptCount: number;
  nextAlarm: number | null;
}

export interface EdgeStore {
  insertLease(row: EdgeLeaseRecord): void;
  getLease(id: string): EdgeLeaseRecord | null;
  listLeases(payer?: string): EdgeLeaseRecord[];
  expireDueLeases(now: number): { expired: number; expiredIds: string[] };
  nextLeaseExpiryMs(now: number): number | null;
  putReceipt(row: X402ReceiptRecord): { inserted: boolean };
  getReceipt(digest: string): X402ReceiptRecord | null;
  upsertTank(row: TankLedgerRecord): void;
  getTank(wallet: string): TankLedgerRecord | null;
  appendFirewallAudit(row: FirewallAuditRecord): void;
  listFirewallAudit(wallet?: string): FirewallAuditRecord[];
  upsertFlag(row: FeatureFlagRecord): void;
  listFlags(): FeatureFlagRecord[];
  health(now?: number): EdgeStoreHealth;
}

export interface SqlCursor {
  toArray(): Array<Record<string, unknown>>;
}

export interface SqlExec {
  exec(query: string, ...bindings: unknown[]): SqlCursor;
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS leases (
    lease_id TEXT PRIMARY KEY,
    payer TEXT NOT NULL,
    model TEXT NOT NULL,
    tier TEXT NOT NULL,
    amount_usdc TEXT NOT NULL,
    digest TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    payload TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS leases_payer_idx ON leases(payer)`,
  `CREATE INDEX IF NOT EXISTS leases_expiry_idx ON leases(status, expires_at)`,
  `CREATE TABLE IF NOT EXISTS x402_receipts (
    digest TEXT PRIMARY KEY,
    payer TEXT NOT NULL DEFAULT '',
    pay_to TEXT NOT NULL DEFAULT '',
    amount_usdc TEXT NOT NULL DEFAULT '',
    resource TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS tank_ledger (
    wallet TEXT PRIMARY KEY,
    balance_usdc TEXT NOT NULL,
    threshold_usdc TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS firewall_audit (
    id TEXT PRIMARY KEY,
    wallet TEXT NOT NULL,
    decision TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    recipient TEXT NOT NULL DEFAULT '',
    amount_usdc TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS firewall_wallet_idx ON firewall_audit(wallet, created_at)`,
  `CREATE TABLE IF NOT EXISTS feature_flags (
    key TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    updated_by TEXT NOT NULL DEFAULT '',
    note TEXT NOT NULL DEFAULT ''
  )`,
];

export function ensureEdgeSchema(sql: SqlExec): void {
  for (const statement of SCHEMA) sql.exec(statement);
}

function asLease(row: Record<string, unknown>): EdgeLeaseRecord {
  return {
    lease_id: String(row.lease_id ?? ''),
    payer: String(row.payer ?? ''),
    model: String(row.model ?? ''),
    tier: String(row.tier ?? ''),
    amount_usdc: String(row.amount_usdc ?? ''),
    digest: String(row.digest ?? ''),
    status: row.status === 'expired' ? 'expired' : 'active',
    created_at: Number(row.created_at ?? 0),
    expires_at: Number(row.expires_at ?? 0),
    payload: row.payload != null ? String(row.payload) : undefined,
  };
}

function asReceipt(row: Record<string, unknown>): X402ReceiptRecord {
  return {
    digest: String(row.digest ?? ''),
    payer: String(row.payer ?? ''),
    pay_to: String(row.pay_to ?? ''),
    amount_usdc: String(row.amount_usdc ?? ''),
    resource: String(row.resource ?? ''),
    created_at: Number(row.created_at ?? 0),
  };
}

function asTank(row: Record<string, unknown>): TankLedgerRecord {
  return {
    wallet: String(row.wallet ?? ''),
    balance_usdc: String(row.balance_usdc ?? '0'),
    threshold_usdc: String(row.threshold_usdc ?? '0'),
    updated_at: Number(row.updated_at ?? 0),
  };
}

function asAudit(row: Record<string, unknown>): FirewallAuditRecord {
  const decision = String(row.decision ?? 'ALLOW');
  return {
    id: String(row.id ?? ''),
    wallet: String(row.wallet ?? ''),
    decision: decision === 'BLOCK' || decision === 'REQUIRE_STEP_UP' ? decision : 'ALLOW',
    reason: String(row.reason ?? ''),
    recipient: String(row.recipient ?? ''),
    amount_usdc: String(row.amount_usdc ?? ''),
    created_at: Number(row.created_at ?? 0),
  };
}

export class SqlEdgeStore implements EdgeStore {
  constructor(private readonly sql: SqlExec) {
    ensureEdgeSchema(sql);
  }

  insertLease(row: EdgeLeaseRecord): void {
    this.sql.exec(
      `INSERT OR REPLACE INTO leases (lease_id, payer, model, tier, amount_usdc, digest, status, created_at, expires_at, payload)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      row.lease_id,
      row.payer,
      row.model,
      row.tier,
      row.amount_usdc,
      row.digest,
      row.status,
      row.created_at,
      row.expires_at,
      row.payload ?? null,
    );
  }

  getLease(id: string): EdgeLeaseRecord | null {
    const rows = this.sql.exec('SELECT * FROM leases WHERE lease_id = ?', id).toArray();
    return rows[0] ? asLease(rows[0]) : null;
  }

  listLeases(payer?: string): EdgeLeaseRecord[] {
    const rows = payer
      ? this.sql.exec('SELECT * FROM leases WHERE payer = ? ORDER BY created_at DESC', payer).toArray()
      : this.sql.exec('SELECT * FROM leases ORDER BY created_at DESC').toArray();
    return rows.map(asLease);
  }

  expireDueLeases(now: number): { expired: number; expiredIds: string[] } {
    const due = this.sql.exec(
      `SELECT lease_id FROM leases WHERE status = 'active' AND expires_at <= ?`,
      now,
    ).toArray();
    const expiredIds = due.map((row) => String(row.lease_id));
    if (expiredIds.length > 0) {
      this.sql.exec(`UPDATE leases SET status = 'expired' WHERE status = 'active' AND expires_at <= ?`, now);
    }
    return { expired: expiredIds.length, expiredIds };
  }

  nextLeaseExpiryMs(now: number): number | null {
    const rows = this.sql.exec(
      `SELECT MIN(expires_at) AS next_at FROM leases WHERE status = 'active' AND expires_at > ?`,
      now,
    ).toArray();
    const next = Number(rows[0]?.next_at ?? 0);
    return Number.isFinite(next) && next > 0 ? next : null;
  }

  putReceipt(row: X402ReceiptRecord): { inserted: boolean } {
    const existing = this.getReceipt(row.digest);
    if (existing) return { inserted: false };
    this.sql.exec(
      `INSERT INTO x402_receipts (digest, payer, pay_to, amount_usdc, resource, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      row.digest,
      row.payer,
      row.pay_to,
      row.amount_usdc,
      row.resource,
      row.created_at,
    );
    return { inserted: true };
  }

  getReceipt(digest: string): X402ReceiptRecord | null {
    const rows = this.sql.exec('SELECT * FROM x402_receipts WHERE digest = ?', digest).toArray();
    return rows[0] ? asReceipt(rows[0]) : null;
  }

  upsertTank(row: TankLedgerRecord): void {
    this.sql.exec(
      `INSERT OR REPLACE INTO tank_ledger (wallet, balance_usdc, threshold_usdc, updated_at)
       VALUES (?, ?, ?, ?)`,
      row.wallet,
      row.balance_usdc,
      row.threshold_usdc,
      row.updated_at,
    );
  }

  getTank(wallet: string): TankLedgerRecord | null {
    const rows = this.sql.exec('SELECT * FROM tank_ledger WHERE wallet = ?', wallet).toArray();
    return rows[0] ? asTank(rows[0]) : null;
  }

  appendFirewallAudit(row: FirewallAuditRecord): void {
    this.sql.exec(
      `INSERT OR REPLACE INTO firewall_audit (id, wallet, decision, reason, recipient, amount_usdc, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      row.id,
      row.wallet,
      row.decision,
      row.reason,
      row.recipient,
      row.amount_usdc,
      row.created_at,
    );
  }

  listFirewallAudit(wallet?: string): FirewallAuditRecord[] {
    const rows = wallet
      ? this.sql.exec('SELECT * FROM firewall_audit WHERE wallet = ? ORDER BY created_at DESC', wallet).toArray()
      : this.sql.exec('SELECT * FROM firewall_audit ORDER BY created_at DESC').toArray();
    return rows.map(asAudit);
  }

  upsertFlag(row: FeatureFlagRecord): void {
    this.sql.exec(
      `INSERT OR REPLACE INTO feature_flags (key, enabled, updated_at, updated_by, note)
       VALUES (?, ?, ?, ?, ?)`,
      row.key,
      row.enabled ? 1 : 0,
      row.updated_at,
      row.updated_by,
      row.note,
    );
  }

  listFlags(): FeatureFlagRecord[] {
    return this.sql.exec('SELECT * FROM feature_flags ORDER BY key').toArray().map((row) => ({
      key: String(row.key ?? ''),
      enabled: Number(row.enabled) !== 0,
      updated_at: Number(row.updated_at ?? 0),
      updated_by: String(row.updated_by ?? ''),
      note: String(row.note ?? ''),
    }));
  }

  health(now = Date.now()): EdgeStoreHealth {
    const leaseCount = Number(this.sql.exec('SELECT COUNT(*) AS n FROM leases').toArray()[0]?.n ?? 0);
    const activeLeases = Number(this.sql.exec(`SELECT COUNT(*) AS n FROM leases WHERE status = 'active'`).toArray()[0]?.n ?? 0);
    const receiptCount = Number(this.sql.exec('SELECT COUNT(*) AS n FROM x402_receipts').toArray()[0]?.n ?? 0);
    return {
      tables: EDGE_SQLITE_TABLES,
      leaseCount,
      activeLeases,
      receiptCount,
      nextAlarm: this.nextLeaseExpiryMs(now),
    };
  }
}

export class MemoryEdgeStore implements EdgeStore {
  readonly leases = new Map<string, EdgeLeaseRecord>();
  readonly receipts = new Map<string, X402ReceiptRecord>();
  readonly tanks = new Map<string, TankLedgerRecord>();
  readonly audits: FirewallAuditRecord[] = [];
  readonly flags = new Map<string, FeatureFlagRecord>();

  insertLease(row: EdgeLeaseRecord): void {
    this.leases.set(row.lease_id, { ...row });
  }

  getLease(id: string): EdgeLeaseRecord | null {
    return this.leases.get(id) ?? null;
  }

  listLeases(payer?: string): EdgeLeaseRecord[] {
    const rows = [...this.leases.values()];
    return (payer ? rows.filter((row) => row.payer === payer) : rows)
      .sort((a, b) => b.created_at - a.created_at);
  }

  expireDueLeases(now: number): { expired: number; expiredIds: string[] } {
    const expiredIds: string[] = [];
    for (const row of this.leases.values()) {
      if (row.status === 'active' && row.expires_at <= now) {
        row.status = 'expired';
        expiredIds.push(row.lease_id);
      }
    }
    return { expired: expiredIds.length, expiredIds };
  }

  nextLeaseExpiryMs(now: number): number | null {
    let next: number | null = null;
    for (const row of this.leases.values()) {
      if (row.status === 'active' && row.expires_at > now) {
        next = next == null ? row.expires_at : Math.min(next, row.expires_at);
      }
    }
    return next;
  }

  putReceipt(row: X402ReceiptRecord): { inserted: boolean } {
    if (this.receipts.has(row.digest)) return { inserted: false };
    this.receipts.set(row.digest, { ...row });
    return { inserted: true };
  }

  getReceipt(digest: string): X402ReceiptRecord | null {
    return this.receipts.get(digest) ?? null;
  }

  upsertTank(row: TankLedgerRecord): void {
    this.tanks.set(row.wallet, { ...row });
  }

  getTank(wallet: string): TankLedgerRecord | null {
    return this.tanks.get(wallet) ?? null;
  }

  appendFirewallAudit(row: FirewallAuditRecord): void {
    this.audits.unshift({ ...row });
  }

  listFirewallAudit(wallet?: string): FirewallAuditRecord[] {
    return wallet ? this.audits.filter((row) => row.wallet === wallet) : [...this.audits];
  }

  upsertFlag(row: FeatureFlagRecord): void {
    this.flags.set(row.key, { ...row });
  }

  listFlags(): FeatureFlagRecord[] {
    return [...this.flags.values()].sort((a, b) => a.key.localeCompare(b.key));
  }

  health(now = Date.now()): EdgeStoreHealth {
    const rows = [...this.leases.values()];
    return {
      tables: EDGE_SQLITE_TABLES,
      leaseCount: rows.length,
      activeLeases: rows.filter((row) => row.status === 'active').length,
      receiptCount: this.receipts.size,
      nextAlarm: this.nextLeaseExpiryMs(now),
    };
  }
}

/** Next alarm timestamp: soonest lease expiry or tank schedule tick. */
export function nextEdgeAlarmMs(store: EdgeStore, now: number, tankScheduleAt?: number | null): number | null {
  const lease = store.nextLeaseExpiryMs(now);
  const candidates = [lease, tankScheduleAt ?? null].filter((value): value is number => typeof value === 'number' && value > now);
  return candidates.length ? Math.min(...candidates) : null;
}

export function edgeDoName(owner?: string | null): string {
  const payer = (owner ?? '').trim().toLowerCase();
  return payer ? `wallet:${payer}` : 'wallet:anonymous';
}
