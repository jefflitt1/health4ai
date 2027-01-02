-- Apple Watch device names carry a no-break space (U+00A0, chr(160)) between "Apple" and
-- "Watch", so 016's `source_device ILIKE '%Apple Watch%'` never matched them and Watch-only
-- nights were missing from public.v_healthkit_sleep_nightly and
-- public.healthkit_sleep_for_night(uuid, date).
--
-- Only change from 016_sleep_noon_cutoff.sql: Apple Watch matching (filter and priority CASE)
-- reads chr(160) as a plain space. The stored source_device is still returned unchanged.
-- The user/type/time predicates are untouched, so they stay index-usable.
--
-- Rollback: re-apply 016_sleep_noon_cutoff.sql.

CREATE OR REPLACE VIEW public.v_healthkit_sleep_nightly AS
 WITH candidates AS (
         SELECT m.id,
            m.user_id,
            date_trunc('day'::text, (m.started_at AT TIME ZONE 'America/New_York'::text) - '12:00:00'::interval)::date AS night_date,
            m.source_device,
                CASE
                    WHEN m.source_device ~~* '%Oura%'::text THEN 1
                    WHEN replace(m.source_device, chr(160), ' ') ~~* '%Apple Watch%'::text THEN 2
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
            AND (m.source_device ~~* '%Oura%'::text OR replace(m.source_device, chr(160), ' ') ~~* '%Apple Watch%'::text)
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
        WHEN replace(m.source_device, chr(160), ' ') ILIKE '%Apple Watch%' THEN 2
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
      AND (m.source_device ILIKE '%Oura%' OR replace(m.source_device, chr(160), ' ') ILIKE '%Apple Watch%')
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
