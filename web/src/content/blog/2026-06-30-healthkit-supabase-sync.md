---
title: "HealthKit → Supabase: How Background Sync Works on iOS"
description: "Why iOS background sync is hard, why BGProcessingTask fails, how HKObserverQuery helps, and what iOS still controls."
pubDate: 2026-06-23
slug: "healthkit-supabase-sync"
tags: ["healthkit", "supabase", "background-sync", "ios", "postgres", "mcp"]
draft: false
---

Getting HealthKit data syncing reliably to a remote database is harder than it looks. iOS has a set of background execution mechanisms, and the wrong one will give you data that's hours or days stale. The right one lets HealthKit wake your app when new data arrives, although iOS still decides the exact timing.

Here's the technical difference, why most solutions use the wrong approach, and what the correct architecture looks like.

## Why Background Sync Is Hard on iOS

iOS aggressively limits what apps can do in the background. This is by design — unbounded background execution would destroy battery life. Apple provides a set of controlled mechanisms, each with different constraints:

**`BGProcessingTask`** — Intended for maintenance work like database cleanup or large uploads. iOS schedules these opportunistically, typically when the device is charging and idle. In practice, you might get one invocation per day, or none. You have no control over when it runs.

**`BGAppRefreshTask`** — Short-lived background execution (30 seconds) for fetching content. iOS throttles these based on how often the user opens the app. Low-usage apps get very few invocations.

**`HKObserverQuery`** — A HealthKit-specific mechanism where HealthKit itself delivers a notification to your app when new data matching a registered query type is added. When your Apple Watch syncs a new HRV reading to your iPhone, HealthKit can wake your app and call its observer.

The practical difference: `BGProcessingTask` runs when iOS decides it's convenient. `HKObserverQuery` is triggered by new HealthKit data. For a sync system where you want your Supabase database to stay close to current, the second is the better fit, but neither one guarantees timing.

## Why Scheduled Sync Falls Behind

An app that relies only on `BGProcessingTask` can't sync more often than iOS schedules it. When you ask for your HRV from this morning's Apple Watch reading, you get what was synced during the last background window. If iOS didn't schedule one today, you don't have today's data.

The same constraint applies to polling-based architectures more broadly. Any sync that works by "check for new data on a schedule" is at iOS's mercy on what that schedule actually looks like.

## The Correct Architecture: HKObserverQuery

health4ai's iOS app registers an `HKObserverQuery` for each metric type it tracks. The call looks roughly like this:

```swift
let query = HKObserverQuery(sampleType: sampleType, predicate: nil) { _, completionHandler, error in
    guard error == nil else { completionHandler(); return }
    // HealthKit delivered new data — sync it now
    Task { await syncRecentSamples(for: sampleType) }
    completionHandler()
}
healthStore.execute(query)
healthStore.enableBackgroundDelivery(for: sampleType, frequency: .immediate) { _, _ in }
```

`enableBackgroundDelivery` with `.immediate` frequency asks HealthKit to wake the app when new data arrives, instead of waiting for a scheduled window. It is a request, not a guarantee.

iOS still decides when the app runs, and Health data can't be read while the phone is locked, so a reading can take minutes or hours to reach Supabase. health4ai also asks iOS for a periodic background refresh as a safety net. Opening the app is the reliable way to bring the database up to date, and Sync History shows what ran.

## The Schema

The `healthkit_metrics` table stores individual readings, with steps, distance, energy and similar activity as merged hourly totals. These definitions are simplified; to set up a project, run the real [schema.sql](/schema.sql):

```sql
CREATE TABLE IF NOT EXISTS healthkit_metrics (
    id            uuid        DEFAULT gen_random_uuid() PRIMARY KEY,
    user_id       uuid        NOT NULL,
    metric_type   text        NOT NULL,  -- HKQuantityTypeIdentifier* or HKCategoryTypeIdentifier*
    value         float8,
    unit          text,                  -- 'ms', 'count/min', 'kcal', 'km', etc.
    source_device text        NOT NULL DEFAULT '',
    started_at    timestamptz NOT NULL,
    ended_at      timestamptz,
    metadata      jsonb,                 -- sleep stages, workout subtypes, etc.
    synced_at     timestamptz DEFAULT now() NOT NULL,
    UNIQUE (user_id, metric_type, source_device, started_at)
);
```

