// Python-compatible formatting, so the TypeScript tools return the same numbers and strings as
// mcp-server/health4ai/tools.py. Each helper names the Python behaviour it reproduces.

/**
 * Python's `round(x, ndigits)` for floats: rounds the exact binary value, ties to even.
 * `Math.round` and `toFixed` round ties away from zero, so `round(2.5)` would be 3 instead of 2
 * and `round(0.125, 2)` 0.13 instead of 0.12.
 */
export function pyRound(x: number, ndigits = 0): number {
  if (!Number.isFinite(x) || x === 0) return x
  const negative = x < 0
  const { mantissa, exponent } = decompose(Math.abs(x))
  // |x| * 10^ndigits as an exact fraction num / den.
  const scale = 10n ** BigInt(ndigits)
  let num = mantissa * scale
  let den = 1n
  if (exponent >= 0) num <<= BigInt(exponent)
  else den <<= BigInt(-exponent)
  let q = num / den
  const twiceRemainder = (num % den) * 2n
  if (twiceRemainder > den || (twiceRemainder === den && q % 2n === 1n)) q += 1n
  // Both operands are exact doubles here, so the division is the correctly rounded result, as
  // Python's own float(repr) step is.
  const result = Number(q) / Number(scale)
  return negative ? -result : result
}

/**
 * Python 3.12+'s builtin `sum()` of floats: Neumaier-compensated, so `sum([0.1] * 10)` is 1.0
 * where a plain left-to-right reduce gives 0.9999999999999999. mcp-server requires Python 3.13+,
 * and the parity suite runs it on 3.13.
 */
export function pySum(xs: number[]): number {
  let hi = 0
  let lo = 0
  for (const x of xs) {
    const t = hi + x
    lo += Math.abs(hi) >= Math.abs(x) ? (hi - t) + x : (x - t) + hi
    hi = t
  }
  // As CPython: skip the compensation when it is zero or not finite (an overflowed sum stays inf).
  return lo && Number.isFinite(lo) ? hi + lo : hi
}

/** x = mantissa * 2^exponent exactly, for finite positive x. */
function decompose(x: number): { mantissa: bigint; exponent: number } {
  const view = new DataView(new ArrayBuffer(8))
  view.setFloat64(0, x)
  const hi = view.getUint32(0)
  const lo = view.getUint32(4)
  const biased = (hi >>> 20) & 0x7ff
  const fraction = (BigInt(hi & 0xfffff) << 32n) | BigInt(lo)
  if (biased === 0) return { mantissa: fraction, exponent: -1074 }
  return { mantissa: fraction | (1n << 52n), exponent: biased - 1075 }
}

/**
 * Python's `str(datetime)` for a timestamptz, from Postgres's text form of it.
 * Postgres: `2026-10-19 23:00:00.1234+00`   Python: `2026-10-19 23:00:00.123400+00:00`
 */
export function pyTimestamp(pgText: string): string {
  const m = pgText.match(/^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})(\.\d+)?([+-]\d{2})(?::?(\d{2}))?$/)
  if (!m) throw new Error(`Unexpected timestamp text from Postgres: ${pgText}`)
  const [, base, fraction, offsetHours, offsetMinutes] = m
  return base + (fraction ? fraction.padEnd(7, '0') : '') + offsetHours + ':' + (offsetMinutes ?? '00')
}

/**
 * Microseconds since the epoch for a Postgres timestamptz text value. Microseconds, not Date's
 * milliseconds, so durations match Python's timedelta exactly; they stay below 2^53 until 2255.
 */
export function pgTimestampUs(pgText: string): number {
  return pyTimestampUs(pyTimestamp(pgText))
}

/** Microseconds since the epoch for a timestamp already in Python's str(datetime) form. */
export function pyTimestampUs(pyText: string): number {
  const m = pyText.match(/^(\S+) (\d{2}:\d{2}:\d{2})(?:\.(\d{6}))?([+-]\d{2}:\d{2})$/)
  const secondsMs = m ? Date.parse(`${m[1]}T${m[2]}${m[4]}`) : NaN
  if (Number.isNaN(secondsMs)) throw new Error(`Unparseable timestamp: ${pyText}`)
  return secondsMs * 1000 + Number(m![3] ?? 0)
}

/** Milliseconds since the epoch for a Postgres timestamptz text value. */
export function pgTimestampMs(pgText: string): number {
  return Math.floor(pgTimestampUs(pgText) / 1000)
}

/** Python's `datetime.now(timezone.utc).isoformat()` for a millisecond instant. */
export function pyIsoformatUtc(ms: number): string {
  const iso = new Date(ms).toISOString() // 2026-10-19T23:00:00.123Z
  // isoformat() omits the fraction only when the microseconds are exactly zero.
  return (ms % 1000 === 0 ? iso.slice(0, 19) : iso.slice(0, 23) + '000') + '+00:00'
}

/** Python's `repr(str)` for the plain strings these tools quote (units such as 'count'). */
export function pyRepr(s: string): string {
  if (s.includes("'") && !s.includes('"')) return `"${s.replace(/\\/g, '\\\\')}"`
  return `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
}
