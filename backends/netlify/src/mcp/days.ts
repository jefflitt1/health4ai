// Calendar days in HEALTH4AI_TZ, matching tools.py: _today_local, _local_date,
// _local_day_bounds_utc and the sleep night key. Dates are 'YYYY-MM-DD' strings throughout, as
// in Python, so they compare and sort as text.

export class Days {
  private readonly parts: Intl.DateTimeFormat

  constructor(readonly tz: string, private readonly now: () => number = Date.now) {
    // Intl also accepts offsets such as "+05:30", which Python's ZoneInfo rejects and Postgres's
    // AT TIME ZONE reads with the opposite (POSIX) sign. Only zone names start with a letter.
    const invalid = new Error(
      `HEALTH4AI_TZ=${JSON.stringify(tz)} is not a valid IANA time zone name ` +
      '(examples: UTC, America/New_York, Europe/Berlin). Unset it to use UTC.',
    )
    if (!/^[A-Za-z]/.test(tz)) throw invalid
    try {
      this.parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: tz, hourCycle: 'h23',
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit',
      })
    } catch {
      throw invalid
    }
  }

  nowMs(): number {
    return this.now()
  }

  /** Wall-clock fields of an instant in this zone. */
  private wall(ms: number): { y: number; mo: number; d: number; h: number; mi: number; s: number } {
    const f: Record<string, number> = {}
    for (const p of this.parts.formatToParts(new Date(ms))) if (p.type !== 'literal') f[p.type] = Number(p.value)
    return { y: f.year, mo: f.month, d: f.day, h: f.hour, mi: f.minute, s: f.second }
  }

  /** _local_date: the local calendar date of an instant. */
  localDate(ms: number): string {
    const w = this.wall(ms)
    return ymd(w.y, w.mo, w.d)
  }

  /** _today_local */
  today(): string {
    return this.localDate(this.now())
  }

  /**
   * The UTC instant of local midnight starting `date`, as Python's replace(tzinfo=TZ) with fold 0
   * resolves it: a midnight that happens twice is the first one, and a midnight skipped by a
   * DST change (America/Santiago, America/Havana) takes the offset in force before the change.
   */
  localMidnightMs(date: string): number {
    const [y, mo, d] = date.split('-').map(Number)
    const wallAsUtc = Date.UTC(y, mo - 1, d)
    const before = this.offsetMs(wallAsUtc - 86_400_000)
    const after = this.offsetMs(wallAsUtc + 86_400_000)
    const valid = [wallAsUtc - before, wallAsUtc - after].filter((t) => this.offsetMs(t) === wallAsUtc - t)
    return valid.length ? Math.min(...valid) : wallAsUtc - before
  }

  private offsetMs(ms: number): number {
    const w = this.wall(ms)
    return Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi, w.s) - Math.floor(ms / 1000) * 1000
  }

  /** _local_day_bounds_utc: UTC ISO bounds [start, end) covering local days start..end. */
  localDayBoundsUtc(startDate: string, endDate: string): [string, string] {
    return [
      new Date(this.localMidnightMs(startDate)).toISOString(),
      new Date(this.localMidnightMs(addDays(endDate, 1))).toISOString(),
    ]
  }

  /** _since: now minus `days`, as an ISO instant. */
  since(days: number): string {
    return new Date(this.now() - days * 86_400_000).toISOString()
  }

  /**
   * _sleep_night_key: the Night a sleep stage belongs to, by the noon rule (as CPAP Nights are
   * dated): its local start minus 12 wall-clock hours, so 01:00 and a morning until noon both
   * count as the previous date's Night.
   */
  sleepNightKey(ms: number): string {
    const w = this.wall(ms)
    const shifted = new Date(Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi, w.s) - 12 * 3_600_000)
    return ymd(shifted.getUTCFullYear(), shifted.getUTCMonth() + 1, shifted.getUTCDate())
  }
}

export function addDays(date: string, days: number): string {
  const [y, mo, d] = date.split('-').map(Number)
  const t = new Date(Date.UTC(y, mo - 1, d) + days * 86_400_000)
  return ymd(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate())
}

/** Whole days from `a` to `b` (both 'YYYY-MM-DD'). */
export function daysBetween(a: string, b: string): number {
  const [ya, ma, da] = a.split('-').map(Number)
  const [yb, mb, db] = b.split('-').map(Number)
  return Math.round((Date.UTC(yb, mb - 1, db) - Date.UTC(ya, ma - 1, da)) / 86_400_000)
}

/** strptime(date, "%Y-%m-%d") accepts it. */
export function isIsoDate(date: string): boolean {
  if (!/^\d{4}-\d{1,2}-\d{1,2}$/.test(date)) return false
  const [y, mo, d] = date.split('-').map(Number)
  const t = new Date(Date.UTC(y, mo - 1, d))
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d
}

/** A zero-padded YYYY-MM-DD date that exists (isIsoDate also takes 2026-1-5, as strptime does). */
export function isPaddedIsoDate(date: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(date) && isIsoDate(date)
}

/**
 * The most dates a custom dashboard range may span, checked by the API and the page alike: as many
 * as the 365-day period shows (365 days ago to today).
 */
export const MAX_RANGE_DATES = 366

function ymd(y: number, mo: number, d: number): string {
  return `${String(y).padStart(4, '0')}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`
}
