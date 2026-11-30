/**
 * Product name for the Cloudflare Edge Plane.
 *
 * The live Worker script and hostname stay `sui-usdc-worker` so existing
 * URLs, KV, Durable Object, and AI bindings are not disrupted.
 */
export const ATLAS_NAME = 'Atlas';
export const ATLAS_SERVICE = 'atlas';
export const ATLAS_LEGACY_SERVICE = 'sui-usdc-worker';
export const ATLAS_LIVE_URL = 'https://sui-usdc-worker.brandon-arbuthnot.workers.dev';
export const ATLAS_TAGLINE = 'Atlas — Cloudflare Edge Plane for zero-fee iUSD / Sui USDC';

/** Calendar-date version of the public Atlas JSON contract. */
export const ATLAS_API_VERSION = '2026-11-30';

export const ATLAS_FLAG_KEYS = [
  'creator_micro_tips',
  'brave_pay_links',
  'wallet_firewall',
  'workers_ai_gemma',
  'google_strawman_rentals',
  'founder_treasury_onboarding',
] as const;

export type AtlasFlagKey = (typeof ATLAS_FLAG_KEYS)[number];

export interface AtlasRollbackPolicy {
  criteria: string;
  action: string;
  availabilityFloor: number;
  p95LatencyMsCeiling: number;
}

export interface AtlasFeatureFlag {
  key: AtlasFlagKey;
  enabled: boolean;
  description: string;
  owner: string;
  killSwitch: true;
  rollback: AtlasRollbackPolicy;
}

const DEFAULT_ROLLBACK: Omit<AtlasRollbackPolicy, 'criteria' | 'action'> = {
  availabilityFloor: 0.999,
  p95LatencyMsCeiling: 250,
};

export const ATLAS_FEATURE_FLAG_DEFAULTS: readonly AtlasFeatureFlag[] = [
  {
    key: 'creator_micro_tips',
    enabled: true,
    description: 'Discover brave-usdc-recipient meta / x402 on pages and offer 1-tap zero-fee micro-tips.',
    owner: 'atlas-wallet',
    killSwitch: true,
    rollback: {
      ...DEFAULT_ROLLBACK,
      criteria: 'Disable if creator-discovery 5xx exceeds 1% over 15 minutes, or a spoofed ENS/SuiNS name bypasses ValidateNameForDisplay.',
      action: 'Set enabled=false. The tip bar hides immediately; /demo/creator stays a static article.',
    },
  },
  {
    key: 'brave_pay_links',
    enabled: true,
    description: 'Shareable /pay links and portable zero-fee USDC receipts.',
    owner: 'atlas-payments',
    killSwitch: true,
    rollback: {
      ...DEFAULT_ROLLBACK,
      criteria: 'Disable if pay-link verify error rate exceeds 1% or a digest mismatch is confirmed against sui_inspect_gasless_usdc_tx.',
      action: 'Set enabled=false. Existing links render a read-only error; no new links are minted.',
    },
  },
  {
    key: 'wallet_firewall',
    enabled: true,
    description: 'Local-first per-tx / daily cap, first-time recipient step-up, and lookalike blocking.',
    owner: 'atlas-security',
    killSwitch: true,
    rollback: {
      ...DEFAULT_ROLLBACK,
      criteria: 'Rollback only if the TypeScript twin diverges from sui_evaluate_wallet_firewall or a false-BLOCK rate is confirmed above 0.1%.',
      action: 'Set enabled=false to fail open for caps only after a signed incident review. Lookalike / zero-address blocks stay on.',
    },
  },
  {
    key: 'workers_ai_gemma',
    enabled: true,
    description: 'Cloudflare Workers AI Google Gemma inference on the Atlas edge plane.',
    owner: 'atlas-inference',
    killSwitch: true,
    rollback: {
      ...DEFAULT_ROLLBACK,
      criteria: 'Disable if Workers AI 5xx/410 exceed 2% over 15 minutes, a deprecated model is reached, or ToS-violating consumer Gemini proxying is attempted.',
      action: 'Set enabled=false. Quotes still describe the catalog; /api/v1/chat/completions returns 503 for engine=cloudflare-workers-ai.',
    },
  },
  {
    key: 'google_strawman_rentals',
    enabled: true,
    description: 'x402-settled Google Strawman local/edge compute leases with Durable Object alarms.',
    owner: 'atlas-rentals',
    killSwitch: true,
    rollback: {
      ...DEFAULT_ROLLBACK,
      criteria: 'Disable if lease persist or alarm scheduling fails, or x402 receipt dedup reports a double-spend.',
      action: 'Set enabled=false. Existing leases expire via alarm(); /api/rentals/lease returns 503.',
    },
  },
  {
    key: 'founder_treasury_onboarding',
    enabled: true,
    description: 'Zero-fee founder / ambassador USDC treasury onboarding (startup-founder flows).',
    owner: 'atlas-founders',
    killSwitch: true,
    rollback: {
      ...DEFAULT_ROLLBACK,
      criteria: 'Disable if ambassador or bounty payout verification fails or a treasury address is rejected by the name guard.',
      action: 'Set enabled=false. Registration forms hide; existing ambassadors remain readable.',
    },
  },
] as const;

export function isAtlasFlagKey(value: string): value is AtlasFlagKey {
  return (ATLAS_FLAG_KEYS as readonly string[]).includes(value);
}

export function mergeAtlasFlags(
  overrides: Partial<Record<AtlasFlagKey, boolean>> = {},
): AtlasFeatureFlag[] {
  return ATLAS_FEATURE_FLAG_DEFAULTS.map((flag) => ({
    ...flag,
    enabled: overrides[flag.key] ?? flag.enabled,
    rollback: { ...flag.rollback },
  }));
}

export const ATLAS_SLO = {
  availabilityTarget: 0.999,
  p95LatencyMsTarget: 250,
  window: 'rolling-isolate',
} as const;

export interface PrometheusSample {
  name: string;
  type: 'counter' | 'gauge';
  help: string;
  labels?: Record<string, string>;
  value: number;
}

/** Prometheus text exposition format (0.0.4). */
export function formatPrometheusText(samples: PrometheusSample[]): string {
  const groups = new Map<string, PrometheusSample[]>();
  for (const sample of samples) {
    const list = groups.get(sample.name) ?? [];
    list.push(sample);
    groups.set(sample.name, list);
  }
  const lines: string[] = [];
  for (const [name, group] of groups) {
    lines.push(`# HELP ${name} ${group[0].help}`);
    lines.push(`# TYPE ${name} ${group[0].type}`);
    for (const sample of group) {
      const keys = Object.keys(sample.labels ?? {});
      const labels = keys.length
        ? `{${keys.map((key) => `${key}="${escapePromLabel(sample.labels![key] ?? '')}"`).join(',')}}`
        : '';
      lines.push(`${name}${labels} ${formatPromValue(sample.value)}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

function escapePromLabel(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');
}

function formatPromValue(value: number): string {
  if (Number.isNaN(value)) return 'NaN';
  if (value === Infinity) return '+Inf';
  if (value === -Infinity) return '-Inf';
  return String(value);
}

export function newAtlasRequestId(): string {
  const cryptoObj = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (cryptoObj?.randomUUID) return cryptoObj.randomUUID();
  return `atlas-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}
