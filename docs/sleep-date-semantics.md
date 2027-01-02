# Sleep dates in MCP and SQL

Updated for migration `016_sleep_noon_cutoff.sql` (applied to the live database 2027-01-02) and
`017_sleep_watch_nbsp.sql` (**pending: not yet applied to the live database**).

## Apple Watch names (migration 017, pending)
Apple Watch device names carry a no-break space (U+00A0) between "Apple" and "Watch". Until
migration 017 is applied, both SQL objects fail to match them, so Watch-only nights are missing.
017 reads U+00A0 as a plain space when matching and returns `sleep_source` unchanged. MCP source
ranking and `source_filter` do the same.

## Night boundary
`get_sleep`, `get_coaching_brief`, and (after migration 016) both `v_healthkit_sleep_nightly`
and `healthkit_sleep_for_night(uuid, date)` group sleep from **local noon (12:00) to the next
local noon**. The date names the evening the night began. Noon local time never falls in a DST
gap (spring forward) or repeated hour (fall back), so every boundary converts to one UTC instant.

A night dated today is excluded by MCP until the next local date, avoiding presenting an
afternoon nap as tonight's completed sleep. Morning naps can still belong to the preceding night.
This is a calendar grouping, not sleep-session detection. A single segment crossing noon counts
whole on the night it started (by `started_at`); a multi-segment session crossing noon spans two
`night_date` values.

The coaching brief includes only nights that ended in its rolling seven-day window. Its activity
figures cover seven complete local calendar days through yesterday, averaging days with observed
data. Missing days are not zeros.

## Overlap resolution and source selection (migration 016)
Migration 016 updates both SQL objects to match `_without_overlaps` and
`_sleep_stage_rows_by_night` in `mcp-server/health4ai/tools.py`:
- Awake rows (`value = 2.0`) are included during overlap resolution and subtracted from longer
  sleep blocks that contain them, so awake time is not counted as sleep.
- Overlapping segments from the same device are resolved shortest-row-wins (tie-broken by
  `started_at`, then row `id`), so every minute belongs to at most one stage.
- One device is chosen per `(user_id, night_date)` from devices that still have at least one
  non-empty sleep stage (`3.0`, `4.0`, `5.0`) after awake subtraction, ordered by
  `source_priority` (`Oura` = 1, `Apple Watch` = 2), raw stage row count descending, then
  `source_device COLLATE "C"` ascending (matching Python code-point ordering). Two equal-priority
  devices are never summed together.
- Zero- or negative-duration rows (`ended_at <= started_at`) are ignored.

## Remaining differences between SQL and MCP
- **Timezone:** SQL uses fixed `America/New_York`; MCP uses `HEALTH4AI_TZ`.
- **Supported devices:** SQL filters to `Oura` and `Apple Watch` only; MCP also ranks `Whoop`,
  `Garmin`, `Withings`, and any other source with the most stage records.
- **Stage breakdown:** SQL exposes `sleep_hours`, `deep_minutes`, `rem_minutes`, `segment_count`,
  and `sleep_source`; MCP also returns `core` minutes and individual segment timestamps.
- **Rounding:** MCP `get_sleep` rounds each segment to `0.1` minute before summing, while SQL
  sums exact durations and rounds the total (`sleep_hours` to `0.01`, stage minutes to `0.1`).
  Both outputs are kept; multi-segment nights can differ slightly within rounding tolerance.
- **Access:** SQL grants remain `service_role` only (`anon` and `authenticated` are revoked on
  the view by migration `009`, and on the function by migration `016`). The existing
  `hermes_worker` `SELECT` grant on the view from migration `015` is preserved by
  `CREATE OR REPLACE VIEW`.
- **Self-hosted databases:** until migration 016 is applied, `v_healthkit_sleep_nightly` and
  `healthkit_sleep_for_night` keep migration 014/015's `06:00 America/New_York` cutoff and
  additive overlap behavior.
