// The remote MCP server: the same tools, names and descriptions as the Python stdio server in
// mcp-server/, so a client sees no difference between the two. Descriptions are the Python
// docstrings verbatim, because FastMCP sends those as each tool's description. The Python server's
// get_workout_details and get_workout_routes are not here: they read tables that only the Supabase
// schema has.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import {
  comparePeriods, getCoachingBrief, getDailySnapshot, getHealthSummary, getHrvTrend, getLongTermTrend, getMetricStats,
  getSleep, getWorkouts, queryMetric, searchRecords, type ToolContext,
} from './tools.ts'

// '1e999' would become Infinity, which JSON answers as null.
const fits = (v: string) => Number.isFinite(Number(v))
// An integer, or an integer string as FastMCP's lax pydantic validation accepts, so {"days": "14"}
// works here as it does there. Not z.coerce, which reads null and '' as 0, and no .transform(),
// because zod leaves the default of a transformed type out of the schema clients see: each tool
// call below converts with Number().
const int = () => z.union([z.number().int(), z.string().regex(/^\s*[-+]?\d+(\.0+)?\s*$/).refine(fits)])
// A number, or a numeric string as pydantic's lax float accepts; null means no threshold.
const threshold = () => z.union([z.number(), z.string().regex(/^\s*[-+]?(\d+(\.\d*)?|\.\d+)([eE][-+]?\d+)?\s*$/).refine(fits)]).nullable().default(null)
const numberOrNull = (v: number | string | null) => (v === null ? null : Number(v))

/**
 * Runs a tool. The SDK answers a thrown error with its message, which for a failed query is the
 * database's own text, and logs nothing: so log the error's class here, as `guarded` does for the
 * other routes, and throw one that says nothing.
 */
async function run(name: string, tool: () => Promise<Record<string, unknown>>) {
  try {
    const data = await tool()
    return { content: [{ type: 'text' as const, text: JSON.stringify(data) }], structuredContent: data }
  } catch (err) {
    console.error(`mcp ${name} failed`, { name: (err as Error)?.name, code: (err as { code?: string })?.code })
    throw new Error('Internal error')
  }
}

