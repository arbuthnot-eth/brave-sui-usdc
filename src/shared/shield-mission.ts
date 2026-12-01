/**
 * Brave Shield Agents mission types: a Director fans out a brief to
 * specialists and merges a single allow / warn / block verdict.
 * Callsigns are original. The product brand is Brave Shield Agents.
 */
import { APPEND_MEMORY, READ_MEMORY } from './strawman';

export const SHIELD_MISSION_KIND = 'brave-shield-mission' as const;
export const SHIELD_MISSION_VERSION = 1;

export type ShieldVerdict = 'allow' | 'warn' | 'block';
export type ShieldAgentStatus = 'idle' | 'running' | 'ok' | 'warn' | 'block' | 'skipped' | 'error';
export type ShieldAgentId = 'vale' | 'wren' | 'ives' | 'mora' | 'pritchard' | 'quinn';

export interface ShieldAgentProfile {
  id: ShieldAgentId;
  callsign: string;
  role: string;
  specialty: string;
  scope: number;
  scopeName: 'READ_MEMORY' | 'APPEND_MEMORY';
}

export const SHIELD_ROSTER: readonly ShieldAgentProfile[] = [
  {
    id: 'vale',
    callsign: 'Vale',
    role: 'Director',
    specialty: 'Coordinates the mission, merges evidence, and never signs a transfer.',
    scope: READ_MEMORY,
    scopeName: 'READ_MEMORY',
  },
  {
    id: 'wren',
    callsign: 'Wren',
    role: 'Name and identity operative',
    specialty: 'ENS and SuiNS resolution, plus homoglyph and mixed-script name checks.',
    scope: READ_MEMORY,
    scopeName: 'READ_MEMORY',
  },
  {
    id: 'ives',
    callsign: 'Ives',
    role: 'Threat analyst',
    specialty: 'Address poisoning, known-bad lists, and Walrus memory recall.',
    scope: READ_MEMORY,
    scopeName: 'READ_MEMORY',
  },
  {
    id: 'mora',
    callsign: 'Mora',
    role: 'Tech specialist',
    specialty: 'Transaction decoding and a Sui dry-run when transaction bytes are available.',
    scope: READ_MEMORY,
    scopeName: 'READ_MEMORY',
  },
  {
    id: 'pritchard',
    callsign: 'Pritchard',
    role: 'Memory handler',
    specialty: 'Writes mission findings to Walrus-backed Shield memory.',
    scope: APPEND_MEMORY,
    scopeName: 'APPEND_MEMORY',
  },
  {
    id: 'quinn',
    callsign: 'Quinn',
    role: 'Communications',
    specialty: 'Optional Workers AI briefing. Advisory only; never overrides a deterministic verdict.',
    scope: READ_MEMORY,
    scopeName: 'READ_MEMORY',
  },
];

export function shieldRoster(): ShieldAgentProfile[] {
  return SHIELD_ROSTER.map((row) => ({ ...row }));
}

export function agentProfile(id: ShieldAgentId): ShieldAgentProfile {
  const row = SHIELD_ROSTER.find((agent) => agent.id === id);
  if (!row) throw new Error(`Unknown shield agent: ${id}`);
  return { ...row };
}

export interface ParsedMissionBrief {
  brief: string;
  recipient?: string;
  amount?: string;
  sender?: string;
  network: 'mainnet' | 'testnet';
  chain: 'sui';
}

export interface MissionBriefInput {
  brief?: string;
  recipient?: string;
  amount?: string;
  sender?: string;
  network?: 'mainnet' | 'testnet' | string;
}

export function parseMissionBrief(input: MissionBriefInput | string): ParsedMissionBrief {
  const raw = typeof input === 'string' ? { brief: input } : input;
  const text = (raw.brief ?? '').trim();
  const network: 'mainnet' | 'testnet' = raw.network === 'testnet' || /\btestnet\b/i.test(text)
    ? 'testnet'
    : 'mainnet';

  let recipient = trimPunct(raw.recipient ?? '');
  if (!recipient) {
    const to = text.match(/\bto\s+(\S+)/i);
    if (to) recipient = trimPunct(to[1] ?? '');
  }
  if (!recipient) {
    const named = text.match(/\b((?:xn--)?[\p{L}0-9-]+\.(?:eth|sui|brave))\b/iu);
    if (named) recipient = named[1] ?? '';
  }
  if (!recipient) {
    const addr = text.match(/\b(0x[0-9a-fA-F]{8,})\b/);
    if (addr) recipient = addr[1] ?? '';
  }

  let amount = (raw.amount ?? '').trim();
  if (!amount) {
    const match = text.match(/\b(?:for|of)\s+(\d+(?:\.\d+)?)\s*USDC\b/i)
      ?? text.match(/\b(\d+(?:\.\d+)?)\s*USDC\b/i);
    if (match) amount = match[1] ?? '';
  }

  let sender = trimPunct(raw.sender ?? '');
  if (!sender) {
    const from = text.match(/\bfrom\s+(0x[0-9a-fA-F]{8,}|\S+\.(?:eth|sui))\b/i);
    if (from) sender = trimPunct(from[1] ?? '');
  }

  const brief = text || [recipient, amount ? `${amount} USDC` : ''].filter(Boolean).join(' · ');
  return {
    brief,
    recipient: recipient || undefined,
    amount: amount || undefined,
    sender: sender || undefined,
    network,
    chain: 'sui',
  };
}

