---
title: "Apple Health MCP Server: Connecting HealthKit to Claude Code"
description: "How to connect your Apple Health data to Claude Code, Cursor, or Ollama using an MCP server and a Postgres database you control."
pubDate: 2026-06-23
slug: "apple-health-mcp-server"
tags: ["apple-health", "mcp", "claude-code", "healthkit", "supabase"]
draft: false
---

There's no official API to query Apple Health data from an AI client. HealthKit is on-device only — Apple intentionally keeps it there. If you want Claude Code, Cursor, or a local Ollama model to reason over your health data, you have to build the bridge yourself.

This is how that bridge works, and what it looks like once it's running.

## What MCP Actually Is

The Model Context Protocol is an open standard for giving AI clients access to external tools and data sources. Instead of copy-pasting data into a chat window, MCP lets the AI call tools directly — structured function calls that return real data at query time.

When you add an MCP server to Claude Code, it shows up as a set of callable tools. You can ask "what was my HRV trend last month?" and the AI doesn't hallucinate an answer — it calls `get_hrv_trend(days=30)`, gets actual data from your database, and reasons over real numbers.

For health data, this matters more than for most domains. Health metrics have personal baselines that vary wildly between people, they have seasonal patterns, and they need to be correlated across multiple signals to mean anything. An AI that can actually query your history will give you categorically different answers than one guessing from general population data.

## Why Local-Only MCP Solutions Fall Short

