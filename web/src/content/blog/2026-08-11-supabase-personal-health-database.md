---
title: "Supabase as a Personal Health Database: Why It Works"
description: "Why Postgres is the right choice for HealthKit data, how much Apple Watch data Supabase's free tier holds, schema overview, and RLS for privacy."
pubDate: 2026-08-11
slug: "supabase-personal-health-database"
tags: ["supabase", "postgres", "healthkit", "apple-health", "schema", "rls", "personal-database"]
draft: false
---

The choice of database backend for HealthKit data deserves more consideration than it usually gets. Health data is time-series, has specific query patterns (recent data accessed frequently, historical data occasionally), and benefits from predictable schema. Postgres is the right tool for this. Supabase makes Postgres trivially accessible. Here's why the combination works and what you need to know about the schema.

## Why Postgres (Not a Time-Series Database)

Time-series databases (InfluxDB, TimescaleDB, QuestDB) seem like the obvious choice for sensor data. They're optimized for time-ordered inserts and time-window queries. But for personal health data, the advantages don't justify the operational complexity:

**Query patterns are mixed.** You do time-window queries ("HRV for the last 30 days") but also aggregations ("monthly averages over 2 years"), joins across metric types, and arbitrary filtering ("all days where sleep was under 6 hours"). Postgres handles all of these well. Dedicated time-series DBs are optimized for the first pattern and require more work for the others.

**Volume is manageable.** Even 5 years of Apple Watch data is a few million rows — well within Postgres's performance sweet spot with basic indexing. You're not operating at the scale where a time-series DB's ingest optimization matters.

**LLM tool integration is easier.** MCP servers and most AI integration tooling assumes a standard Postgres connection. SQL is the lingua franca. Building tool functions over Postgres is straightforward; building them over InfluxDB's Flux query language is not.

**Supabase's ecosystem.** Auth, storage, edge functions, Row Level Security, the dashboard, the MCP ecosystem — all of this is built for Postgres. You get a richer operational environment.

## Supabase Free Tier: What You Get

The Supabase free tier includes:

- 500 MB database storage
- Unlimited API requests
- 2 projects
- 7-day log retention
- Authentication (health4ai signs in with it)
- Dashboard and SQL editor

500 MB holds about a year of Apple Watch data. On the maintainer's own project, each row in `healthkit_metrics` costs about 2.9 KB with its indexes, so a free project holds roughly 170,000 rows. That is why health4ai imports only the last year by default.

Importing everything needs a paid project. Supabase Pro is $25/month and includes 8 GB. An earlier version of this post said the free tier was enough for years of data. That was wrong.

## The Schema

health4ai stores health data in two main tables. The definitions below are simplified. To set up a project, run the real [schema.sql](/schema.sql).

### healthkit_metrics

Stores individual readings, with steps, distance, energy and similar activity as merged hourly totals:

```sql
CREATE TABLE healthkit_metrics (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id     UUID NOT NULL,
    metric_type TEXT NOT NULL,     -- HKQuantityTypeIdentifierStepCount, etc.
    value       DOUBLE PRECISION,
    unit        TEXT,
    started_at  TIMESTAMPTZ NOT NULL,
    ended_at    TIMESTAMPTZ,
    source_device TEXT NOT NULL DEFAULT '',
    metadata    JSONB,
    UNIQUE (user_id, metric_type, source_device, started_at)
);

CREATE INDEX ON healthkit_metrics (user_id, metric_type, started_at DESC);
```

The composite index on `(user_id, metric_type, started_at DESC)` covers the primary query pattern: "give me all HRV samples for this user in the last 30 days." Most MCP tool queries hit this index.

### healthkit_daily_summaries

Pre-aggregated daily data for historical queries:

```sql
CREATE TABLE healthkit_daily_summaries (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id      UUID NOT NULL,
    metric_type  TEXT NOT NULL,
    summary_date DATE NOT NULL,
    avg_value    DOUBLE PRECISION,
    min_value    DOUBLE PRECISION,
    max_value    DOUBLE PRECISION,
    sum_value    DOUBLE PRECISION,
    sample_count INTEGER,
    unit         TEXT NOT NULL DEFAULT '',
    UNIQUE (user_id, metric_type, summary_date, unit)
);

CREATE INDEX ON healthkit_daily_summaries (user_id, summary_date DESC);
```

This table is optional. For days older than 30 days, the MCP server uses a summary row where one exists and calculates the day from `healthkit_metrics` where it does not. A new project starts with no summary rows. health4ai doesn't delete old readings on a schedule. The schema does include a manual summarize function that deletes the readings it summarizes, so don't run it if you want to keep them.

## Row Level Security

The real `schema.sql` turns on Row Level Security for you. A signed-in user can read and delete only their own rows, and can't add or change rows directly. New data goes through an Edge Function, which checks the signed-in user's token and writes only under that user's ID. Leave it on, even if you are the only user.

## Querying from the Dashboard

The Supabase SQL Editor gives you a direct query interface. Some useful queries:

**Check your metric types:**
```sql
SELECT metric_type, COUNT(*) 
FROM healthkit_metrics 
GROUP BY metric_type 
ORDER BY COUNT(*) DESC;
```

**Recent HRV samples:**
```sql
SELECT value, started_at, source_device
FROM healthkit_metrics
WHERE metric_type = 'HKQuantityTypeIdentifierHeartRateVariabilitySDNN'
  AND started_at >= NOW() - INTERVAL '7 days'
ORDER BY started_at DESC;
```

**Average daily steps by month:**
```sql
WITH daily AS (
  SELECT (started_at AT TIME ZONE 'America/New_York')::date AS day, SUM(value) AS steps
  FROM healthkit_metrics
  WHERE metric_type = 'HKQuantityTypeIdentifierStepCount'
  GROUP BY 1
)
SELECT DATE_TRUNC('month', day)::date AS month,
       ROUND(AVG(steps)) AS avg_daily_steps
FROM daily
GROUP BY 1
ORDER BY 1 DESC;
```

Replace `America/New_York` with your own time zone.

## Connection String Details

The iOS app does not use a connection string. It takes your Project URL and anon key, and you sign in as a user you created in Supabase.

The MCP server does need one, as `DATABASE_URL` in its `.env`. Use the **transaction pooler** string (port 6543) from your project's database connection settings, with your database password.

---

health4ai: free on the App Store.  
[Download on the App Store →](https://apps.apple.com/app/health4ai/id6783074944)
