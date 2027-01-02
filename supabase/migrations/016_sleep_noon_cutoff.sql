-- Update nightly sleep calculations in both public.v_healthkit_sleep_nightly and
-- public.healthkit_sleep_for_night(uuid, date) to match mcp-server/health4ai/tools.py:
--   1. Night boundary: 12:00 (noon) America/New_York (replaces 06:00). Noon local time
--      never falls in a DST gap or repeated hour, so both bounds convert unambiguously
--      to a single UTC instant.
--   2. Overlap resolution (_without_overlaps): include Awake (value 2.0) alongside sleep
--      stages (3.0 Core, 4.0 Deep, 5.0 REM). Within each (user_id, night_date, source_device),
--      order rows by duration ASC, started_at ASC, id ASC; subtract all shorter/earlier
--      rows via tstzmultirange window aggregation so every minute belongs to at most one
--      stage and Awake spans inside a longer sleep block are excluded.
--   3. Single device per night (_sleep_stage_rows_by_night): only consider devices that
--      retain at least one non-empty stage piece (3.0/4.0/5.0) after awake subtraction,
--      then pick ONE device ordered by source_priority ASC (Oura=1, Apple Watch=2),
--      raw stage_count DESC, source_device ASC.
--
-- Remaining intentional differences vs MCP get_sleep (documented in docs/sleep-date-semantics.md):
--   - SQL uses fixed America/New_York; MCP uses HEALTH4AI_TZ.
--   - SQL filters to Oura and Apple Watch only; MCP also supports Whoop/Garmin/Withings/other.
--   - SQL grants stay service_role only (no anon/authenticated access).
--
-- Performance note: a full read of v_healthkit_sleep_nightly can be slow on large tables;
-- healthkit_sleep_for_night(uuid, date) is the fast indexed single-night path.
--
-- Rollback: re-apply 014_healthkit_sleep_for_night.sql and
-- 015_sleep_nightly_view_live_definition.sql.

CREATE OR REPLACE VIEW public.v_healthkit_sleep_nightly AS
 WITH candidates AS (
         SELECT m.id,
            m.user_id,
            date_trunc('day'::text, (m.started_at AT TIME ZONE 'America/New_York'::text) - '12:00:00'::interval)::date AS night_date,
            m.source_device,
                CASE
                    WHEN m.source_device ~~* '%Oura%'::text THEN 1
                    WHEN m.source_device ~~* '%Apple Watch%'::text THEN 2
                    ELSE 9
                END AS source_priority,
            m.value,
            m.started_at,
            m.ended_at
           FROM public.healthkit_metrics m
          WHERE m.metric_type = 'HKCategoryTypeIdentifierSleepAnalysis'::text
            AND (m.value = ANY (ARRAY[2.0, 3.0, 4.0, 5.0]))
            AND m.ended_at IS NOT NULL
            AND m.ended_at > m.started_at
            AND (m.source_device ~~* '%Oura%'::text OR m.source_device ~~* '%Apple Watch%'::text)
        ), device_counts AS (
         SELECT candidates.user_id,
            candidates.night_date,
            candidates.source_device,
            candidates.source_priority,
            count(*) FILTER (WHERE candidates.value = ANY (ARRAY[3.0, 4.0, 5.0])) AS stage_count
           FROM candidates
          GROUP BY candidates.user_id, candidates.night_date, candidates.source_device, candidates.source_priority
        ), resolved AS (
         SELECT c.user_id,
            c.night_date,
            c.source_device,
            c.source_priority,
            c.value,
            (tstzmultirange(tstzrange(c.started_at, c.ended_at)) - COALESCE(
                range_agg(tstzrange(c.started_at, c.ended_at)) OVER (
                    PARTITION BY c.user_id, c.night_date, c.source_device
                    ORDER BY (c.ended_at - c.started_at), c.started_at, c.id
                    ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
                ),
                '{}'::tstzmultirange
            )) AS remaining
           FROM candidates c
        ), pieces AS (
         SELECT r.user_id,
            r.night_date,
            r.source_device,
            r.source_priority,
            r.value,
            unnest(r.remaining) AS seg
           FROM resolved r
          WHERE r.value = ANY (ARRAY[3.0, 4.0, 5.0])
            AND NOT isempty(r.remaining)
        ), winning_device AS (
         SELECT DISTINCT ON (p.user_id, p.night_date)
            p.user_id,
            p.night_date,
            p.source_device
           FROM pieces p
             JOIN device_counts dc
               ON dc.user_id = p.user_id
              AND dc.night_date = p.night_date
              AND dc.source_device = p.source_device
          ORDER BY p.user_id, p.night_date, p.source_priority, dc.stage_count DESC, p.source_device COLLATE "C"
        )
 SELECT p.user_id,
    p.night_date,
    round(sum(EXTRACT(epoch FROM upper(p.seg) - lower(p.seg)) / 3600.0), 2) AS sleep_hours,
    round(sum(
        CASE
            WHEN p.value = 4.0::double precision THEN EXTRACT(epoch FROM upper(p.seg) - lower(p.seg)) / 60.0
            ELSE 0::numeric
        END), 1) AS deep_minutes,
    round(sum(
        CASE
            WHEN p.value = 5.0::double precision THEN EXTRACT(epoch FROM upper(p.seg) - lower(p.seg)) / 60.0
            ELSE 0::numeric
        END), 1) AS rem_minutes,
    count(*) AS segment_count,
    p.source_device AS sleep_source
   FROM pieces p
     JOIN winning_device w
       ON w.user_id = p.user_id
      AND w.night_date = p.night_date
      AND w.source_device = p.source_device
  GROUP BY p.user_id, p.night_date, p.source_device;