The `metadata` jsonb column stores type-specific fields — sleep stage values, workout type identifiers, heart rate zone data. The schema is intentionally flat: all metric types land in one table, differentiated by `metric_type`, which mirrors HealthKit's own type identifier naming convention (`HKQuantityTypeIdentifierHeartRateVariabilitySDNN`, `HKCategoryTypeIdentifierSleepAnalysis`, etc.).

For history beyond 30 days, `healthkit_daily_summaries` can hold one pre-aggregated row per metric per day. Days without one are calculated from the raw samples:

```sql
CREATE TABLE IF NOT EXISTS healthkit_daily_summaries (
    id            uuid        DEFAULT gen_random_uuid() PRIMARY KEY,
    user_id       uuid        NOT NULL,
    metric_type   text        NOT NULL,
    summary_date  date        NOT NULL,
    avg_value     float8,
    min_value     float8,
    max_value     float8,
    sum_value     float8,
    sample_count  int,
    unit          text        NOT NULL DEFAULT '',
    UNIQUE (user_id, metric_type, summary_date, unit)
);
```

The MCP server's query layer is tier-aware: windows within 30 days read raw samples from `healthkit_metrics`; longer windows transparently merge daily summaries with recent raws. A query for `get_hrv_trend(days=90)` spans both tables without you needing to know which is which.

## What 5.6M Rows of HealthKit Data Looks Like

The first import covers the last year by default, and you can switch it to import everything. For someone importing everything who has worn Apple Watch for a few years, this is a significant data volume — 5+ years of readings across 30+ metric types runs into millions of rows.

The three indexes on `healthkit_metrics` make this usable:

```sql
CREATE INDEX IF NOT EXISTS healthkit_metrics_user_time
    ON healthkit_metrics (user_id, started_at DESC);

CREATE INDEX IF NOT EXISTS healthkit_metrics_user_type_time
    ON healthkit_metrics (user_id, metric_type, started_at DESC);

CREATE INDEX IF NOT EXISTS healthkit_metrics_metadata
    ON healthkit_metrics USING gin(metadata);
```

The composite `(user_id, metric_type, started_at DESC)` index means queries like "give me all HRV readings for this user in the last 30 days" go straight to the right rows. The GIN index on `metadata` supports queries into the jsonb fields — workout types, sleep stage values, zone data.

A free Supabase project (500 MB) fills up after about a year of Apple Watch data, so importing everything needs a paid project. health4ai does not delete old readings on a schedule to save space.

## Setting Up Your Project

> **Updated September 12, 2026.** This section used to have you pipe a schema file into `psql` and point the app at a connection string. That setup could not sync: the app writes through a Supabase Edge Function, which it never deployed. The steps below are the ones that work.

In a Supabase project you own:

1. Open the **SQL editor** and run [health4.ai/schema.sql](https://health4.ai/schema.sql). It creates the tables, turns on row-level security, and stops the app from adding or changing rows directly.
2. Deploy the ingest function with the Supabase CLI:

```bash
supabase functions deploy healthkit-ingest \
  --project-ref <your-project-ref> \
  --no-verify-jwt
```

3. Under **Authentication → Users**, add the user you will sign in as. The app signs in; it does not sign up.
4. In the app, open the **Connect** tab and choose **Your database**. Enter your Project URL and anon key, then sign in as that user.

The full walkthrough is [How to Set Up health4ai with Supabase](/blog/healthkit-supabase-setup/).

Once you are signed in, the first backfill runs, and the app's Home screen shows its progress with the record count and how far back it has reached. After that, new data syncs in the background when iOS allows, or when you open the app.

---

health4ai: free on the App Store.  
[Download on the App Store →](https://apps.apple.com/app/health4ai/id6783074944)
