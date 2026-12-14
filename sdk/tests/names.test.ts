import { describe, expect, it } from 'vitest';
import {
  ACCOUNT_NAME_MAX,
  INSTANCE_NAME_MAX,
  NAME_MARK_MAX,
  normalizeName,
  validateName,
  validateNameInput,
} from '../src/names.js';

/**
 * Vectors for the shared name rule (`@arshdelight/pop-sdk/names`) — one
 * definition for accounts, aliases, instances, collections and branches,
 * consumed by the hub and the practi CLI. Character set plan A: `\p{L}` +
 * `\p{Nd}` + `\p{M}` + `-`/`_` inside. Swapping to plan B (script whitelist)
 * replaces this vector group and nothing else.
 */

const OPTS = { maxLength: ACCOUNT_NAME_MAX };

describe('normalizeName: trim → NFKC → lowercase, never throws, idempotent', () => {
  it('trims, NFKC-folds and lowercases', () => {
    expect(normalizeName('  Tea  ')).toBe('tea');
    expect(normalizeName('Ｔｅａ')).toBe('tea'); // fullwidth letters fold to ASCII
    expect(normalizeName('绿茶')).toBe('绿茶');
    expect(normalizeName('İ')).toBe('i\u0307'); // lowercasing expands to i + combining dot
    expect(normalizeName('ﬀx')).toBe('ffx'); // compatibility ligature expands
  });

  it('is idempotent on already-normalized values (incl. expansion outputs)', () => {
    for (const v of ['  Tea  ', 'Ｔｅａ', 'İ', 'ß', '绿茶', 'a\u0307', 'tea-1_x']) {
      expect(normalizeName(normalizeName(v))).toBe(normalizeName(v));
    }
  });

  it('does not throw on any input', () => {
    for (const v of ['', ' ', '\u0000', '\uD800', 'a/b\\c', '\u00a0 \u3000 \uff5e']) {
      expect(typeof normalizeName(v)).toBe('string');
    }
  });
});