One existing approach, used by [Health Auto Export](/compare/), runs the MCP server on your iPhone or your Mac. The iPhone server needs the app open, the phone unlocked and your AI client on the same local network. The Mac server is for apps on that same Mac, using data synced to it ([connection guide](https://help.healthyapps.dev/en/health-auto-export/automations/server-connection/)). That works well at one desk. It is not set up for Claude Code running on a remote server.

A server on the phone also depends on the phone being available when you ask. If you want to query years of history with SQL, or from more than one machine, you need the data in a store that is always on.

That is the case for using a database as the persistent store.

## The Architecture: HKObserverQuery → Postgres → MCP

The full stack has three layers:

**iOS app**: registers an `HKObserverQuery` for each metric type, so HealthKit can wake the app when Apple Watch data arrives. The app signs in to your Supabase project and sends new samples to an ingest function you deploy there. iOS still decides exactly when the app runs, so background sync can lag by minutes or hours. Opening the app is the reliable way to bring it up to date.

**Postgres database**: your data, in a Supabase project you own. This guide uses Supabase because the app signs in with Supabase Auth and writes through a Supabase Edge Function. Plain Postgres hosts such as Neon can't receive data from the app ([why](/blog/healthkit-neon-postgres/)).

**MCP server** — A Python process that runs on your Mac and speaks the MCP protocol. Your AI client (Claude Code, Cursor, Ollama via mcphost) calls it as a tool server. The server queries your database and returns structured JSON.

health4ai implements this full stack: the iOS app handles HealthKit sync, and the MCP server exposes the data.

## What the MCP Tools Look Like

Once connected, Claude Code has access to tools including:

- `get_health_summary(days)` — steps, HRV, sleep, active energy, resting HR, VO2 max over N days
- `get_sleep(days)` — per-night stage breakdown (core, deep, REM, awake)
- `get_hrv_trend(days)` — daily HRV series with trend direction vs prior week
- `get_daily_snapshot(date)` — every metric for a single calendar day
- `get_workouts(days, limit)` — workout history with type, duration, calories
- `get_long_term_trend(metric, months)` — multi-year historical trend
- `get_coaching_brief()` — recovery status, sleep quality, training load in one call
- `query_metric(metric_type, days)` — arbitrary metric by HealthKit type identifier
- `search_records(query)` — find days where a metric crossed a threshold

The `query_metric` tool takes the raw HealthKit identifier string, so you can query anything in the schema — including metrics the higher-level tools don't surface:

```python
# Query VO2 max over the last year
query_metric(
    metric_type="HKQuantityTypeIdentifierVO2Max",
    days=365
)
```

## Setup

> **Updated December 21, 2026.** Earlier versions of this post told you to enter a database connection string in the app and said Neon would work. Neither was right. The steps below match the current [setup guide](https://github.com/jefflitt1/health4ai/blob/main/docs/SETUP.md).

**Don't need a database?** The app can save one row per day to a Google Sheet in your own Drive instead, with no server setup. The MCP server below reads the database, not the Sheet. See [Apple Health to Google Sheets](/blog/apple-health-to-google-sheets-health4ai/).

**Step 1: Create the tables.** Create a project at [supabase.com](https://supabase.com), open its SQL editor, and run [health4.ai/schema.sql](https://health4.ai/schema.sql).

**Step 2: Deploy the ingest function.** This needs the [Supabase CLI](https://supabase.com/docs/guides/cli), logged in to your account.

```bash
git clone https://github.com/jefflitt1/health4ai.git
cd health4ai
supabase functions deploy healthkit-ingest \
  --project-ref <your-project-ref> \
  --no-verify-jwt
```

The `--no-verify-jwt` flag is deliberate: the function checks the signed-in user's token itself.

**Step 3: Create your user.** In the Supabase dashboard, open Authentication → Users, add a user with an email and password, and copy the UID. The app signs in; it does not sign up.

**Step 4: Connect the iOS app.** Install [health4ai](https://apps.apple.com/app/health4ai/id6783074944) and open the **Connect** tab. Under **Where your data goes**, choose **Your database**. Enter the Project URL and anon key from your Supabase project's API settings, then sign in as the user from Step 3. Signing in starts the first import, which covers the last year. A free Supabase project fills up after about a year of Apple Watch data, so upgrade the project before you set **History to import** to **Everything** under **Health History**. The full import can take hours.

**Step 5: Configure the MCP server.** From the `health4ai` folder you cloned:

```bash
cd mcp-server
cp .env.example .env
pip install -r requirements.txt
```

Edit `.env` and set two values:

- `DATABASE_URL`: your project's transaction pooler connection string, with your database password
- `HEALTHKIT_USER_ID`: the UID you copied in Step 3

**Step 6: Add it to your AI client.** Use this block in `claude_desktop_config.json` for Claude Desktop or `~/.cursor/mcp.json` for Cursor. Replace the path and both `env` values with your own, because they override the ones in `.env`:

```json
{
  "mcpServers": {
    "health4ai": {
      "command": "python",
      "args": ["/path/to/health4ai/mcp-server/main.py"],
      "env": {
        "DATABASE_URL": "postgresql://...",
        "HEALTHKIT_USER_ID": "<your auth user UID>"
      }
    }
  }
}
```

For Claude Code, add the server at user scope, which keeps your database password out of project files:

```bash
claude mcp add --scope user health4ai \
  -e DATABASE_URL='postgresql://...' \
  -e HEALTHKIT_USER_ID='<your auth user UID>' \
  -- python /path/to/health4ai/mcp-server/main.py
```

The command, including the password, may stay in your shell history. Clear it after.

For Ollama:

```bash
mcphost --model ollama/llama3.2 \
  --mcp-server "health4ai:python /path/to/health4ai/mcp-server/main.py"
```

**Verify it's working:**

```
/mcp
```

Run that in Claude Code to confirm the `health4ai` server is listed. Then ask: *"Give me a health summary for the last 7 days."* You should get real data back — steps, HRV, sleep — not a refusal or a hallucination.

## What You Can Do Once It's Running

The value isn't in any single query. It's in the fact that your AI client now has a stable, queryable record of your health data that it can reference in any conversation.

Ask Claude to compare your HRV during a high-training week versus a recovery week. Ask it to find the last 10 days you slept more than 7.5 hours and correlate that with resting heart rate. Ask it to build you a weekly brief that surfaces anything worth paying attention to.

None of that requires you to know SQL or understand HealthKit's type identifier naming convention. You ask in plain language. The tools handle the query.

---

health4ai: free on the App Store.  
[Download on the App Store →](https://apps.apple.com/app/health4ai/id6783074944)
