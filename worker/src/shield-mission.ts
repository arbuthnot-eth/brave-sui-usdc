/**
 * Director-led Shield mission: Vale fans a brief out to specialists,
 * merges a deterministic allow / warn / block verdict, and never signs.
 */
import { READ_MEMORY, AgentPolicyError } from '../../src/shared/strawman';
import {
  HUMAN_APPROVAL_REASON,
  SHIELD_MISSION_KIND,
  SHIELD_MISSION_VERSION,
  agentProfile,
  mergeShieldVerdict,
  newMissionId,
  parseMissionBrief,
  shieldRoster,
  startedReport,
  statusFromFindings,
  type ParsedMissionBrief,
  type ShieldAgentReport,
  type ShieldFinding,
  type ShieldMissionReport,
} from '../../src/shared/shield-mission';
import { detectAddressPoisoning, validateNameForDisplay } from '../../src/shared/name-guard';
import { JSON_RPC_URLS, type SuiNetwork } from '../../src/shared/config';
import { loadDenyList } from '../../src/shared/denylist';
import { handleEnsLookup } from './lookup';
import {
  authorizeMemory,
  callMemoryTool,
  parseMemoryAgentToken,
  MemoryAgentError,
  type MemoryAgentEnv,
} from './memory-agent';
import { handleTxInspect, TxInspectHttpError, type InspectResponse } from './tx-inspect';

export const DEMO_MISSION_SENDER =
  '0x8f3a1c2e9b74d056a0e18c4f27b9d3a1c6e5f8024b17d9c0a3e6f1b248c5d79e';

export class ShieldMissionError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = 'ShieldMissionError';
    this.status = status;
  }
}

export interface ShieldMissionRequest {
  brief?: string;
  recipient?: string;
  amount?: string;
  sender?: string;
  network?: string;
  knownAddresses?: string[];
  trustedRecipients?: string[];
  firstTimeRecipient?: boolean;
  txBytes?: string;
  useDemoSender?: boolean;
  remember?: boolean;
  reason?: boolean;
  agentCapId?: string;
  agentCaps?: Partial<Record<'vale' | 'wren' | 'ives' | 'mora' | 'pritchard' | 'quinn', string>>;
}

export interface ShieldMissionEnv extends MemoryAgentEnv {
  AI?: { run: (model: string, input: unknown) => Promise<unknown> };
  SHIELD_DIRECTOR?: DurableObjectNamespace;
  ETH_RPC_URL?: string;
  ENS_UNIVERSAL_RESOLVER?: string;
}

export interface NameResolution {
  input: string;
  kind: 'name' | 'address' | 'empty';
  address?: string;
  name?: string;
  source?: string;
  display?: ReturnType<typeof validateNameForDisplay>;
  error?: string;
}

export interface ShieldMissionDeps {
  resolveName?: (name: string, env: ShieldMissionEnv | undefined, fetchImpl: typeof fetch) => Promise<NameResolution>;
  loadDenyList?: typeof loadDenyList;
  dryRun?: (input: { txBytes: string; sender: string; network: SuiNetwork }, fetchImpl: typeof fetch) => Promise<DryRunResult>;
  reasonWithAi?: (report: ShieldMissionReport, env: ShieldMissionEnv | undefined) => Promise<string>;
}

export interface DryRunResult {
  ok: boolean;
  skipped?: boolean;
  reason?: string;
  error?: string;
  status?: string;
  effects?: unknown;
}

const missionStore = new Map<string, ShieldMissionReport>();
let injectedDeps: ShieldMissionDeps = {};

export function setShieldMissionDepsForTests(deps?: ShieldMissionDeps): void {
  injectedDeps = deps ?? {};
}

export function resetShieldMissions(): void {
  missionStore.clear();
  injectedDeps = {};
}

export function saveMission(report: ShieldMissionReport): void {
  missionStore.set(report.missionId, report);
  if (missionStore.size > 80) {
    const oldest = missionStore.keys().next().value;
    if (oldest) missionStore.delete(oldest);
  }
}

