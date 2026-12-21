---
title: "HealthKit Integration for n8n Beginners"
description: "How to connect Apple Health data to n8n workflows — the architecture options, a practical weekly digest example, and common n8n patterns for health data automation."
pubDate: 2026-09-12
slug: "healthkit-n8n-beginners"
tags: ["n8n", "healthkit", "apple-health", "automation", "workflow", "tutorial", "beginners"]
draft: false
legacySetup: true
---

n8n is an open-source workflow automation platform. If you self-host it (or use n8n Cloud), you can build workflows that pull health data, process it, and route it to Telegram, email, Slack, or anywhere else. Here's how to connect Apple Health to n8n.

## The Architecture

n8n can't talk to HealthKit directly. HealthKit is on-device, Apple only. The path to n8n is:

```
Apple Watch → HealthKit → health4ai iOS app → your Postgres database → n8n
```

From n8n's perspective, your health data is in a Postgres database. That's a standard integration n8n handles well.

You have two options for getting health data into n8n:

**Option A: Direct Postgres queries** — Use n8n's built-in Postgres node. Connect to your Supabase database with your connection string. Write SQL to pull the data you want. This needs health4ai's database option already set up and syncing.

**Option B: HTTP to health4ai tools** — Run a lightweight FastAPI wrapper around health4ai's [MCP tools](/mcp-tools/) (see the [n8n workflow article](/blog/apple-health-n8n-workflow/)). n8n calls your HTTP endpoint; the endpoint runs the tool and returns structured JSON.

For beginners, Option A (direct Postgres) is simpler. For more structured output that doesn't require you to write SQL aggregation queries, Option B is cleaner.

## Setting Up the Postgres Connection in n8n

1. In n8n, go to **Credentials → Add Credential → Postgres**
2. Enter your database connection details:
   - Host: your project's transaction pooler hostname
   - Port: 6543
   - Database: `postgres`
   - User: `postgres.<project_ref>`
   - Password: your database password
   - SSL: required
3. Save and test the connection

## A Simple Weekly Health Digest Workflow

This workflow runs every Monday, pulls last week's health data from Postgres, and sends a summary to Telegram.

**Nodes:**

1. **Cron trigger:** `0 8 * * 1`

2. **Postgres — Get HRV data:**
```sql
WITH daily AS (
  SELECT (started_at AT TIME ZONE 'America/New_York')::date AS day, AVG(value) AS hrv
  FROM healthkit_metrics
  WHERE user_id = '<your auth UID>'
    AND metric_type = 'HKQuantityTypeIdentifierHeartRateVariabilitySDNN'
    AND (started_at AT TIME ZONE 'America/New_York')::date >= (NOW() AT TIME ZONE 'America/New_York')::date - 7
    AND (started_at AT TIME ZONE 'America/New_York')::date < (NOW() AT TIME ZONE 'America/New_York')::date
  GROUP BY 1
)
SELECT ROUND(AVG(hrv)::numeric, 1) AS avg_hrv,
       ROUND(MIN(hrv)::numeric, 1) AS min_hrv,
       ROUND(MAX(hrv)::numeric, 1) AS max_hrv,
       COUNT(*) AS days_with_data
FROM daily
```

3. **Postgres — Get step data:**
```sql
WITH daily AS (
  SELECT (started_at AT TIME ZONE 'America/New_York')::date AS day, SUM(value) AS steps
  FROM healthkit_metrics
  WHERE user_id = '<your auth UID>'
    AND metric_type = 'HKQuantityTypeIdentifierStepCount'
    AND (started_at AT TIME ZONE 'America/New_York')::date >= (NOW() AT TIME ZONE 'America/New_York')::date - 7
    AND (started_at AT TIME ZONE 'America/New_York')::date < (NOW() AT TIME ZONE 'America/New_York')::date
  GROUP BY 1
)
SELECT ROUND(AVG(steps)) AS avg_daily_steps,
       ROUND(SUM(steps)) AS total_steps_week
FROM daily
```

4. **Postgres — Get workout count:**
```sql
SELECT COUNT(*) as workout_count
FROM healthkit_metrics
WHERE user_id = '<your auth UID>'
  AND metric_type = 'HKWorkoutTypeIdentifier'
  AND (started_at AT TIME ZONE 'America/New_York')::date >= (NOW() AT TIME ZONE 'America/New_York')::date - 7
  AND (started_at AT TIME ZONE 'America/New_York')::date < (NOW() AT TIME ZONE 'America/New_York')::date
```

Replace `<your auth UID>` with your user's UID from Supabase, and `America/New_York` with your time zone.

5. **Set — Build the message:**
```javascript
{
  message: `Weekly Health Digest — ${new Date().toLocaleDateString('en-US', {month: 'long', day: 'numeric'})}\n\nHRV: ${$node["Get HRV"].json.avg_hrv}ms avg (range: ${$node["Get HRV"].json.min_hrv}–${$node["Get HRV"].json.max_hrv}ms)\nAvg daily steps: ${$node["Get Steps"].json.avg_daily_steps.toLocaleString()}\nWorkouts: ${$node["Get Workouts"].json.workout_count}`
}
```

6. **Telegram — Send message**

The output:

```
Weekly Health Digest — September 15

HRV: 54.2ms avg (range: 44.1–68.3ms)
Avg daily steps: 8,420
Workouts: 4
```

Simple, factual, automated.

## Data Freshness and Timing

The digest covers the seven full days before it runs, so Monday morning's readings appear in next week's digest. health4ai syncs in the background when iOS allows, which can lag by minutes or hours. Open the app before the digest runs so Sunday's data is in.

## Common n8n Health Patterns

**Threshold alerts:**

```sql
SELECT ROUND(AVG(value)::numeric, 1) AS avg_hrv
FROM healthkit_metrics
WHERE user_id = '<your auth UID>'
  AND metric_type = 'HKQuantityTypeIdentifierHeartRateVariabilitySDNN'
  AND (started_at AT TIME ZONE 'America/New_York')::date = (NOW() AT TIME ZONE 'America/New_York')::date - 1
HAVING AVG(value) < 40
```

If this returns a row, send an alert: yesterday's HRV was below threshold. Wire to an IF node — if the query returns results, send alert; if not, do nothing.

**Monthly trend report:**

```sql
SELECT DATE_TRUNC('month', started_at AT TIME ZONE 'America/New_York')::date AS month,
       ROUND((AVG(value) FILTER (WHERE metric_type = 'HKQuantityTypeIdentifierHeartRateVariabilitySDNN'))::numeric, 1) AS avg_hrv,
       ROUND((AVG(value) FILTER (WHERE metric_type = 'HKQuantityTypeIdentifierRestingHeartRate'))::numeric, 1) AS avg_resting_hr
FROM healthkit_metrics
WHERE user_id = '<your auth UID>'
  AND metric_type IN (
    'HKQuantityTypeIdentifierHeartRateVariabilitySDNN',
    'HKQuantityTypeIdentifierRestingHeartRate'
  )
  AND started_at >= NOW() - INTERVAL '6 months'
GROUP BY 1
ORDER BY 1 DESC
```

Send this as a monthly health summary email.

**AI synthesis of weekly data:**

Extend the weekly digest workflow with a Claude API call that synthesizes the numbers into a paragraph. Pass your health data JSON to Claude (via HTTP Request node to the Anthropic API) and return a 2-3 sentence natural-language summary instead of raw numbers. The [n8n workflow article](/blog/apple-health-n8n-workflow/) has the full HTTP Request node configuration.

---

health4ai: free on the App Store.  
[Download on the App Store →](https://apps.apple.com/app/health4ai/id6783074944)
