/**
 * The name rule shared by accounts, aliases (signing names), practice
 * instances, practice collections and branches — ONE definition, consumed by
 * the hub and the practi CLI alike through the `@arshdelight/pop-sdk/names`
 * subpath (see the `./names` export in package.json).
 *
 * Zero imports by design: no `node:*` builtin, no npm dependency, pure string
 * math + `u`-flag regexes — bundleable straight into a browser package (the
 * SDK's main entry carries `node:crypto`/`node:fs` and cannot be).
 *
 * The rule (checked per Unicode code point):
 *   - allowed characters: `\p{L}` (letters of any language, CJK included),
 *     `\p{Nd}` (decimal digits), `\p{M}` (combining marks), plus `-` and `_`
 *     INSIDE the name (never as the first or last character);
 *   - the first character must be a letter or a digit (combining marks are not
 *     accepted first — no dangling mark at the start); the last character may
 *     additionally be a combining mark (Devanagari and Thai orthography end
 *     words with vowel signs);
 *   - at most NAME_MARK_MAX combining marks per name (absolute count);
 *   - length is counted in code points (`[...name].length`), aligned with
 *     PostgreSQL varchar semantics;
 *   - anything else — whitespace, `/ ~ @ . %` and every other symbol — falls
 *     outside the whitelist (the explicit exclusion list is called out in the
 *     tests; there is no second, blacklist-shaped rule).
 *
 * Normalization happens BEFORE validation (trim → NFKC → lowercase) and the
 * normalized value is what gets stored: a name that turns illegal after
 * NFKC-folding (fullwidth punctuation folding to ASCII, `İ` lowercasing to
 * `i` + U+0307, …) is refused.
 *
 * This module carries the SHAPE of a name only — zero policy. Mixed-script
 * look-alike blacklists, skeleton folding and protected names are hub-side
 * concerns and deliberately do not live here.
 */

/** Account and alias (signing) names: at most 20 code points */
export const ACCOUNT_NAME_MAX = 20;
/** Practice instance names, collection names and branch names: at most 40 code points */
export const INSTANCE_NAME_MAX = 40;
/** Combining marks (`\p{M}`) per name: absolute cap, independent of length */
export const NAME_MARK_MAX = 8;

/**
 * Normalize a raw name: trim → NFKC → lowercase. Never throws; idempotent
 * (the normalized value maps to itself). The normalized value is the identity
 * that gets stored and looked up.
 */
export function normalizeName(raw: string): string {
  return raw.trim().normalize('NFKC').toLowerCase();
}

/** Why a name was refused (checked in this order: EMPTY → TOO_LONG → FIRST_CHAR → LAST_CHAR → CHARSET → COMBINING_LIMIT) */
export type NameValidateReason =
  | 'EMPTY' // empty after normalization, or shorter than minLength (default 1)
  | 'TOO_LONG' // more code points than maxLength
  | 'FIRST_CHAR' // first character is not a letter (`\p{L}`) or a decimal digit (`\p{Nd}`)
  | 'LAST_CHAR' // last character is a hyphen/underscore, or is not in `\p{L}∪\p{Nd}∪\p{M}`
  | 'CHARSET' // contains a character outside the whitelist (the exclusion list lands here)
  | 'COMBINING_LIMIT'; // more than NAME_MARK_MAX combining marks (`\p{M}`)

export interface NameValidateOptions {
  /** Account/alias names: 20; instance/collection/branch names: 40 */
  maxLength: number;
  /** Defaults to 1 — an empty name is never valid */
  minLength?: number;
}

export type NameValidation = { ok: true } | { ok: false; reason: NameValidateReason };

const LETTER_OR_DIGIT = /^[\p{L}\p{Nd}]$/u;
const LAST_ALLOWED = /^[\p{L}\p{Nd}\p{M}]$/u;
const ALLOWED = /^[\p{L}\p{Nd}\p{M}_-]$/u;
const MARK = /^\p{M}$/u;

/**
 * Validate an ALREADY-NORMALIZED name (feed it through normalizeName first —
 * validateNameInput does that for you). Never throws, answers in two states.
 * Order of refusals: EMPTY → TOO_LONG → FIRST_CHAR → LAST_CHAR → CHARSET →
 * COMBINING_LIMIT; the first failing check wins.
 */
export function validateName(name: string, opts: NameValidateOptions): NameValidation {
  const chars = [...name];
  if (chars.length < (opts.minLength ?? 1)) return { ok: false, reason: 'EMPTY' };
  if (chars.length > opts.maxLength) return { ok: false, reason: 'TOO_LONG' };
  if (!LETTER_OR_DIGIT.test(chars[0]!)) return { ok: false, reason: 'FIRST_CHAR' };
  const last = chars[chars.length - 1]!;
  if (!LAST_ALLOWED.test(last)) return { ok: false, reason: 'LAST_CHAR' };
  for (const c of chars) {
    if (!ALLOWED.test(c)) return { ok: false, reason: 'CHARSET' };
  }
  let marks = 0;
  for (const c of chars) {
    if (MARK.test(c)) marks += 1;
  }
  if (marks > NAME_MARK_MAX) return { ok: false, reason: 'COMBINING_LIMIT' };
  return { ok: true };
}

/**
 * Convenience wrapper: normalizeName then validateName. On success it carries
 * the normalized value back — that value is the one to store.
 */
export function validateNameInput(
  raw: string,
  opts: NameValidateOptions,
): { ok: true; value: string } | { ok: false; reason: NameValidateReason } {
  const name = normalizeName(raw);
  const v = validateName(name, opts);
  return v.ok ? { ok: true, value: name } : v;
}
