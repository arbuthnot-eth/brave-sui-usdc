/**
 * ENS / SuiNS / MVR display-name anti-spoofing and address-poisoning
 * detection. Mirrors `brave_wallet::ens::ValidateNameForDisplay` and
 * `DetectAddressPoisoning` in native/ens_multichain_cpp so the extension
 * and Worker never silently render a homoglyph as a trusted name.
 */

export type NameDisplayStatus = 'valid' | 'punycode-warning' | 'rejected';

export type NameRejectReason =
  | 'none'
  | 'empty'
  | 'whitespace'
  | 'control-character'
  | 'bidi-override'
  | 'zero-width'
  | 'invalid-utf8'
  | 'empty-label'
  | 'non-ascii'
  | 'mixed-script';

export type NameDisplayResult = {
  status: NameDisplayStatus;
  reason: NameRejectReason;
};

export type PoisoningRisk = 'none' | 'high';

const BIDI_OVERRIDES = new Set([
  0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069, 0x200e,
  0x200f,
]);
const ZERO_WIDTH = new Set([0x200b, 0x200c, 0x200d, 0xfeff]);

type LetterScript = 'none' | 'latin' | 'cyrillic' | 'greek' | 'other';

function isAsciiSpace(cp: number): boolean {
  return cp === 0x20 || cp === 0x09 || cp === 0x0a || cp === 0x0d || cp === 0x0c || cp === 0x0b;
}

function isAsciiControl(cp: number): boolean {
  return cp <= 0x1f || cp === 0x7f;
}

function scriptOf(cp: number): LetterScript {
  if ((cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a)) return 'latin';
  if (cp >= 0x0400 && cp <= 0x04ff) return 'cyrillic';
  if (cp >= 0x0370 && cp <= 0x03ff) return 'greek';
  if (cp > 0x7f && ((cp >= 0x00c0 && cp <= 0x024f) || cp >= 0x0500)) return 'other';
  return 'none';
}

function isPunycodeLabel(label: string): boolean {
  return label.length >= 4 && label.slice(0, 4).toLowerCase() === 'xn--';
}

function rejected(reason: NameRejectReason): NameDisplayResult {
  return { status: 'rejected', reason };
}

/**
 * Validate a user-entered ENS / SuiNS / MVR name for safe display.
 * Operates on JS UTF-16 strings: unpaired surrogates are treated as
 * invalid UTF-8 (they cannot be encoded as well-formed UTF-8).
 */
export function validateNameForDisplay(name: string): NameDisplayResult {
  if (name.length === 0) return rejected('empty');
  const first = name.charCodeAt(0);
  const last = name.charCodeAt(name.length - 1);
  if (isAsciiSpace(first) || isAsciiSpace(last)) return rejected('whitespace');

  const cps: number[] = [];
  for (let i = 0; i < name.length; i++) {
    const cu = name.charCodeAt(i);
    if (cu >= 0xd800 && cu <= 0xdbff) {
      if (i + 1 >= name.length) return rejected('invalid-utf8');
      const cu2 = name.charCodeAt(i + 1);
      if (cu2 < 0xdc00 || cu2 > 0xdfff) return rejected('invalid-utf8');
      const cp = ((cu - 0xd800) << 10) + (cu2 - 0xdc00) + 0x10000;
      cps.push(cp);
      i++;
      continue;
    }
    if (cu >= 0xdc00 && cu <= 0xdfff) return rejected('invalid-utf8');
    cps.push(cu);
  }

  for (const cp of cps) {
    if (BIDI_OVERRIDES.has(cp)) return rejected('bidi-override');
    if (ZERO_WIDTH.has(cp)) return rejected('zero-width');
    if (isAsciiControl(cp)) return rejected('control-character');
    if (isAsciiSpace(cp)) return rejected('whitespace');
  }

  let punycode = false;
  let script: LetterScript = 'none';
  let inLabel = false;
  let labelNonAscii = false;
  let currentLabel = '';

  const finishLabel = (): NameRejectReason | null => {
    if (!inLabel || (currentLabel.length === 0 && !labelNonAscii)) return 'empty-label';
    if (labelNonAscii) return 'non-ascii';
    if (isPunycodeLabel(currentLabel)) punycode = true;
    return null;
  };

  for (const cp of cps) {
    if (cp === 0x2e || cp === 0x2f) {
      const err = finishLabel();
      if (err) return rejected(err);
      currentLabel = '';
      inLabel = false;
      labelNonAscii = false;
      script = 'none';
      continue;
    }
    inLabel = true;
    const sc = scriptOf(cp);
    if (sc !== 'none') {
      if (script !== 'none' && script !== sc) return rejected('mixed-script');
      script = sc;
    }
    if (cp > 0x7f) {
      labelNonAscii = true;
    } else {
      currentLabel += String.fromCharCode(cp);
    }
  }
  const err = finishLabel();
  if (err) return rejected(err);
  return {
    status: punycode ? 'punycode-warning' : 'valid',
    reason: 'none',
  };
}

function hexBody(address: string): string | null {
  let body = address.trim();
  if (body.startsWith('0x') || body.startsWith('0X')) body = body.slice(2);
  if (body.length < 8 || body.length % 2 !== 0) return null;
  body = body.toLowerCase();
  if (!/^[0-9a-f]+$/.test(body)) return null;
  return body;
}

/**
 * Classic lookalike address-poisoning: a 4+ hex prefix and 4+ hex suffix
 * match after an optional `0x`, but the middle bytes differ.
 */
export function detectAddressPoisoning(candidate: string, knownAddress: string): PoisoningRisk {
  const a = hexBody(candidate);
  const b = hexBody(knownAddress);
  if (!a || !b || a.length !== b.length || a === b) return 'none';
  const affix = 4;
  if (a.length < affix * 2) return 'none';
  if (a.slice(0, affix) === b.slice(0, affix) && a.slice(-affix) === b.slice(-affix)) {
    return 'high';
  }
  return 'none';
}

export function nameGuardBadge(result: NameDisplayResult): {
  kind: 'verified' | 'warning' | 'danger';
  label: string;
} {
  if (result.status === 'valid') return { kind: 'verified', label: 'Verified name' };
  if (result.status === 'punycode-warning') {
    return { kind: 'warning', label: 'Punycode name — confirm the decoded unicode' };
  }
  const reasons: Record<NameRejectReason, string> = {
    none: 'Rejected name',
    empty: 'Enter a recipient',
    whitespace: 'Leading or trailing whitespace is not allowed',
    'control-character': 'Control characters are not allowed',
    'bidi-override': 'Bidirectional override characters are not allowed',
    'zero-width': 'Invisible or zero-width characters are not allowed',
    'invalid-utf8': 'Invalid text encoding',
    'empty-label': 'Empty labels are not allowed',
    'non-ascii': 'Non-ASCII labels must use punycode (xn--)',
    'mixed-script': 'Mixed-script labels look like spoofing',
  };
  return { kind: 'danger', label: reasons[result.reason] };
}
