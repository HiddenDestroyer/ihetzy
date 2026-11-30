// Normal distribution helpers (no dependencies). Phi is accurate to ~1e-15 (series below |x| = 3,
// continued fraction above); invPhi uses Acklam's rational approximation with one Newton step.

const SQRT2 = Math.SQRT2, SQRT2PI = Math.sqrt(2 * Math.PI);

/** erfc(a) for a >= 0. */
function erfc(a: number): number {
  if (a < 3) { // 1 - erf via the Maclaurin series 2/sqrt(pi) * sum (-1)^n a^(2n+1) / (n! (2n+1))
    let term = a, sum = a;
    for (let n = 1; n < 100 && Math.abs(term) > 1e-17 * Math.abs(sum); n++) { term *= -a * a / n; sum += term / (2 * n + 1); }
    return 1 - sum * 2 / Math.sqrt(Math.PI);
  }
  // exp(-a^2)/sqrt(pi) / (a + (1/2)/(a + 1/(a + (3/2)/(a + ...)))), modified Lentz
  let f = a, C = a, D = 0;
  for (let n = 1; n < 300; n++) {
    const an = n / 2;
    D = a + an * D; D = D === 0 ? 1e-300 : 1 / D;
    C = a + an / C; if (C === 0) C = 1e-300;
    const d = C * D; f *= d;
    if (Math.abs(d - 1) < 1e-16) break;
  }
  return Math.exp(-a * a) / Math.sqrt(Math.PI) / f;
}

/** Standard normal CDF. */
export function Phi(x: number): number {
  if (Number.isNaN(x)) return NaN;
  return x < 0 ? 0.5 * erfc(-x / SQRT2) : 1 - 0.5 * erfc(x / SQRT2);
}

export const phi = (z: number): number => Math.exp(-0.5 * z * z) / SQRT2PI;

/** Inverse standard normal CDF, p in (0, 1). */
export function invPhi(p: number): number {
  const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239];
  const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
  const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  let x: number;
  if (p < 0.02425) { const q = Math.sqrt(-2 * Math.log(p)); x = (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1); }
  else if (p > 1 - 0.02425) { const q = Math.sqrt(-2 * Math.log(1 - p)); x = -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1); }
  else { const q = p - 0.5, r = q * q; x = (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1); }
  const e = Phi(x) - p; // one Newton step
  return x - e / phi(x);
}

export function median(v: number[]): number {
  const s = [...v].sort((x, y) => x - y), n = s.length;
  return n === 0 ? NaN : n % 2 ? s[(n - 1) >> 1] : (s[n / 2 - 1] + s[n / 2]) / 2;
}

/**
 * Canonical deci-cent value of a contract price in cents (0.1¢ grid). Every venue price is k/10 cents for an integer k;
 * floating complements like 100 − 99.1 = 0.9000000000000057 are snapped back to the exact double of k/10 (k = round(x·10)),
 * which is the same double the decimal literal parses to, so equality and ordering on the grid are exact. Whole-cent
 * (Agara) prices map to themselves.
 */
export const deci = (x: number): number => Math.round(x * 10) / 10;
/** The complement 100 − p on the deci-cent grid (an Up price ↔ the Down price of the same level). */
export const comp = (p: number): number => (1000 - Math.round(p * 10)) / 10;