GRANT SELECT ON public.v_healthkit_sleep_nightly TO service_role;

CREATE OR REPLACE FUNCTION public.healthkit_sleep_for_night(p_user_id uuid, p_night_date date)
RETURNS TABLE(sleep_hours numeric, deep_minutes numeric, rem_minutes numeric, sleep_source text)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
  WITH candidates AS (
    SELECT m.id,
      m.source_device,
      CASE
        WHEN m.source_device ILIKE '%Oura%' THEN 1
        WHEN m.source_device ILIKE '%Apple Watch%' THEN 2
        ELSE 9
      END AS source_priority,
      m.value, m.started_at, m.ended_at
    FROM public.healthkit_metrics m
    WHERE m.metric_type = 'HKCategoryTypeIdentifierSleepAnalysis'
      AND m.user_id = p_user_id
      AND m.started_at >= (p_night_date + time '12:00') AT TIME ZONE 'America/New_York'
      AND m.started_at <  ((p_night_date + 1) + time '12:00') AT TIME ZONE 'America/New_York'
      AND m.value IN (2.0, 3.0, 4.0, 5.0)
      AND m.ended_at IS NOT NULL
      AND m.ended_at > m.started_at
      AND (m.source_device ILIKE '%Oura%' OR m.source_device ILIKE '%Apple Watch%')
  ), device_counts AS (
    SELECT source_device, source_priority,
      count(*) FILTER (WHERE value IN (3.0, 4.0, 5.0)) AS stage_count
    FROM candidates
    GROUP BY source_device, source_priority
  ), resolved AS (
    SELECT c.source_device, c.source_priority, c.value,
      (tstzmultirange(tstzrange(c.started_at, c.ended_at)) - COALESCE(
        range_agg(tstzrange(c.started_at, c.ended_at)) OVER (
          PARTITION BY c.source_device
          ORDER BY (c.ended_at - c.started_at), c.started_at, c.id
          ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
        ),
        '{}'::tstzmultirange
      )) AS remaining
    FROM candidates c
  ), pieces AS (
    SELECT r.source_device, r.source_priority, r.value, unnest(r.remaining) AS seg
    FROM resolved r
    WHERE r.value IN (3.0, 4.0, 5.0)
      AND NOT isempty(r.remaining)
  ), winning_device AS (
    SELECT p.source_device
    FROM pieces p
    JOIN device_counts dc ON dc.source_device = p.source_device
    GROUP BY p.source_device, p.source_priority, dc.stage_count
    ORDER BY p.source_priority, dc.stage_count DESC, p.source_device COLLATE "C"
    LIMIT 1
  )
  SELECT
    round(sum(extract(epoch FROM upper(p.seg) - lower(p.seg)) / 3600.0), 2),
    round(sum(CASE WHEN p.value = 4.0 THEN extract(epoch FROM upper(p.seg) - lower(p.seg)) / 60.0 ELSE 0 END), 1),
    round(sum(CASE WHEN p.value = 5.0 THEN extract(epoch FROM upper(p.seg) - lower(p.seg)) / 60.0 ELSE 0 END), 1),
    p.source_device
  FROM pieces p
  JOIN winning_device w ON w.source_device = p.source_device
  GROUP BY p.source_device;
$$;

REVOKE ALL ON FUNCTION public.healthkit_sleep_for_night(uuid, date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.healthkit_sleep_for_night(uuid, date) TO service_role;