export function getMission(missionId: string): ShieldMissionReport | undefined {
  return missionStore.get(missionId);
}

export function listRecentMissions(limit = 10): ShieldMissionReport[] {
  return [...missionStore.values()].sort((a, b) => b.finishedAt - a.startedAt).slice(0, limit);
}

function looksLikeAddress(value: string): boolean {
  return /^0x[0-9a-fA-F]{8,}$/.test(value.trim());
}

export async function defaultResolveName(
  input: string,
  env: ShieldMissionEnv | undefined,
  fetchImpl: typeof fetch,
): Promise<NameResolution> {
  const trimmed = input.trim();
  if (!trimmed) return { input: trimmed, kind: 'empty', error: 'No recipient was provided.' };
  if (looksLikeAddress(trimmed)) {
    return { input: trimmed, kind: 'address', address: trimmed };
  }
  const display = validateNameForDisplay(trimmed);
  if (display.status === 'rejected') {
    return { input: trimmed, kind: 'name', name: trimmed, display };
  }
  try {
    const lookup = await handleEnsLookup(trimmed, env as Env, fetchImpl);
    const address = lookup.suiAddress || lookup.address;
    return {
      input: trimmed,
      kind: 'name',
      name: lookup.name || trimmed,
      address: address || undefined,
      source: lookup.source,
      display,
      error: address ? undefined : `No Sui address was returned for ${trimmed}.`,
    };
  } catch (error) {
    return {
      input: trimmed,
      kind: 'name',
      name: trimmed,
      display,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function defaultDryRun(
  input: { txBytes: string; sender: string; network: SuiNetwork },
  fetchImpl: typeof fetch,
): Promise<DryRunResult> {
  const url = JSON_RPC_URLS[input.network];
  try {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'sui_devInspectTransactionBlock',
        params: [input.sender, input.txBytes, null, null],
      }),
      signal: AbortSignal.timeout(8_000),
    });
    const body = (await response.json()) as {
      result?: { effects?: { status?: { status?: string; error?: string } } };
      error?: { message?: string };
    };
    if (!response.ok || body.error) {
      return { ok: false, error: body.error?.message ?? `Sui dry-run failed (${response.status}).` };
    }
    const status = body.result?.effects?.status?.status ?? 'unknown';
    const error = body.result?.effects?.status?.error;
    return {
      ok: status === 'success',
      status,
      error,
      effects: body.result?.effects,
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

async function defaultReasonWithAi(report: ShieldMissionReport, env: ShieldMissionEnv | undefined): Promise<string> {
  if (!env?.AI) throw new Error('Workers AI is not attached.');
  const evidence = report.agents
    .filter((agent) => agent.id !== 'quinn')
    .map((agent) => `${agent.callsign} (${agent.status}): ${agent.summary}`)
    .join('\n');
  const result = await env.AI.run('@cf/meta/llama-3.1-8b-instruct', {
    messages: [
      {
        role: 'system',
        content: 'You are Quinn, communications for Brave Shield Agents. In at most two short sentences, brief a human on the specialist evidence. Do not change the verdict, do not recommend signing, and do not ignore a block. Do not mention any film, television, or comic franchise.',
      },
      {
        role: 'user',
        content: `Verdict: ${report.verdict}. Risk ${report.riskScore}. Brief: ${report.brief}.\n${evidence}`,
      },
    ],
    max_tokens: 120,
  });
  const text = extractAiText(result);
  if (!text) throw new Error('Workers AI returned an empty briefing.');
  return text;
}

function extractAiText(result: unknown): string {
  if (typeof result === 'string') return result.trim();
  if (!result || typeof result !== 'object') return '';
  const row = result as { response?: unknown; result?: unknown; output?: unknown };
  if (typeof row.response === 'string') return row.response.trim();
  if (typeof row.result === 'string') return row.result.trim();
  if (typeof row.output === 'string') return row.output.trim();
  return '';
}

async function runWren(
  parsed: ParsedMissionBrief,
  env: ShieldMissionEnv | undefined,
  fetchImpl: typeof fetch,
  now: number,
): Promise<{ report: ShieldAgentReport; resolution: NameResolution }> {
  const profile = agentProfile('wren');
  const startedAt = now;
  const findings: ShieldFinding[] = [];
  const recipient = parsed.recipient ?? '';
  const resolve = injectedDeps.resolveName ?? defaultResolveName;
  const resolution = await resolve(recipient, env, fetchImpl);

  if (resolution.kind === 'empty') {
    findings.push({ code: 'MISSING_RECIPIENT', severity: 'block', message: 'The brief does not name a recipient.' });
  } else if (resolution.display?.status === 'rejected') {
    findings.push({
      code: resolution.display.reason === 'mixed-script' || resolution.display.reason === 'non-ascii'
        ? 'HOMOGLYPH'
        : 'NAME_REJECTED',
      severity: 'block',
      message: `Recipient name rejected: ${resolution.display.reason.replace(/-/g, ' ')}.`,
    });
  } else if (resolution.display?.status === 'punycode-warning') {
    findings.push({
      code: 'PUNYCODE_NAME',
      severity: 'warn',
      message: 'The recipient is a punycode name. Confirm the decoded Unicode before trusting it.',
    });
  }

  if (resolution.kind === 'name' && resolution.display?.status !== 'rejected') {
    if (resolution.address) {
      findings.push({
        code: 'NAME_RESOLVED',
        severity: 'info',
        message: `${resolution.name ?? recipient} resolved to ${resolution.address}.`,
      });
    } else {
      findings.push({
        code: 'NAME_UNRESOLVED',
        severity: 'warn',
        message: resolution.error ?? `Could not resolve ${recipient} to a Sui address.`,
      });
    }
  }

  if (resolution.kind === 'address') {
    findings.push({
      code: 'LITERAL_ADDRESS',
      severity: 'info',
      message: 'Recipient is a literal address, so no name resolution was required.',
    });
  }

  const status = statusFromFindings(findings, 'ok');
  const summary = findings.find((row) => row.severity === 'block' || row.severity === 'warn')?.message
    ?? (resolution.address
      ? `Identity check passed${resolution.name ? ` for ${resolution.name}` : ''}.`
      : 'Identity check completed.');
  return {
    resolution,
    report: startedReport(profile, startedAt, {
      status,
      summary,
      findings,
      evidence: {
        input: recipient,
        kind: resolution.kind,
        address: resolution.address,
        name: resolution.name,
        source: resolution.source,
        display: resolution.display,
      },
      finishedAt: Date.now(),
    }),
  };
}

async function runIves(
  parsed: ParsedMissionBrief,
  resolution: NameResolution,
  body: ShieldMissionRequest,
  request: Request | undefined,
  env: ShieldMissionEnv | undefined,
  fetchImpl: typeof fetch,
  now: number,
): Promise<ShieldAgentReport> {
  const profile = agentProfile('ives');
  const findings: ShieldFinding[] = [];
  const candidate = resolution.address ?? (looksLikeAddress(parsed.recipient ?? '') ? parsed.recipient : undefined);
  const known = [...(body.knownAddresses ?? []), ...(body.trustedRecipients ?? [])];

  if (candidate) {
    for (const other of known) {
      if (detectAddressPoisoning(candidate, other) === 'high') {
        findings.push({
          code: 'ADDRESS_POISONING',
          severity: 'block',
          message: 'The recipient looks like a known address — possible address poisoning.',
        });
        break;
      }
    }
    try {
      const load = injectedDeps.loadDenyList ?? loadDenyList;
      const list = await load(fetchImpl);
      const hit = [...list.addresses].some((entry) => entry.toLowerCase() === candidate.toLowerCase()
        || detectAddressPoisoning(candidate, entry) === 'high');
      if (hit) {
        findings.push({
          code: 'DENYLIST',
          severity: 'block',
          message: 'The recipient appears on the known-bad address list.',
        });
      } else {
        findings.push({
          code: 'DENYLIST_CLEAR',
          severity: 'info',
          message: list.source === 'remote'
            ? 'The recipient was not on the loaded known-bad list.'
            : 'No remote known-bad list is configured; skipped a live denylist check.',
        });
      }
    } catch (error) {
      findings.push({
        code: 'DENYLIST_UNAVAILABLE',
        severity: 'warn',
        message: error instanceof Error ? error.message : 'The known-bad list could not be loaded.',
      });
    }
  } else {
    findings.push({
      code: 'NO_ADDRESS_TO_SCORE',
      severity: 'info',
      message: 'No resolved address was available for poisoning or denylist checks.',
    });
  }

  let memories: unknown[] = [];
  const token = request ? parseMemoryAgentToken(request) : undefined;
  const recallCap = body.agentCaps?.ives ?? body.agentCapId ?? token;
  if (recallCap && request) {
    try {
      await authorizeMemory(request, env, READ_MEMORY);
      const recalled = await callMemoryTool('memory_recall', {
        query: [parsed.recipient, candidate, parsed.brief].filter(Boolean).join(' '),
        subject: candidate ?? parsed.recipient,
        limit: 5,
      }, request, env);
      memories = Array.isArray(recalled.results) ? recalled.results : [];
      if (memories.length > 0) {
        findings.push({
          code: 'MEMORY_HIT',
          severity: 'warn',
          message: `Walrus memory recalled ${memories.length} earlier finding${memories.length === 1 ? '' : 's'} about this recipient.`,
        });
      } else {
        findings.push({
          code: 'MEMORY_CLEAR',
          severity: 'info',
          message: 'No matching Shield memories were recalled for this recipient.',
        });
      }
    } catch (error) {
      if (error instanceof MemoryAgentError && (error.status === 401 || error.status === 403)) {
        findings.push({
          code: 'MEMORY_SCOPE',
          severity: 'info',
          message: 'Memory recall skipped: this agent is missing READ_MEMORY.',
        });
      } else {
        findings.push({
          code: 'MEMORY_RECALL_ERROR',
          severity: 'warn',
          message: error instanceof Error ? error.message : 'Memory recall failed.',
        });
      }
    }
  } else {
    findings.push({
      code: 'MEMORY_SKIPPED',
      severity: 'info',
      message: 'Memory recall skipped (no AgentCap with READ_MEMORY was presented).',
    });
  }

  const status = statusFromFindings(findings, 'ok');
  const summary = findings.find((row) => row.severity === 'block' || row.severity === 'warn')?.message
    ?? 'No poisoning, denylist, or memory hits on this recipient.';
  return startedReport(profile, now, {
    status,
    summary,
    findings,
    evidence: { candidate, knownCount: known.length, memories },
    finishedAt: Date.now(),
  });
}

async function runMora(
  parsed: ParsedMissionBrief,
  resolution: NameResolution,
  body: ShieldMissionRequest,
  fetchImpl: typeof fetch,
  now: number,
): Promise<ShieldAgentReport> {
  const profile = agentProfile('mora');
  const findings: ShieldFinding[] = [];
  const recipient = resolution.address ?? (looksLikeAddress(parsed.recipient ?? '') ? parsed.recipient : undefined);
  const sender = parsed.sender ?? (body.useDemoSender ? DEMO_MISSION_SENDER : undefined);
  let inspect: InspectResponse | undefined;
  let usedDemoSender = Boolean(!parsed.sender && body.useDemoSender && sender);

  if (!parsed.amount) {
    findings.push({
      code: 'NO_AMOUNT',
      severity: 'info',
      message: 'No USDC amount was provided, so the transfer could not be fully decoded.',
    });
  }

  if (recipient && sender && parsed.amount) {
    try {
      inspect = handleTxInspect({
        sender,
        recipient: parsed.recipient ?? recipient,
        recipientAddress: recipient,
        amount: parsed.amount,
        network: parsed.network,
        knownAddresses: body.knownAddresses,
        firewallPolicy: {
          firstTimeRecipient: body.firstTimeRecipient ?? true,
          trustedRecipients: body.trustedRecipients ?? [],
        },
      });
    } catch (error) {
      if (error instanceof TxInspectHttpError) {
        inspect = error.body as InspectResponse;
      } else {
        findings.push({
          code: 'INSPECT_ERROR',
          severity: 'warn',
          message: error instanceof Error ? error.message : 'Transaction inspection failed.',
        });
      }
    }
    if (inspect) {
      const code = inspect.ok ? undefined : inspect.code;
      if (!inspect.ok) {
        findings.push({
          code: code ?? 'INSPECT_BLOCK',
          severity: code === 'AMOUNT_TOO_SMALL' || code === 'INVALID_ARGUMENT' ? 'warn' : 'block',
          message: inspect.error,
        });
      } else {
        findings.push({
          code: 'TX_DECODED',
          severity: 'info',
          message: `Decoded a gasless ${inspect.preview.amount} USDC send to ${inspect.preview.recipient}.`,
        });
      }
      for (const label of inspect.firewall.labels) {
        if (label === 'Address-poisoning lookalike') {
          findings.push({
            code: 'ADDRESS_POISONING',
            severity: 'block',
            message: 'The recipient looks like a known address — possible address poisoning.',
          });
        } else if (label === 'Over per-transaction cap') {
          findings.push({ code: 'OVER_PER_TX_CAP', severity: 'warn', message: 'This amount is over the per-transaction cap.' });
        } else if (label === 'Daily cap exceeded') {
          findings.push({ code: 'DAILY_CAP', severity: 'block', message: 'This amount would exceed the daily spend cap.' });
        } else if (label === 'First-time recipient') {
          findings.push({ code: 'FIRST_TIME_RECIPIENT', severity: 'warn', message: 'This is a first-time recipient.' });
        } else if (label === 'Invalid Move target') {
          findings.push({ code: 'INVALID_TARGET', severity: 'block', message: 'Only a direct USDC transfer is allowed.' });
        }
      }
    }
  } else if (parsed.amount && !sender) {
    findings.push({
      code: 'NO_SENDER',
      severity: 'info',
      message: 'No sender was provided, so the dry-run and digest preview were skipped.',
    });
  } else if (parsed.amount && !recipient) {
    findings.push({
      code: 'NO_RESOLVED_RECIPIENT',
      severity: 'warn',
      message: 'The recipient name did not resolve, so the transfer could not be simulated.',
    });
  }

  let dryRun: DryRunResult = { ok: false, skipped: true, reason: 'No transaction bytes were provided; decoded the intended gasless USDC send instead.' };
  if (body.txBytes && sender) {
    const run = injectedDeps.dryRun ?? defaultDryRun;
    dryRun = await run({ txBytes: body.txBytes, sender, network: parsed.network }, fetchImpl);
    if (dryRun.skipped) {
      findings.push({ code: 'DRY_RUN_SKIPPED', severity: 'info', message: dryRun.reason ?? 'Sui dry-run skipped.' });
    } else if (!dryRun.ok) {
      findings.push({
        code: 'DRY_RUN_FAILED',
        severity: 'warn',
        message: dryRun.error ?? 'Sui dry-run reported a failure.',
      });
    } else {
      findings.push({
        code: 'DRY_RUN_OK',
        severity: 'info',
        message: 'Sui dry-run succeeded for the provided transaction bytes.',
      });
    }
  } else {
    findings.push({
      code: 'DRY_RUN_SKIPPED',
      severity: 'info',
      message: dryRun.reason ?? 'Sui dry-run skipped.',
    });
  }

  const status = statusFromFindings(findings, inspect && !inspect.ok ? 'block' : 'ok');
  const summary = findings.find((row) => row.severity === 'block' || row.severity === 'warn')?.message
    ?? (inspect?.ok
      ? `Decoded a gasless ${parsed.amount} USDC transfer. Nothing was signed.`
      : 'Transaction analysis completed.');
  return startedReport(profile, now, {
    status,
    summary,
    findings,
    evidence: {
      sender,
      usedDemoSender,
      recipient,
      amount: parsed.amount,
      inspect: inspect ?? null,
      dryRun,
      autoSign: false,
    },
    finishedAt: Date.now(),
  });
}

async function runPritchard(
  report: ShieldMissionReport,
  body: ShieldMissionRequest,
  request: Request | undefined,
  env: ShieldMissionEnv | undefined,
  now: number,
): Promise<{ agent: ShieldAgentReport; remembered: ShieldMissionReport['remembered'] }> {
  const profile = agentProfile('pritchard');
  if (body.remember === false) {
    return {
      agent: startedReport(profile, now, {
        status: 'skipped',
        summary: 'Memory write skipped because the mission asked not to remember this result.',
        findings: [{ code: 'MEMORY_WRITE_SKIPPED', severity: 'info', message: 'remember=false.' }],
        finishedAt: Date.now(),
      }),
      remembered: { skipped: true, reason: 'The mission asked not to remember this result.' },
    };
  }
  const cap = body.agentCaps?.pritchard ?? body.agentCapId ?? (request ? parseMemoryAgentToken(request) : undefined);
  if (!cap || !request) {
    return {
      agent: startedReport(profile, now, {
        status: 'skipped',
        summary: 'Memory write skipped (no AgentCap with APPEND_MEMORY was presented).',
        findings: [{ code: 'MEMORY_WRITE_SKIPPED', severity: 'info', message: 'No APPEND_MEMORY cap.' }],
        finishedAt: Date.now(),
      }),
      remembered: { skipped: true, reason: 'No AgentCap with APPEND_MEMORY was presented.' },
    };
  }
  try {
    const capToUse = body.agentCaps?.pritchard ?? cap;
    const headers = new Headers(request.headers);
    headers.set('Authorization', `Bearer ${capToUse}`);
    headers.set('X-Agent-Cap', capToUse);
    const authRequest = new Request(request.url, { method: 'POST', headers });
    const result = await callMemoryTool('memory_remember', {
      kind: report.verdict === 'allow' ? 'note' : report.verdict === 'block' ? 'flagged_address' : 'poisoning_attempt',
      subject: report.parsed.recipient,
      text: `Shield mission ${report.missionId}: ${report.verdict} (risk ${report.riskScore}). ${report.summary} Brief: ${report.brief}`,
      tags: ['mission', report.verdict, report.parsed.network],
    }, authRequest, env);
    const memory = (result.memory ?? {}) as { id?: string; blobId?: string };
    return {
      agent: startedReport(profile, now, {
        status: 'ok',
        summary: memory.blobId
          ? `Stored the mission findings in Shield memory (Walrus blob ${memory.blobId}).`
          : 'Stored the mission findings in Shield memory.',
        findings: [{ code: 'MEMORY_WRITTEN', severity: 'info', message: String(result.summary ?? 'Remembered.') }],
        evidence: { memory, autoSign: false },
        finishedAt: Date.now(),
      }),
      remembered: { id: memory.id, blobId: memory.blobId, skipped: false },
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const skipped = /APPEND_MEMORY|AgentCap|Authorization/i.test(message);
    return {
      agent: startedReport(profile, now, {
        status: skipped ? 'skipped' : 'error',
        summary: skipped
          ? 'Memory write skipped: this agent is missing APPEND_MEMORY.'
          : `Memory write failed: ${message}`,
        findings: [{
          code: skipped ? 'MEMORY_WRITE_SKIPPED' : 'MEMORY_WRITE_ERROR',
          severity: skipped ? 'info' : 'warn',
          message,
        }],
        finishedAt: Date.now(),
      }),
      remembered: { skipped: true, reason: message },
    };
  }
}

async function runQuinn(
  report: ShieldMissionReport,
  body: ShieldMissionRequest,
  env: ShieldMissionEnv | undefined,
  now: number,
): Promise<ShieldAgentReport> {
  const profile = agentProfile('quinn');
  if (body.reason === false || body.reason == null) {
    return startedReport(profile, now, {
      status: 'skipped',
      summary: 'Communications briefing skipped. Deterministic checks already produced the verdict.',
      findings: [{ code: 'REASONING_SKIPPED', severity: 'info', message: 'Workers AI briefing is opt-in via reason=true.' }],
      finishedAt: Date.now(),
    });
  }
  if (!env?.AI && !injectedDeps.reasonWithAi) {
    return startedReport(profile, now, {
      status: 'skipped',
      summary: 'Communications briefing skipped because Workers AI is not attached.',
      findings: [{ code: 'REASONING_UNAVAILABLE', severity: 'info', message: 'No AI binding.' }],
      finishedAt: Date.now(),
    });
  }
  try {
    const reason = injectedDeps.reasonWithAi ?? defaultReasonWithAi;
    const text = await reason(report, env);
    return startedReport(profile, now, {
      status: 'ok',
      summary: text,
      findings: [{ code: 'BRIEFING', severity: 'info', message: text }],
      evidence: { advisory: true, overridesVerdict: false },
      finishedAt: Date.now(),
    });
  } catch (error) {
    return startedReport(profile, now, {
      status: 'error',
      summary: error instanceof Error ? error.message : 'Workers AI briefing failed.',
      findings: [{
        code: 'REASONING_ERROR',
        severity: 'info',
        message: error instanceof Error ? error.message : String(error),
      }],
      finishedAt: Date.now(),
    });
  }
}

export async function runShieldMission(input: {
  body: ShieldMissionRequest;
  request?: Request;
  env?: ShieldMissionEnv;
  fetchImpl?: typeof fetch;
  now?: number;
  durable?: boolean;
  missionId?: string;
}): Promise<ShieldMissionReport> {
  const now = input.now ?? Date.now();
  const fetchImpl = input.fetchImpl ?? fetch;
  const body = input.body;
  const parsed = parseMissionBrief(body);
  if (!parsed.brief && !parsed.recipient) {
    throw new ShieldMissionError('Provide a brief or a recipient to start a Shield mission.', 400);
  }

  const wrenStarted = Date.now();
  const valeStarted = now;
  const { report: wren, resolution } = await runWren(parsed, input.env, fetchImpl, wrenStarted);
  const [ives, mora] = await Promise.all([
    runIves(parsed, resolution, body, input.request, input.env, fetchImpl, Date.now()),
    runMora(parsed, resolution, body, fetchImpl, Date.now()),
  ]);

  const specialists = [wren, ives, mora];
  const merged = mergeShieldVerdict(specialists);
  const vale = startedReport(agentProfile('vale'), valeStarted, {
    status: 'ok',
    summary: `Fanned the brief out to Wren, Ives, and Mora in parallel, then merged a ${merged.verdict} verdict.`,
    findings: [{ code: 'COORDINATED', severity: 'info', message: 'Specialists ran concurrently after the identity check.' }],
    evidence: { fannedOut: ['wren', 'ives', 'mora'], autoSign: false },
    finishedAt: Date.now(),
  });

  let report: ShieldMissionReport = {
    ok: true,
    kind: SHIELD_MISSION_KIND,
    version: SHIELD_MISSION_VERSION,
    missionId: input.missionId ?? newMissionId(),
    brief: parsed.brief,
    parsed,
    verdict: merged.verdict,
    riskScore: merged.riskScore,
    summary: merged.summary,
    autoSign: false,
    humanApprovalRequired: true,
    humanApproval: { required: true, reason: HUMAN_APPROVAL_REASON },
    agents: [vale, wren, ives, mora],
    startedAt: now,
    finishedAt: Date.now(),
    durable: Boolean(input.durable),
  };

  const pritchardNow = Date.now();
  const quinnNow = Date.now();
  const [pritchard, quinn] = await Promise.all([
    runPritchard(report, body, input.request, input.env, pritchardNow),
    runQuinn(report, body, input.env, quinnNow),
  ]);
  report = {
    ...report,
    agents: [...report.agents, pritchard.agent, quinn],
    remembered: pritchard.remembered,
    finishedAt: Date.now(),
  };
  return report;
}

export function publicRoster(): Record<string, unknown> {
  return {
    ok: true,
    brand: 'Brave Shield Agents',
    autoSign: false,
    director: 'Vale',
    agents: shieldRoster().map((agent) => ({
      id: agent.id,
      callsign: agent.callsign,
      role: agent.role,
      specialty: agent.specialty,
      scope: agent.scopeName,
    })),
    tools: ['shield_mission'],
    routes: {
      roster: 'GET /api/shield/roster',
      mission: 'POST /api/shield/mission',
      read: 'GET /api/shield/mission/:id',
    },
  };
}

export function shieldErrorStatus(error: unknown): number {
  if (error instanceof ShieldMissionError) return error.status;
  if (error instanceof MemoryAgentError) return error.status;
  if (error instanceof AgentPolicyError) return 403;
  return 400;
}

function json(data: unknown, status: number, cors: Headers): Response {
  const headers = new Headers(cors);
  headers.set('content-type', 'application/json; charset=utf-8');
  return new Response(JSON.stringify(data), { status, headers });
}

export async function handleShieldRoutes(
  request: Request,
  env: ShieldMissionEnv,
  cors: Headers,
  fetchImpl: typeof fetch = fetch,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname === '/api/shield' || url.pathname === '/api/shield/roster') {
    if (request.method === 'GET' || request.method === 'HEAD') {
      const body = JSON.stringify(publicRoster());
      return new Response(request.method === 'HEAD' ? null : body, { status: 200, headers: cors });
    }
    return json({ ok: false, error: 'Method not allowed' }, 405, cors);
  }

  const read = url.pathname.match(/^\/api\/shield\/mission\/([^/]+)$/);
  if (read) {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return json({ ok: false, error: 'Method not allowed' }, 405, cors);
    }
    if (env.SHIELD_DIRECTOR) {
      const stub = env.SHIELD_DIRECTOR.get(env.SHIELD_DIRECTOR.idFromName('vale'));
      return stub.fetch(request);
    }
    const report = getMission(decodeURIComponent(read[1]));
    if (!report) return json({ ok: false, error: 'Unknown Shield mission.' }, 404, cors);
    const body = JSON.stringify(report);
    return new Response(request.method === 'HEAD' ? null : body, { status: 200, headers: cors });
  }

  if (url.pathname === '/api/shield/mission') {
    if (request.method !== 'POST') return json({ ok: false, error: 'Method not allowed' }, 405, cors);
    if (env.SHIELD_DIRECTOR) {
      const stub = env.SHIELD_DIRECTOR.get(env.SHIELD_DIRECTOR.idFromName('vale'));
      return stub.fetch(request);
    }
    let body: ShieldMissionRequest = {};
    try {
      body = (await request.json()) as ShieldMissionRequest;
    } catch {
      return json({ ok: false, error: 'Invalid JSON body', autoSign: false }, 400, cors);
    }
    try {
      const report = await runShieldMission({ body, request, env, fetchImpl, durable: false });
      saveMission(report);
      return json(report, 200, cors);
    } catch (error) {
      return json({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        autoSign: false,
      }, shieldErrorStatus(error), cors);
    }
  }

  return null;
}