function trimPunct(value: string): string {
  return value.trim().replace(/[.,;:!?)]+$/g, '');
}

export interface ShieldFinding {
  code: string;
  severity: ShieldVerdict | 'info';
  message: string;
}

export interface ShieldAgentReport {
  id: ShieldAgentId;
  callsign: string;
  role: string;
  status: ShieldAgentStatus;
  summary: string;
  findings: ShieldFinding[];
  evidence?: Record<string, unknown>;
  startedAt: number;
  finishedAt: number;
}

export interface ShieldMissionReport {
  ok: true;
  kind: typeof SHIELD_MISSION_KIND;
  version: typeof SHIELD_MISSION_VERSION;
  missionId: string;
  brief: string;
  parsed: ParsedMissionBrief;
  verdict: ShieldVerdict;
  riskScore: number;
  summary: string;
  autoSign: false;
  humanApprovalRequired: true;
  humanApproval: { required: true; reason: string };
  agents: ShieldAgentReport[];
  remembered?: { id?: string; blobId?: string; skipped: boolean; reason?: string };
  startedAt: number;
  finishedAt: number;
  durable: boolean;
}

export const HUMAN_APPROVAL_REASON =
  'USDC transfers are never auto-signed. A human must approve the confirmation sheet.';

export function newMissionId(random: () => string = defaultId): string {
  return `msn_${random().replace(/-/g, '').slice(0, 16)}`;
}

function defaultId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`;
}

export function statusFromFindings(findings: ShieldFinding[], fallback: ShieldAgentStatus = 'ok'): ShieldAgentStatus {
  if (findings.some((row) => row.severity === 'block')) return 'block';
  if (findings.some((row) => row.severity === 'warn')) return 'warn';
  return fallback;
}

export function mergeShieldVerdict(agents: ShieldAgentReport[]): {
  verdict: ShieldVerdict;
  riskScore: number;
  summary: string;
} {
  const material = agents.filter((agent) => agent.id !== 'quinn' && agent.id !== 'vale' && agent.id !== 'pritchard');
  const findings = material.flatMap((agent) => agent.findings);
  const codes = new Set(findings.map((row) => row.code));
  const hasBlock = material.some((agent) => agent.status === 'block') || findings.some((row) => row.severity === 'block');
  const hasWarn = material.some((agent) => agent.status === 'warn' || agent.status === 'error')
    || findings.some((row) => row.severity === 'warn');
  const verdict: ShieldVerdict = hasBlock ? 'block' : hasWarn ? 'warn' : 'allow';

  let riskScore = verdict === 'block' ? 90 : verdict === 'warn' ? 36 : 8;
  if (codes.has('DENYLIST')) riskScore = Math.max(riskScore, 95);
  if (codes.has('ADDRESS_POISONING') || codes.has('HOMOGLYPH') || codes.has('NAME_REJECTED')) {
    riskScore = Math.max(riskScore, 92);
  }
  if (codes.has('INVALID_TARGET')) riskScore = Math.max(riskScore, 99);
  if (verdict === 'warn' && (codes.has('FIRST_TIME_RECIPIENT') || codes.has('OVER_PER_TX_CAP'))) {
    riskScore = Math.max(riskScore, codes.has('OVER_PER_TX_CAP') ? 58 : 36);
  }

  const headlines = material
    .filter((agent) => agent.status === 'block' || agent.status === 'warn' || agent.status === 'error')
    .map((agent) => agent.summary);
  const summary = verdict === 'allow'
    ? 'The specialist team found no blocking issues. A human must still approve any transfer.'
    : headlines[0] ?? (verdict === 'block'
      ? 'The specialist team recommends blocking this transfer.'
      : 'The specialist team recommends reviewing this transfer before anyone signs.');
  return { verdict, riskScore, summary };
}

export function startedReport(
  profile: ShieldAgentProfile,
  now: number,
  rest: Partial<ShieldAgentReport> & Pick<ShieldAgentReport, 'status' | 'summary'>,
): ShieldAgentReport {
  return {
    id: profile.id,
    callsign: profile.callsign,
    role: profile.role,
    findings: rest.findings ?? [],
    evidence: rest.evidence,
    startedAt: rest.startedAt ?? now,
    finishedAt: rest.finishedAt ?? now,
    status: rest.status,
    summary: rest.summary,
  };
}