describe('validateName/validateNameInput: the character rule', () => {
  it('constants: account/alias 20, instance/collection/branch 40, marks 8', () => {
    expect(ACCOUNT_NAME_MAX).toBe(20);
    expect(INSTANCE_NAME_MAX).toBe(40);
    expect(NAME_MARK_MAX).toBe(8);
  });

  it('every legacy ASCII name still passes (the new rule is a superset)', () => {
    for (const v of ['tea', 'make-tea-2', 'my_agent', 'a', 'abc123']) {
      expect(validateNameInput(v, OPTS), v).toEqual({ ok: true, value: v });
    }
    expect(validateNameInput('AbC', OPTS)).toEqual({ ok: true, value: 'abc' });
    // rejected by the OLD letter-first rule, valid now
    expect(validateNameInput('9start', OPTS).ok).toBe(true); // digit first
    expect(validateNameInput('has_underscore', OPTS).ok).toBe(true); // underscore inside
  });

  it('any language: kana, hangul, cyrillic, arabic, chinese (single 汉 too)', () => {
    for (const v of ['チャを作る', '녹차-만들기', 'зелёный-чай', 'شاي', '绿茶-1', '汉']) {
      expect(validateNameInput(v, OPTS).ok, v).toBe(true);
    }
    expect(validateNameInput('绿茶', OPTS)).toEqual({ ok: true, value: '绿茶' });
  });

  it('NFC and NFD bytes normalize to the same value', () => {
    expect(normalizeName('\u00e9t\u00e9')).toBe(normalizeName('e\u0301t\u00e9'));
    expect(validateNameInput('e\u0301t\u00e9', OPTS)).toEqual({ ok: true, value: '\u00e9t\u00e9' });
  });

  it('combining marks: Devanagari and Thai may END with a vowel sign; a mark may not START', () => {
    expect(validateNameInput('สวัสดี', OPTS).ok).toBe(true); // ends with U+0E35 (Mn)
    expect(validateNameInput('क्या', OPTS).ok).toBe(true); // ends with U+093E (Mc)
    expect(validateNameInput('\u0301a', OPTS)).toMatchObject({ ok: false, reason: 'FIRST_CHAR' });
    expect(validateNameInput('a\u0301b', OPTS).ok).toBe(true); // mark inside is fine
  });

  it('combining mark cap: exactly 8 pass, 9 refuse, İ adds one to the count', () => {
    // 'i' + U+0307 has no precomposed form (Turkish), so NFKC cannot recompose it
    const dot = '\u0307';
    expect(validateNameInput('i' + dot.repeat(NAME_MARK_MAX), OPTS).ok).toBe(true);
    expect(validateNameInput('i' + dot.repeat(NAME_MARK_MAX + 1), OPTS)).toMatchObject({
      ok: false,
      reason: 'COMBINING_LIMIT',
    });
    // İ normalizes to i + U+0307: one extra mark — 8 existing + İ = 9 → refuse
    expect(validateNameInput('İ', OPTS)).toEqual({ ok: true, value: 'i\u0307' });
    expect(validateNameInput('İ' + 'i\u0307'.repeat(8), OPTS)).toMatchObject({
      ok: false,
      reason: 'COMBINING_LIMIT',
    });
  });

  it('edges: hyphen/underscore inside only; first character letter or digit', () => {
    expect(validateNameInput('a-b_c', OPTS).ok).toBe(true);
    expect(validateNameInput('-lead', OPTS)).toMatchObject({ ok: false, reason: 'FIRST_CHAR' });
    expect(validateNameInput('_lead', OPTS)).toMatchObject({ ok: false, reason: 'FIRST_CHAR' });
    expect(validateNameInput('trail-', OPTS)).toMatchObject({ ok: false, reason: 'LAST_CHAR' });
    expect(validateNameInput('trail_', OPTS)).toMatchObject({ ok: false, reason: 'LAST_CHAR' });
    expect(validateNameInput('-', OPTS)).toMatchObject({ ok: false, reason: 'FIRST_CHAR' });
    expect(validateNameInput('_', OPTS)).toMatchObject({ ok: false, reason: 'FIRST_CHAR' });
    expect(validateNameInput('a', OPTS).ok).toBe(true); // single letter is first AND last
  });

  it('exclusion list: whitespace and / ~ @ . % refuse (mid → CHARSET, tail → LAST_CHAR by check order)', () => {
    for (const c of [' ', '/', '~', '@', '.', '%']) {
      expect(validateNameInput(`has${c}mark`, OPTS), c).toMatchObject({ ok: false, reason: 'CHARSET' });
    }
    // the last character must be in \p{L}∪\p{Nd}∪\p{M} — checked before CHARSET
    expect(validateNameInput('ends.', OPTS)).toMatchObject({ ok: false, reason: 'LAST_CHAR' });
    expect(validateNameInput('ends/', OPTS)).toMatchObject({ ok: false, reason: 'LAST_CHAR' });
  });

  it('a name that NFKC-folds into an excluded character is refused (normalization first)', () => {
    expect(validateNameInput('ｔｅａ／ｘ', OPTS)).toMatchObject({ ok: false, reason: 'CHARSET' }); // ／ → /
    expect(validateNameInput('ｔｅａ～', OPTS)).toMatchObject({ ok: false, reason: 'LAST_CHAR' }); // ～ → ~ at the end
    expect(validateNameInput('．lead', OPTS)).toMatchObject({ ok: false, reason: 'FIRST_CHAR' }); // ．→ . first
  });

  it('length counts code points: astral-plane hanzi count as one', () => {
    expect(validateName('a'.repeat(20), OPTS).ok).toBe(true);
    expect(validateName('a'.repeat(21), OPTS)).toMatchObject({ ok: false, reason: 'TOO_LONG' });
    expect(validateName('茶'.repeat(40), { maxLength: INSTANCE_NAME_MAX }).ok).toBe(true);
    expect(validateName('茶'.repeat(41), { maxLength: INSTANCE_NAME_MAX })).toMatchObject({
      ok: false,
      reason: 'TOO_LONG',
    });
    expect(validateName('𠀀'.repeat(20), OPTS).ok).toBe(true); // U+20000: 1 code point, 2 UTF-16 units
    expect(validateName('𠀀'.repeat(21), OPTS)).toMatchObject({ ok: false, reason: 'TOO_LONG' });
    // length is measured AFTER normalization expanded: 11 ligatures ﬀ → 22 code points
    expect(validateNameInput('ﬀ'.repeat(11), OPTS)).toMatchObject({ ok: false, reason: 'TOO_LONG' });
    // ß is NOT expanded by NFKC (that is full case folding, not normalization) — stays 1 code point
    expect(validateNameInput('ß', OPTS)).toEqual({ ok: true, value: 'ß' });
  });

  it('EMPTY: empty after normalization, or shorter than minLength', () => {
    expect(validateName('', OPTS)).toMatchObject({ ok: false, reason: 'EMPTY' });
    expect(validateNameInput('   ', OPTS)).toMatchObject({ ok: false, reason: 'EMPTY' }); // trims to nothing
    expect(validateName('ab', { maxLength: 20, minLength: 3 })).toMatchObject({ ok: false, reason: 'EMPTY' });
    expect(validateName('abc', { maxLength: 20, minLength: 3 }).ok).toBe(true);
  });

  it('validateName (normalized input) agrees with validateNameInput (raw input)', () => {
    for (const raw of ['  Tea  ', 'Ｔｅａ', '绿茶', '-lead', 'has.dot', 'i\u0307'.repeat(9)]) {
      const viaInput = validateNameInput(raw, OPTS);
      const viaValidate = validateName(normalizeName(raw), OPTS);
      expect(viaInput.ok).toBe(viaValidate.ok);
      expect(viaInput.ok ? viaInput.value : viaInput.reason).toBe(
        viaValidate.ok ? normalizeName(raw) : viaValidate.reason,
      );
    }
  });
});
