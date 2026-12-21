---
title: "From HealthKit to Claude: An Engineering Journey"
description: "How health4ai was built — the HKObserverQuery discovery, why existing solutions fell short, key architecture decisions, and what shipping a production iOS + MCP system taught us."
pubDate: 2026-08-15
slug: "healthkit-mcp-engineering"
tags: ["engineering", "healthkit", "mcp", "ios", "architecture", "hkobserverquery", "postgres"]
draft: false
legacySetup: true
---

Building health4ai involved learning enough about HealthKit to know why other approaches were breaking down, then building the correct architecture from scratch. This is a technical account of those decisions.

## The Problem Start

The goal was simple: ask Claude "what's my HRV trend?" and get a real answer from real data. The alternatives I looked at first all had the same failure mode — data freshness. A morning HRV reading would show up hours later, or sometimes not until the next day. The cause turned out to be BGProcessingTask.

## Discovering HKObserverQuery

BGProcessingTask fires when iOS decides to give your app background time — idle device, charging, on WiFi. This is fine for apps that need to process data they've already collected. It's wrong for health data sync because the data generation schedule (Apple Watch recording continuously) doesn't align with iOS's background scheduling.

The correct API is `HKObserverQuery`. Here's what distinguishes it:

```swift
// This is what BGProcessingTask-based apps do:
// Register a task → wait for iOS to schedule it → fetch all pending data
// Latency: potentially hours

// This is what HKObserverQuery does:
let query = HKObserverQuery(sampleType: metric, predicate: nil) { 
    _, completion, error in
    // HealthKit has new data for this metric, so sync it
    syncToDatabase(metric) { completion() }
}
healthStore.execute(query)
healthStore.enableBackgroundDelivery(for: metric, frequency: .immediate, withCompletion: { _, _ in })
```

The key is `enableBackgroundDelivery` with `.immediate`. This asks HealthKit to wake the app when new data arrives for the registered metric, instead of waiting for a scheduled window.

The practical result: a new reading can trigger a sync by itself. It is not real-time. iOS decides when the app runs, and Health data can't be read while the phone is locked, so a morning HRV reading can still take minutes or hours to reach Postgres. Opening the app is the reliable way to bring it up to date.

## The iOS Background Execution Window

One complication: when HealthKit wakes your app via an observer, it gives you a limited background execution window. If you don't call the completion handler before the window expires, iOS kills the process.

For single-metric syncs, this isn't a problem — fetching and writing one metric type completes in under a second. Where it gets tricky: the first import, which can write a very large number of rows.

The import starts when you sign in and saves its progress. If it isn't finished when you leave the app, a `BGProcessingTask` can continue it while the phone is charging. Ongoing sync uses observers with immediate delivery.

## Schema Design

The schema decision that mattered most: one table for readings, one for optional daily aggregates.

```sql
-- Readings (all imported dates)
healthkit_metrics: user_id, metric_type, value, unit, started_at, ended_at, source_device, metadata

-- Daily aggregates (optional, empty on a new project)
healthkit_daily_summaries: user_id, metric_type, summary_date, avg_value, min_value, max_value, sum_value, sample_count
```

Raw heart rate data is sampled continuously — every 5-10 seconds during activity, every few minutes at rest. Over several years that adds up to millions of rows. For historical analysis (what was my average HRV in March 2024?), a daily aggregate is enough.

The last 30 days always come from the readings. For older days, the MCP server uses a daily summary where one exists and calculates the day from the readings where it does not. Nothing removes old readings on a schedule.

## MCP Server Architecture

The MCP server is ~1100 lines of Python. The structure is simple:

```
main.py          — MCP protocol, tool registration, request routing
tools.py         — Tool implementations, DB queries, aggregation logic
```

Each public function in `tools.py` is a tool. The function signature defines the parameters. The docstring becomes the tool description that the AI client reads to know when to call it.

The hardest part of the MCP server wasn't the tool implementations — it was getting the aggregation logic right for the tiered data model. `get_hrv_trend(days=90)` needs to merge any daily summaries for the older 60 days with raw samples, deduplicate, sort, and compute the trend comparison. The raw and summary data have different schemas (raw has timestamps, summaries have dates) and require different aggregation methods (weighted mean for rate metrics, sum-then-average for cumulative metrics like steps).

Getting the distinction between rate metrics (HRV, heart rate) and cumulative metrics (steps, active energy) right took iteration. For rate metrics, the correct aggregate is a sample-weighted mean — not a mean of daily averages, which introduces bias when day lengths differ. For cumulative metrics, the daily total is what matters, and the aggregate is the mean of daily totals.

## What Shipping a Production iOS App Taught Us

**HealthKit permissions are per-metric.** You request permission for each type you want to read. Users can grant some and deny others. The app handles this gracefully — metrics without permission just don't sync.

**Background delivery is best effort.** An earlier version of this post called it surprisingly reliable. That was too strong: iOS decides when the app runs, and a locked phone delays the sync. That is why the app also asks for a periodic background refresh and keeps a Sync History you can check.

**MCP testing is tedious without tooling.** Testing an MCP server requires running an MCP client and manually inspecting tool call behavior. The workflow for iteration was: edit `tools.py` → restart the MCP server → ask Claude Code to call the tool → inspect the JSON response. Not elegant, but workable.

## What We'd Do Differently

The two-table schema works, but nothing fills the summary table automatically yet.

The MCP server creates a new psycopg2 connection per tool call. Connection pooling would reduce latency for tools that chain multiple tool calls in sequence (the `get_coaching_brief` tool makes 8 database queries). Worth addressing if multiple rapid tool calls become the primary usage pattern.

---

health4ai: free on the App Store.  
[Download on the App Store →](https://apps.apple.com/app/health4ai/id6783074944)
