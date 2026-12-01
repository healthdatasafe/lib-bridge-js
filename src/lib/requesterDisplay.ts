/**
 * The name, logo and purpose line a bridge declares for itself on its access request
 * (`requesterDisplay`, open-pryv.io 2.0.0-rc.94). The core refuses a malformed value with
 * 400 invalid-parameters, which would fail every onboarding, so the bridge checks its
 * configured value at start with the core's rules and refuses to start on a bad one.
 * Older cores ignore the field.
 */

export interface RequesterDisplay {
  name: string | Record<string, string>;
  logoUri?: string;
  purpose?: string | Record<string, string>;
}

const MAX_NAME = 64;
const MAX_PURPOSE = 140;
const MAX_LANGS = 32;

// Characters the core refuses anywhere in a text: control, format (zero-width, bidi, soft hyphen,
// tag characters), private-use, surrogate, unassigned, line and paragraph separators.
const REFUSED_CATEGORY = /[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Cn}\p{Zl}\p{Zp}]/u;
// Marks and letters that render as nothing: combining grapheme joiner, Hangul fillers, Braille
// blank, variation selectors (U+FE0F apart, below).
const INVISIBLE = /͏|[ᅟᅠㅤﾠ⠀]|[︀-︎]|[\u{E0100}-\u{E01EF}]/u;
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;

function textProblem (value: unknown, max: number, needsLetter: boolean): string | null {
  if (typeof value !== 'string') return 'is not a text';
  if (REFUSED_CATEGORY.test(value)) return 'carries a control, format or invisible character';
  if (INVISIBLE.test(value)) return 'carries a character that renders as nothing';
  // U+FE0F (emoji presentation) is refused at the start or right after a letter or digit.
  for (let i = value.indexOf('️'); i !== -1; i = value.indexOf('️', i + 1)) {
    if (i === 0 || LETTER_OR_DIGIT.test(value.charAt(i - 1))) return 'carries a misplaced variation selector';
  }
  const text = value.trim().normalize('NFC');
  if (text.length === 0) return 'is empty';
  if (text.length > max) return `is longer than ${max} UTF-16 code units`;
  if (needsLetter && !LETTER_OR_DIGIT.test(text)) return 'has no letter or digit';
  return null;
}

function localizedProblem (value: unknown, max: number, needsLetter: boolean): string | null {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const entries = Object.entries(value);
    if (entries.length === 0) return 'has no language';
    if (entries.length > MAX_LANGS) return `has more than ${MAX_LANGS} languages`;
    for (const [lang, text] of entries) {
      const p = textProblem(text, max, needsLetter);
      if (p != null) return `(${lang}) ${p}`;
    }
    return null;
  }
  return textProblem(value, max, needsLetter);
}

/** The problems of a configured `requesterDisplay` (empty: valid). `null` / `undefined` is "not sent". */
export function requesterDisplayProblems (value: unknown): string[] {
  if (value == null) return [];
  if (typeof value !== 'object' || Array.isArray(value)) return ['requesterDisplay is not an object'];
  const v = value as Record<string, unknown>;
  const problems: string[] = [];
  if (v.name == null) {
    problems.push('requesterDisplay.name is missing');
  } else {
    const p = localizedProblem(v.name, MAX_NAME, true);
    if (p != null) problems.push(`requesterDisplay.name ${p}`);
  }
  if (v.purpose != null) {
    const p = localizedProblem(v.purpose, MAX_PURPOSE, false);
    if (p != null) problems.push(`requesterDisplay.purpose ${p}`);
  }
  if (v.logoUri != null) {
    let url: URL | null = null;
    try { url = typeof v.logoUri === 'string' ? new URL(v.logoUri) : null; } catch { url = null; }
    if (url == null) problems.push('requesterDisplay.logoUri is not a URL');
    else if (url.protocol !== 'https:') problems.push('requesterDisplay.logoUri is not https');
    else if (url.username !== '' || url.password !== '') problems.push('requesterDisplay.logoUri carries user information');
    else if (url.hash !== '') problems.push('requesterDisplay.logoUri carries a fragment');
  }
  return problems;
}

/** The configured value, checked: throws with every problem listed, so a bad value stops the bridge at start. */
export function checkedRequesterDisplay (value: unknown): RequesterDisplay | null {
  const problems = requesterDisplayProblems(value);
  if (problems.length > 0) throw new Error('Invalid service:requesterDisplay: ' + problems.join('; '));
  return (value as RequesterDisplay | null | undefined) ?? null;
}
