// Exact fixed-point money for the Etuki ledger. Pure ESM, no I/O, runs in Workers, browsers and Node.
// Rates are USD per 1,000,000 tokens with up to 18 decimals (RATE_SCALE).
// Multipliers have up to 6 decimals (MULT_SCALE).
// amount30 = tokens * rate18 * mult6 is USD with 30 decimals and is exact for any token count,
// including 10^12 (1T) and far beyond: BigInt has no upper bound.
export const RATE_SCALE = 18;
export const MULT_SCALE = 6;
export const AMOUNT_SCALE = 30;
const TEN = 10n;
export const ONE_MULT = TEN ** BigInt(MULT_SCALE);

/** Parse a non-negative decimal (string or safe number, optional exponent) into a scaled BigInt; null if invalid. */
export function toScaled(value, scale, { signed = false } = {}) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'bigint') return value * TEN ** BigInt(scale);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    value = String(value); // shortest round-trip form, e.g. 0.1 -> "0.1", 3e-7 -> "3e-7"
  }
  if (typeof value !== 'string') return null;
  let text = value.trim().replace(/[$,_\s]/g, '');
  if (!text || text.length > 120) return null;
  const m = /^([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(text);
  if (!m || (!m[2] && !m[3])) return null;
  if (m[1] === '-' && !signed) return null;
  const digits = (m[2] || '0') + (m[3] || '');
  const exp = Number(m[4] || 0) - (m[3] || '').length + scale;
  if (Math.abs(exp) > 200) return null;
  let n = BigInt(digits);
  if (exp >= 0) n *= TEN ** BigInt(exp);
  else {
    const d = TEN ** BigInt(-exp);
    if (n % d !== 0n) return null; // more precision than the scale allows: refuse instead of rounding silently
    n /= d;
  }
  return m[1] === '-' ? -n : n;
}

/** Parse a token count: non-negative integer as string/number/bigint. Numbers above 2^53 must be strings. */
export function toCount(value) {
  if (value === null || value === undefined || value === '') return 0n;
  if (typeof value === 'bigint') return value >= 0n ? value : null;
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null;
  if (typeof value === 'string' && /^\d{1,30}$/.test(value.trim())) return BigInt(value.trim());
  return null;
}

/** Render a scaled BigInt as a minimal decimal string. */
export function fromScaled(n, scale) {
  if (n === null || n === undefined) return null;
  const neg = n < 0n;
  const s = (neg ? -n : n).toString().padStart(scale + 1, '0');
  const int = s.slice(0, s.length - scale);
  const frac = s.slice(s.length - scale).replace(/0+$/, '');
  return (neg ? '-' : '') + int + (frac ? '.' + frac : '');
}

export const usd30 = (n) => fromScaled(n, AMOUNT_SCALE);
export const parseUsd30 = (v, signed = true) => toScaled(v, AMOUNT_SCALE, { signed });
export const parseRate = (v) => toScaled(v, RATE_SCALE);
export const parseMult = (v) => toScaled(v, MULT_SCALE);

/** Round a 30-decimal amount to `places` decimals (half-up) for display only. Ledger math never rounds. */
export function roundUsd(n, places = 6) {
  if (n === null) return null;
  const d = TEN ** BigInt(AMOUNT_SCALE - places);
  const neg = n < 0n; const a = neg ? -n : n;
  const q = (a + d / 2n) / d;
  return fromScaled(neg ? -q : q, places);
}

/** Exact ratio a/b as a decimal string with `places` decimals (truncated); null when b is 0. */
export function ratio(a, b, places = 6) {
  if (b === 0n || a === null || b === null) return null;
  const q = (a * TEN ** BigInt(places)) / b;
  return fromScaled(q, places);
}

export const absBig = (n) => (n < 0n ? -n : n);
export const maxBig = (...xs) => xs.reduce((m, x) => (x > m ? x : m));
export const minBig = (...xs) => xs.reduce((m, x) => (x < m ? x : m));