export function buildServer(ctx: ToolContext): McpServer {
  const server = new McpServer(
    { name: 'health4ai', version: '0.1.0' },
    {
      instructions: 'Query your Apple Health data — sleep, HRV, workouts, steps, and more.',
    },
  )
  const readOnly = { readOnlyHint: true, openWorldHint: false }

  server.registerTool('get_health_summary', {
    description:
      'Overview of key health metrics for the past N days.\n' +
      'Returns avg steps, avg sleep, avg HRV, avg resting HR, workout count.\n' +
      'Tier-aware: windows beyond RAW_CUTOFF_DAYS transparently merge in daily summaries for\n' +
      'steps/HRV/resting HR. Sleep and workouts are never compacted, so those stay raw-only.',
    inputSchema: { days: int().default(7) },
    annotations: readOnly,
  }, async ({ days }) => run('get_health_summary', () => getHealthSummary(ctx, Number(days))))

  server.registerTool('get_sleep', {
    description:
      'Sleep analysis for the past N days.\n' +
      'Returns per-night breakdown with stage durations (REM, Deep/Core, Light, Awake).\n' +
      'One source per night (see _sleep_stage_rows_by_night): Oura > Apple Watch > Whoop >\n' +
      'Garmin > Withings > whichever other source has the most stage records that night.\n' +
      "A night's date is the evening it began (sleep before noon belongs to the previous date),\n" +
      "so last night is yesterday's date; today's night is left out until it has happened.\n" +
      'A night is listed whole if it ended inside the window. Stage segments (each stage\'s start\n' +
      'and end) are listed for nights that ended in the last 7 days; older nights carry stage totals.\n' +
      'If the fetch reaches RAW_WINDOW_LIMIT, older nights are missing: covered_since gives the\n' +
      'oldest night listed, and avg_sleep_hours covers only the nights from then on.',
    inputSchema: { days: int().default(7) },
    annotations: readOnly,
  }, async ({ days }) => run('get_sleep', () => getSleep(ctx, Number(days))))

  server.registerTool('get_hrv_trend', {
    description:
      'HRV (SDNN) trend over the past N days.\n' +
      'Returns daily averages, 7-day rolling comparison, and trend direction.\n' +
      'Tier-aware: windows beyond 30 days transparently use daily summaries.',
    inputSchema: { days: int().default(30) },
    annotations: readOnly,
  }, async ({ days }) => run('get_hrv_trend', () => getHrvTrend(ctx, Number(days))))

  server.registerTool('query_metric', {
    description:
      'Time-series for any HealthKit metric type.\n' +
      "metric_type: e.g. 'HKQuantityTypeIdentifierStepCount', 'HKQuantityTypeIdentifierHeartRate'\n" +
      'Windows <= 30 days return raw samples; longer windows return daily aggregates\n' +
      '(raw samples beyond 30 days are summarized and no longer stored individually).\n\n' +
      "IMPORTANT: when count is 0 the response carries a 'data_status' block. Read it\n" +
      'before answering. A zero here is NOT evidence the user did nothing: iOS reports a\n' +
      'denied Health permission as an empty result, so an unshared metric and a genuinely\n' +
      "inactive day look identical. If data_status.status is 'never_recorded', tell the\n" +
      'user the metric is not being shared with health4ai rather than reporting a zero.',
    inputSchema: { metric_type: z.string(), days: int().default(7), limit: int().default(200) },
    annotations: readOnly,
  }, async ({ metric_type, days, limit }) => run('query_metric', () => queryMetric(ctx, metric_type, Number(days), Number(limit))))

  server.registerTool('get_workouts', {
    description:
      'Recent workouts with totals, HealthKit UUID, and recorded events when exported.\n' +
      'Event truncation is explicit; older exports have no event completeness information.',
    inputSchema: { days: int().default(30), limit: int().default(20) },
    annotations: readOnly,
  }, async ({ days, limit }) => run('get_workouts', () => getWorkouts(ctx, Number(days), Number(limit))))

  server.registerTool('get_daily_snapshot', {
    description:
      'Everything recorded for a specific date (YYYY-MM-DD). Defaults to today.\n' +
      'Returns steps, sleep, workouts, HRV, resting HR, active energy, and all other metrics.\n' +
      'Quantity-metric highlights are tier-aware: dates older than RAW_CUTOFF_DAYS fall back\n' +
      "to healthkit_daily_summaries once compaction has deleted that day's raw rows. Sleep and\n" +
      'workout fields stay raw-only (those types are never compacted, so full detail persists).',
    inputSchema: { date: z.string().default('') },
    annotations: readOnly,
  }, async ({ date }) => run('get_daily_snapshot', () => getDailySnapshot(ctx, date)))

  server.registerTool('get_long_term_trend', {
    description:
      'Long-term trend for any metric. Tier-aware: merges recent raw data (last 30 days,\n' +
      'aggregated to daily) with historical daily summaries, so the trend has no recency gap.\n' +
      'Best for multi-year / seasonal analysis.\n' +
      'metric_type examples: HKQuantityTypeIdentifierHeartRateVariabilitySDNN,\n' +
      '                      HKQuantityTypeIdentifierRestingHeartRate,\n' +
      '                      HKQuantityTypeIdentifierBodyMass,\n' +
      '                      HKQuantityTypeIdentifierStepCount\n' +
      'months: how many months of history to return (default 24)',
    inputSchema: { metric_type: z.string(), months: int().default(24) },
    annotations: readOnly,
  }, async ({ metric_type, months }) => run('get_long_term_trend', () => getLongTermTrend(ctx, metric_type, Number(months))))

  server.registerTool('get_coaching_brief', {
    description:
      'Pre-session coaching brief — combines recent trends across all key metrics.\n' +
      'Returns a structured summary optimized for performance coaching context:\n' +
      'recovery status, sleep quality, training load, and fitness trajectory.\n' +
      'Call this at the start of every coaching session.',
    inputSchema: {},
    annotations: readOnly,
  }, async () => run('get_coaching_brief', () => getCoachingBrief(ctx)))

  server.registerTool('search_records', {
    description:
      'Find days where a health metric crossed a threshold.\n' +
      'For cumulative metrics (steps, calories) filters on daily total.\n' +
      'For rate metrics (HRV, heart rate) filters on daily average.',
    inputSchema: {
      metric_type: z.string(), days: int().default(90), min_value: threshold(),
      max_value: threshold(), limit: int().default(100),
    },
    annotations: readOnly,
  }, async ({ metric_type, days, min_value, max_value, limit }) =>
    run('search_records', () => searchRecords(ctx, metric_type, Number(days), numberOrNull(min_value), numberOrNull(max_value), Number(limit))))

  server.registerTool('get_metric_stats', {
    description:
      'Personal baseline statistics for any health metric.\n' +
      'Returns min, max, mean, std dev, and percentile distribution (p10-p90).\n' +
      '\n' +
      "Use to answer: 'Is today's reading good or bad for me personally?'\n" +
      "Pair with get_daily_snapshot to compare today's value against your baseline.\n" +
      '\n' +
      "The 'thresholds' field translates percentiles into plain English:\n" +
      '  good_day_above = your 75th percentile (a genuinely above-average day)\n' +
      '  poor_day_below = your 25th percentile (a below-average day worth noting)\n' +
      '\n' +
      "IMPORTANT: a data_points of 0 returns a 'data_status' block. Read it before saying\n" +
      'the user has no data — for metrics like steps or heart rate, an empty result usually\n' +
      'means the type is not shared with health4ai, not that nothing was recorded.',
    inputSchema: { metric_type: z.string(), days: int().default(90) },
    annotations: readOnly,
  }, async ({ metric_type, days }) => run('get_metric_stats', () => getMetricStats(ctx, metric_type, Number(days))))

  server.registerTool('compare_periods', {
    description:
      'Compare a health metric between two date ranges. Dates: YYYY-MM-DD.',
    inputSchema: {
      metric_type: z.string(), period_a_start: z.string(), period_a_end: z.string(), period_b_start: z.string(),
      period_b_end: z.string(), label_a: z.string().default('Period A'), label_b: z.string().default('Period B'),
    },
    annotations: readOnly,
  }, async (a) => run('compare_periods', () => comparePeriods(
    ctx, a.metric_type, a.period_a_start, a.period_a_end, a.period_b_start, a.period_b_end, a.label_a, a.label_b)))

  return server
}
