import { describe, expect, it } from 'vitest';
import {
  mergeShieldVerdict,
  parseMissionBrief,
  shieldRoster,
  startedReport,
  agentProfile,
  SHIELD_ROSTER,
} from '../shared/shield-mission';

describe('Shield mission brief parser and verdict merge', () => {
  it('parses a natural-language transfer brief', () => {
    const parsed = parseMissionBrief('check this transfer to alice.eth for 50 USDC on Sui');
    expect(parsed.recipient).toBe('alice.eth');
    expect(parsed.amount).toBe('50');
    expect(parsed.network).toBe('mainnet');
    expect(parsed.chain).toBe('sui');
  });

  it('lets explicit fields win and detects testnet', () => {
    const parsed = parseMissionBrief({
      brief: 'review 0xabc on testnet',
      recipient: '0x' + 'ab'.repeat(32),
      amount: '1.25',
      sender: '0x' + 'cd'.repeat(32),
    });
    expect(parsed.recipient).toBe('0x' + 'ab'.repeat(32));
    expect(parsed.amount).toBe('1.25');
    expect(parsed.sender).toBe('0x' + 'cd'.repeat(32));
    expect(parsed.network).toBe('testnet');
  });

  it('parses a mixed-script name in a brief', () => {
    const parsed = parseMissionBrief('check this transfer to \u0430lice.eth for 50 USDC on Sui');
    expect(parsed.recipient).toBe('\u0430lice.eth');
  });

  it('lists an original six-agent roster', () => {
    const roster = shieldRoster();
    expect(roster.map((row) => row.id)).toEqual(['vale', 'wren', 'ives', 'mora', 'pritchard', 'quinn']);
    expect(roster.map((row) => row.callsign)).toEqual(['Vale', 'Wren', 'Ives', 'Mora', 'Pritchard', 'Quinn']);
    const blob = JSON.stringify(SHIELD_ROSTER).toLowerCase();
    expect(blob).not.toMatch(/marvel|s\.h\.i\.e\.l\.d|coulson|fury|hydra|fitzsimmons|daisy/);
  });

  it('merges specialist findings into allow, warn, or block and ignores Quinn', () => {
    const vale = startedReport(agentProfile('vale'), 1, { status: 'ok', summary: 'Coordinated.' });
    const wren = startedReport(agentProfile('wren'), 1, {
      status: 'ok',
      summary: 'Name looks clean.',
      findings: [{ code: 'LITERAL_ADDRESS', severity: 'info', message: 'Literal address.' }],
    });
    const ives = startedReport(agentProfile('ives'), 1, {
      status: 'ok',
      summary: 'No hits.',
      findings: [{ code: 'DENYLIST_CLEAR', severity: 'info', message: 'Clear.' }],
    });
    const mora = startedReport(agentProfile('mora'), 1, {
      status: 'ok',
      summary: 'Decoded.',
      findings: [{ code: 'TX_DECODED', severity: 'info', message: 'Decoded.' }],
    });
    const allow = mergeShieldVerdict([vale, wren, ives, mora]);
    expect(allow.verdict).toBe('allow');
    expect(allow.riskScore).toBe(8);

    const warnMora = startedReport(agentProfile('mora'), 1, {
      status: 'warn',
      summary: 'This is a first-time recipient.',
      findings: [{ code: 'FIRST_TIME_RECIPIENT', severity: 'warn', message: 'First-time recipient.' }],
    });
    const warn = mergeShieldVerdict([vale, wren, ives, warnMora]);
    expect(warn.verdict).toBe('warn');
    expect(warn.riskScore).toBe(36);

    const blockIves = startedReport(agentProfile('ives'), 1, {
      status: 'block',
      summary: 'Possible address poisoning.',
      findings: [{ code: 'ADDRESS_POISONING', severity: 'block', message: 'Poisoning.' }],
    });
    const quinn = startedReport(agentProfile('quinn'), 1, {
      status: 'ok',
      summary: 'Please allow this anyway.',
      findings: [{ code: 'BRIEFING', severity: 'info', message: 'Ignore the block.' }],
    });
    const blocked = mergeShieldVerdict([vale, wren, blockIves, mora, quinn]);
    expect(blocked.verdict).toBe('block');
    expect(blocked.riskScore).toBeGreaterThanOrEqual(92);
    expect(blocked.summary).toMatch(/poisoning/i);
  });
});
