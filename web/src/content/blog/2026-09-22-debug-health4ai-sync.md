---
title: "How to Debug Your health4ai Sync Setup"
description: "Systematic troubleshooting for health4ai sync issues — iOS app not syncing, MCP server not starting, missing data, and stale readings."
pubDate: 2026-09-22
slug: "debug-health4ai-sync"
tags: ["debugging", "sync", "healthkit", "mcp", "troubleshooting", "setup", "health4ai"]
draft: false
legacySetup: true
---

This guide covers the database option, which uses a Supabase project you own.

Sync issues in a system with multiple components — iOS app, Postgres database, MCP server, AI client — can have multiple root causes. Here's a systematic debugging approach.

## The Full Pipeline

```
Apple Watch → HealthKit → health4ai iOS app → Postgres DB → MCP server → Claude Code
```

Debugging is easiest when you isolate which part of the pipeline has the problem.

## Step 1: Confirm the iOS App Is Syncing

Open the health4ai app on your iPhone. The Home screen shows:

- **Sync Status card:** last sync time, next scheduled sync
- **Metrics grid:** recent data for tracked metrics
- **Error indicator:** if the last sync failed, there's a visible error state

If the last sync time is recent (within the last few minutes for a waking device with active health data), the iOS app side is working.

**Common iOS app issues:**

**"Last sync: never"** — The app hasn't completed its initial connection. Check:
- HealthKit permissions were granted (Settings → Health → Data Access & Devices → health4ai)
- The Project URL and anon key were entered correctly on the **Connect** tab, and you are signed in
- Your phone can reach your Supabase project (try switching from WiFi to cellular, or vice versa)

**The app can't connect or sign in.** The app uses your Project URL and anon key, not a database connection string. Common mistakes:
- The Project URL or anon key was pasted with extra whitespace, or comes from a different project
- The user doesn't exist yet: add one under Authentication → Users in Supabase, then sign in as that user
- The `healthkit-ingest` function isn't deployed, or was deployed without `--no-verify-jwt`

On the **Connect** tab, tap **Test Connection**, then check the **Setup Checklist** to see which step isn't done.

**Backfill stuck** — The initial backfill of historical data is a large operation. If it appears stuck, check the Supabase dashboard (or query `SELECT COUNT(*) FROM healthkit_metrics`) to see if rows are being written. The backfill runs in batches; it may be in progress even if the app appears idle. If rows stop arriving partway through, check your project's database size: a free Supabase project fills up after about a year of Apple Watch data.

## Step 2: Verify Data Is in the Database

Once you think the iOS app is syncing, confirm data is actually in Postgres.

In the Supabase SQL Editor (or any Postgres client):

```sql
SELECT metric_type, COUNT(*) as rows, MAX(started_at) as latest_record
FROM healthkit_metrics
WHERE user_id = '<your auth UID>'
GROUP BY metric_type
ORDER BY latest_record DESC
LIMIT 10;
```

What you're looking for:
- Are there rows? (If not, the iOS app isn't writing to the database)
- Is the `latest_record` recent? (If it's days old and you should have new data, sync has stalled)

**Most recent overall record:**

```sql
SELECT MAX(started_at) as last_record
FROM healthkit_metrics
WHERE user_id = '<your auth UID>';
```

If `last_record` is from hours or days ago and you've been active, sync has a problem. Go back to Step 1.

## Step 3: Test the MCP Server Directly

Before testing in Claude Code, verify the MCP server starts and can query the database:

```bash
cd /path/to/health4ai/mcp-server
python main.py
```

A working server prints a startup line, then waits. If it throws an error, that's your problem. Common MCP server errors:

**`No database connection configured`** — `DATABASE_URL` is not in the `.env` file or not in the environment. Check `mcp-server/.env` exists and has the correct value.

**`psycopg2.OperationalError: could not connect to server`** — Database is unreachable. Check that `DATABASE_URL` is your project's transaction pooler string (port 6543) with your database password. The iOS app doesn't use this string, so the app can sync while this fails. Test with `psql "$DATABASE_URL"` from the same terminal.

**`ModuleNotFoundError`** — Dependencies not installed. Run `pip install -r requirements.txt` from the `mcp-server/` directory.

**Python version issues** — health4ai requires Python 3.11+ (uses `datetime.fromisoformat` with timezone parsing). Check `python --version`.

## Step 4: Verify Claude Code Can See the Tools

In Claude Code, run:

```
/mcp
```

You should see `health4ai` listed with a green status and its tools. If it's not listed:

1. In Claude Code, the server was never added, or was added for a different project. Run `claude mcp list` in your terminal to check. In Claude Desktop, `claude_desktop_config.json` has a JSON syntax error (missing comma, wrong bracket)
2. The path to `main.py` is wrong or not absolute
3. Python in the config resolves to a different installation than where you installed dependencies

**Validate the JSON (Claude Desktop):**

```bash
python3 -c "import json; json.load(open('$HOME/Library/Application Support/Claude/claude_desktop_config.json'))"
```

If that throws a `JSONDecodeError`, fix the syntax issue.

**Test the exact command in the config:**

```bash
python /path/to/health4ai/mcp-server/main.py
```

If this fails, Claude Code will fail the same way (it runs the same command).

## Step 5: Test a Tool Call

Once Claude Code shows health4ai in the MCP list, test a simple query:

*"What metrics do you have data for in my health database?"*

Claude will call `get_daily_snapshot` or `get_health_summary` and return what's in the database. If it returns actual data, the full pipeline is working. If Claude says "I don't have any health data" or "no records found":

- The `HEALTHKIT_USER_ID` in the MCP config doesn't match the `user_id` in the database
- Run `SELECT DISTINCT user_id FROM healthkit_metrics` to see what user IDs are in the database, then update the config to match

## Common Sync Patterns That Look Like Failures

**HRV missing for today** — Apple Watch measures HRV during sleep or during a Mindfulness session. If you haven't recorded either yet today, there's no HRV data for today. This is expected.

**Steps appear low** — If the query runs before the end of the day, the day's step total is partial. This is expected.

**Data shows on the wrong date** — The MCP server groups days using the `HEALTH4AI_TZ` setting, which defaults to UTC. Set it in `mcp-server/.env` to the time zone you live in, for example `America/New_York`.

**Oura sleep not appearing** — `get_sleep` uses one source per night, and prefers Oura when it has data. If the Oura app hasn't written to Apple Health yet, you'll see another source or nothing. Open the Oura app to make it sync.

---

health4ai: free on the App Store.  
[Download on the App Store →](https://apps.apple.com/app/health4ai/id6783074944)
