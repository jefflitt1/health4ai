-- Parity test: public.healthkit_sleep_for_night(user, night) == v_healthkit_sleep_nightly row.
-- LOCAL jgle-test-db ONLY. Run via supabase/tests/run_sleep_for_night_parity.sh, which rewrites
-- public.* names in migration 016 into the scratch schema and strips its role grants.
DROP SCHEMA IF EXISTS h4ai_parity CASCADE;
CREATE SCHEMA h4ai_parity;
SET search_path = h4ai_parity, pg_temp;

CREATE TABLE healthkit_metrics (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL, metric_type text NOT NULL, value float8, unit text,
  source_device text, started_at timestamptz NOT NULL, ended_at timestamptz,
  metadata jsonb, synced_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON healthkit_metrics (user_id, metric_type, started_at DESC);

-- @@MIGRATION016@@ (the runner splices migration 016 view + function here)

-- Synthetic data using clearly made-up 2099 dates. local(x) = wall-clock time in America/New_York.
CREATE FUNCTION local(t text) RETURNS timestamptz LANGUAGE sql IMMUTABLE AS
  $$ SELECT t::timestamp AT TIME ZONE 'America/New_York' $$;

INSERT INTO healthkit_metrics (user_id, metric_type, value, source_device, started_at, ended_at)
SELECT '00000000-0000-0000-0000-00000000000a'::uuid,
       'HKCategoryTypeIdentifierSleepAnalysis',
       (ARRAY[3,4,5,0,3,4,5,2,1,5,6])[1 + (n % 11)],
       CASE (d % 3)
         WHEN 0 THEN CASE WHEN n % 2 = 0 THEN 'Oura' ELSE 'Apple Watch' END
         WHEN 1 THEN 'Synthetic Apple Watch'
         ELSE 'Oura Ring' END,
       s, CASE WHEN n % 11 = 10 THEN NULL ELSE s + ((10 + n % 50) || ' minutes')::interval END
FROM (SELECT n, d, s FROM (
        SELECT n, (n / 39) AS d, '2099-03-05 00:00'::timestamp AT TIME ZONE 'America/New_York' + (n * 37 || ' minutes')::interval AS s
        FROM generate_series(0, 360) n
        UNION ALL
        SELECT n, (n / 39) AS d, '2099-10-29 00:00'::timestamp AT TIME ZONE 'America/New_York' + (n * 37 || ' minutes')::interval AS s
        FROM generate_series(0, 360) n) x) y;

-- User C: watch-only cadence alternating between two Apple Watch device names (non-overlapping).
INSERT INTO healthkit_metrics (user_id, metric_type, value, source_device, started_at, ended_at)
SELECT '00000000-0000-0000-0000-00000000000c'::uuid, 'HKCategoryTypeIdentifierSleepAnalysis',
       (ARRAY[3,4,5,0,2,3])[1 + (n % 6)],
       CASE WHEN n % 2 = 0 THEN 'Apple Watch A' ELSE 'Apple Watch B' END,
       s, s + interval '25 minutes'
FROM (SELECT '2099-03-05 00:00'::timestamp AT TIME ZONE 'America/New_York' + (n * 61 || ' minutes')::interval AS s, n FROM generate_series(0, 200) n
      UNION ALL
      SELECT '2099-10-29 00:00'::timestamp AT TIME ZONE 'America/New_York' + (n * 61 || ' minutes')::interval, n FROM generate_series(0, 200) n) z;

-- Explicit overlapping Apple Watches on isolated user D (no bulk rows) for exact fixed total check.
INSERT INTO healthkit_metrics (user_id, metric_type, value, source_device, started_at, ended_at) VALUES
  ('00000000-0000-0000-0000-00000000000d', 'HKCategoryTypeIdentifierSleepAnalysis', 3.0, 'Apple Watch A', local('2099-03-08 00:00'), local('2099-03-08 02:00')),
  ('00000000-0000-0000-0000-00000000000d', 'HKCategoryTypeIdentifierSleepAnalysis', 3.0, 'Apple Watch B', local('2099-03-08 00:30'), local('2099-03-08 01:30')),
  ('00000000-0000-0000-0000-00000000000d', 'HKCategoryTypeIdentifierSleepAnalysis', 4.0, 'Apple Watch B', local('2099-03-08 01:30'), local('2099-03-08 02:30'));

-- Explicit 11:59:59 vs 12:00:00 noon boundary + spring/fall DST + awake (shorter than core) rows.
INSERT INTO healthkit_metrics (user_id, metric_type, value, source_device, started_at, ended_at)
SELECT u, 'HKCategoryTypeIdentifierSleepAnalysis', v, src, st, en
FROM (VALUES
  -- 12:00:00 local starts the NEW night; 11:59:59 belongs to the previous one
  ('00000000-0000-0000-0000-00000000000a'::uuid, 4.0, 'Oura',        local('2099-03-08 12:00:00'), local('2099-03-08 12:30:00')),
  ('00000000-0000-0000-0000-00000000000a'::uuid, 5.0, 'Oura',        local('2099-03-08 11:59:59'), local('2099-03-08 12:29:59')),
  ('00000000-0000-0000-0000-00000000000a'::uuid, 3.0, 'Apple Watch', local('2099-03-09 12:00:00'), local('2099-03-09 12:30:00')),
  ('00000000-0000-0000-0000-00000000000a'::uuid, 3.0, 'Apple Watch', local('2099-03-09 11:59:59'), local('2099-03-09 12:29:59')),
  ('00000000-0000-0000-0000-00000000000a'::uuid, 4.0, 'Oura',        local('2099-11-01 12:00:00'), local('2099-11-01 12:30:00')),
  ('00000000-0000-0000-0000-00000000000a'::uuid, 5.0, 'Oura',        local('2099-11-01 11:59:59'), local('2099-11-01 12:29:59')),
  ('00000000-0000-0000-0000-00000000000a'::uuid, 5.0, 'Oura',        local('2099-11-02 12:00:00'), local('2099-11-02 12:30:00')),
  -- spring-forward DST 2099-03-08: instants straddling the 02:00 -> 03:00 gap
  ('00000000-0000-0000-0000-00000000000a'::uuid, 5.0, 'Apple Watch', '2099-03-08 06:59:00+00'::timestamptz, '2099-03-08 07:29:00+00'::timestamptz),
  ('00000000-0000-0000-0000-00000000000a'::uuid, 5.0, 'Apple Watch', '2099-03-08 07:01:00+00'::timestamptz, '2099-03-08 07:31:00+00'::timestamptz),
  -- fall-back repeated hour 01:00-02:00 on 2099-11-01: EDT then EST
  ('00000000-0000-0000-0000-00000000000a'::uuid, 4.0, 'Oura',        '2099-11-01 05:30:00+00'::timestamptz, '2099-11-01 06:00:00+00'::timestamptz),
  ('00000000-0000-0000-0000-00000000000a'::uuid, 3.0, 'Oura',        '2099-11-01 06:30:00+00'::timestamptz, '2099-11-01 07:00:00+00'::timestamptz),
  -- user B: watch-only, awake (10 min, SHORTER) inside core (40 min, LONGER) so awake is subtracted
  ('00000000-0000-0000-0000-00000000000b'::uuid, 3.0, 'Apple Watch', local('2099-03-08 23:00'), local('2099-03-08 23:40')),
  ('00000000-0000-0000-0000-00000000000b'::uuid, 2.0, 'Apple Watch', local('2099-03-08 23:10'), local('2099-03-08 23:20')),
  ('00000000-0000-0000-0000-00000000000b'::uuid, 0.0, 'Oura',        local('2099-03-08 23:10'), local('2099-03-08 23:40')),
  ('00000000-0000-0000-0000-00000000000b'::uuid, 5.0, 'Fitbit',      local('2099-03-08 23:20'), local('2099-03-08 23:50')),
  ('00000000-0000-0000-0000-00000000000b'::uuid, 5.0, 'Oura',        local('2099-10-31 22:00'), local('2099-10-31 22:30')),
  ('00000000-0000-0000-0000-00000000000b'::uuid, 4.0, 'Oura',        local('2099-11-01 01:30'), local('2099-11-01 02:00')),
  ('00000000-0000-0000-0000-00000000000b'::uuid, 4.0, 'Oura',        '2099-11-01 06:15:00+00'::timestamptz, '2099-11-01 06:45:00+00'::timestamptz)
) t(u, v, src, st, en);

INSERT INTO healthkit_metrics (user_id, metric_type, value, source_device, started_at, ended_at) VALUES
  ('00000000-0000-0000-0000-00000000000b', 'HKCategoryTypeIdentifierSleepAnalysis', 4.0, 'Oura', local('2099-11-05 01:00'), NULL),
  ('00000000-0000-0000-0000-00000000000b', 'HKQuantityTypeIdentifierHeartRate', 4.0, 'Oura', local('2099-11-05 02:00'), local('2099-11-05 02:30'));
ANALYZE healthkit_metrics;

CREATE TEMP TABLE keys AS
  SELECT u AS user_id, d::date AS night_date
  FROM unnest(ARRAY['00000000-0000-0000-0000-00000000000a','00000000-0000-0000-0000-00000000000b','00000000-0000-0000-0000-00000000000c','00000000-0000-0000-0000-00000000000d']::uuid[]) u,
       (SELECT generate_series('2099-03-01'::date, '2099-03-20'::date, interval '1 day') UNION ALL SELECT generate_series('2099-10-25'::date, '2099-11-10'::date, interval '1 day')) g(d);

CREATE TEMP TABLE via_view AS
  SELECT k.user_id, k.night_date, v.sleep_hours, v.deep_minutes, v.rem_minutes, v.sleep_source
  FROM keys k LEFT JOIN v_healthkit_sleep_nightly v USING (user_id, night_date);
CREATE TEMP TABLE via_fn AS
  SELECT k.user_id, k.night_date, f.sleep_hours, f.deep_minutes, f.rem_minutes, f.sleep_source
  FROM keys k LEFT JOIN LATERAL healthkit_sleep_for_night(k.user_id, k.night_date) f ON true;

DO $$
DECLARE nonempty int; bad int; n_oura int; n_watch int; dups int;
        b_h numeric; b_src text; c_h numeric; c_d numeric; c_src text;
BEGIN
  SELECT count(*) INTO nonempty FROM via_view WHERE sleep_hours IS NOT NULL;
  SELECT count(*) INTO n_oura FROM via_view WHERE sleep_source ILIKE '%Oura%';
  SELECT count(*) INTO n_watch FROM via_view WHERE sleep_source ILIKE '%Watch%';
  SELECT count(*) INTO bad FROM ((SELECT * FROM via_view EXCEPT SELECT * FROM via_fn) UNION ALL (SELECT * FROM via_fn EXCEPT SELECT * FROM via_view)) z;
  SELECT count(*) INTO dups FROM (SELECT user_id, night_date FROM v_healthkit_sleep_nightly GROUP BY 1, 2 HAVING count(*) > 1) d;
  IF dups <> 0 THEN RAISE EXCEPTION 'DUPLICATE NIGHTS: % (user,night) pairs had >1 row', dups; END IF;
  IF nonempty < 20 OR n_oura = 0 OR n_watch = 0 THEN RAISE EXCEPTION 'VACUOUS: nonempty=%, oura=%, watch=%', nonempty, n_oura, n_watch; END IF;
  IF bad <> 0 THEN RAISE EXCEPTION 'PARITY FAIL: % differing (user,night) rows', bad; END IF;
  -- Fixed total check: user B 2099-03-08 has 40m core minus 10m awake = 0.50h (Apple Watch).
  SELECT sleep_hours, sleep_source INTO b_h, b_src FROM healthkit_sleep_for_night('00000000-0000-0000-0000-00000000000b', '2099-03-08');
  IF b_h <> 0.50 OR b_src <> 'Apple Watch' THEN RAISE EXCEPTION 'FIXED TOTAL FAIL user B 2099-03-08: got % / %', b_h, b_src; END IF;
  -- Fixed total check: isolated user D 2099-03-07 Watch B (2 stage rows) beats Watch A (1 row): 2.00h, 60.0m deep.
  SELECT sleep_hours, deep_minutes, sleep_source INTO c_h, c_d, c_src FROM healthkit_sleep_for_night('00000000-0000-0000-0000-00000000000d', '2099-03-07');
  IF c_h <> 2.00 OR c_d <> 60.0 OR c_src <> 'Apple Watch B' THEN RAISE EXCEPTION 'FIXED TOTAL FAIL user D 2099-03-07: got % / % / %', c_h, c_d, c_src; END IF;
  IF EXISTS (SELECT 1 FROM healthkit_sleep_for_night('00000000-0000-0000-0000-00000000000a', '2095-01-01')) THEN
    RAISE EXCEPTION 'empty night returned a row'; END IF;
  RAISE NOTICE 'PASS: function == view (016 noon + overlaps); nonempty=% oura=% watch=% dups=0 diff=0', nonempty, n_oura, n_watch;
END $$;

DROP SCHEMA h4ai_parity CASCADE;
