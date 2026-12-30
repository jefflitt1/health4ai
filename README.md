# health4ai: Apple Health for your AI

<p align="center">
  <img src="web/public/logo.png" alt="health4.ai logo" width="96" height="96" style="border-radius:22px" />
</p>

<p align="center">
  <strong>Ask your AI about your sleep, heart, recovery and workouts, in plain language.</strong><br>
  A free iPhone app copies your Apple Health data to a Google Sheet or database you own.
</p>

<p align="center">
  <a href="https://apps.apple.com/app/health4ai/id6783074944"><strong>Download health4ai on the App Store</strong></a>
</p>

<p align="center">
  <a href="https://github.com/jefflitt1/health4ai/releases"><img src="https://img.shields.io/github/v/release/jefflitt1/health4ai?style=flat-square&label=release" alt="Latest release" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue?style=flat-square" alt="MIT License" /></a>
  <img src="https://img.shields.io/badge/iOS-17%2B-black?style=flat-square&logo=apple" alt="iOS 17+" />
  <a href="https://glama.ai/mcp/servers/jefflitt1/health4ai"><img src="https://glama.ai/mcp/servers/jefflitt1/health4ai/badges/score.svg" alt="jefflitt1/health4ai MCP server on Glama" /></a>
</p>

<p align="center">
  <a href="https://health4.ai">Website</a> ·
  <a href="#quick-start-google-sheet">Google Sheet setup</a> ·
  <a href="#quick-start-your-own-database">Database setup</a> ·
  <a href="docs/README.md">Docs</a> ·
  <a href="CHANGELOG.md">Changelog</a> ·
  <a href="CONTRIBUTING.md">Contributing</a>
</p>

<p align="center">
  <img src="docs/images/app-home.png" alt="health4ai Home screen: sync status Active, and a Google Sheet that is up to date with an Open my sheet button" width="260" />
  &nbsp;&nbsp;
  <img src="docs/images/app-connection.png" alt="health4ai Connection screen: choose Google Sheet, Your database or Netlify, with Google connected" width="260" />
</p>

---

## What it does

```
Easiest:   iPhone HealthKit → Google Sheet in your own Drive → share it with your AI
Database:  iPhone HealthKit → Your Supabase project → MCP server → Any client that runs local MCP servers
```

Apple Health holds years of your biometric data: sleep stages, HRV, heart rate, workouts, VO₂ max, and 150+ other metrics. health4ai moves it somewhere you own, so your AI can use it.

| | Google Sheet (default) | Your own Supabase project |
|---|---|---|
| **Setup** | A few minutes, just a Google account | About 15 minutes |
| **What you get** | One row per day: sleep hours, HRV, resting heart rate, steps, workouts and more. [All columns](#what-the-sheet-contains) | Individual readings for the types you share; steps, distance and energy as merged hourly totals |
| **How your AI reads it** | Share the Sheet, or download it as a CSV | Live queries through the MCP server |

**You control the data.** It goes to a Google Sheet or a Supabase project that you own. health4.ai runs no backend and never stores or has access to your health data.

---

## Why it exists

| Problem | health4.ai fix |
|---------|---------------|
| Apple has no HealthKit server API, so all access requires an on-device app | Native iOS app with `HKObserverQuery` + `BGTaskScheduler` background sync |
| Health Auto Export's MCP server is local: on your iPhone for the same network, or on your Mac for that Mac | With the database option, your data lands in Postgres, so MCP clients can query it from any network |
| Claude's own Apple Health access is in its iPhone app and doesn't reach Claude Code CLI or Cursor | Standard MCP (stdio): works with clients that run local MCP servers |
| Most solutions require a managed cloud service | Use your own Google Sheet or Supabase project; health4ai runs no server |

---

## Example

An illustration of the kind of conversation the database option allows (sample numbers, not real output):

```
You:     How was my recovery this week? Anything standing out?

Claude:  Mixed, but trending up.
         • HRV averaged 58 ms. Monday was low at 44 ms, after Saturday's long run
         • Sleep averaged 7h 12m. Wednesday and Thursday were your best nights
         • Resting heart rate fell from 54 bpm on Monday to 49 bpm on Friday
```

---

## Quick start: Google Sheet

You need an iPhone with iOS 17 or later and a Google account.

1. Install the app from the [App Store](https://apps.apple.com/app/health4ai/id6783074944) and open it.
2. Keep **Google Sheet** as the destination and tap **Connect Google**. The app asks for Health access, then for your Google sign-in.
3. The app creates one spreadsheet named `health4ai` in your Drive. It uses the `drive.file` scope, so it only sees files it creates. After the first sync, tap **Open my sheet**.
4. In an AI assistant that can read Google Drive, connect Drive and ask something like "Using my health4ai sheet, how has my sleep changed this month?" Or download the Sheet as a CSV. If you share the Sheet with anyone, choose **Viewer**: they only need to read it.

### What the Sheet contains

The **Daily** tab has one row per day: steps, distance, active energy, exercise minutes, stand hours, flights climbed,
resting and average heart rate, HRV, sleep, time in bed, workouts, workout time, weight and VO₂ max. There is also a
**Workouts** tab. Under **Connect → What to save** you can choose what to keep, and turn on a **Workout metrics** tab
(average cadence, average and maximum heart rate, plus optional **Running dynamics**: power, stride length, ground
contact time and vertical oscillation), a **Blood pressure** tab (one row per reading), a **Sleep stages** tab or daily
nutrition.

To stop, remove health4ai's access in your [Google Account](https://myaccount.google.com/connections) and delete the spreadsheet from your Drive.

iOS decides when background sync runs, so open the app when you need fresh data. The MCP server does not read the Sheet; for live queries, use the database option below.

## Quick start: your own database

For people comfortable with a terminal. Otherwise, use the Google Sheet above.

These steps use a **Supabase project you own**. The app signs in with Supabase Auth and writes through a Supabase Edge Function, so plain Postgres (Neon, a local Docker container) is not a supported backend. Full walkthrough: [`docs/SETUP.md`](docs/SETUP.md). To use your own Netlify site instead, follow [`backends/netlify/README.md`](backends/netlify/README.md).

**1. Create the schema.** Create a project at [supabase.com](https://supabase.com), open its SQL editor, and run [`web/public/schema.sql`](web/public/schema.sql) (also at https://health4.ai/schema.sql). It is generated from `supabase/bootstrap/`: tables, row-level security, and grants that let a signed-in user read and delete only their own rows. New health data is written only through the ingest function. Do **not** use `supabase db push`: the numbered migrations do not apply to a fresh project.

**2. Deploy the ingest function** (needs the [Supabase CLI](https://supabase.com/docs/guides/cli)):

```bash
git clone https://github.com/jefflitt1/health4ai.git
cd health4ai
supabase functions deploy healthkit-ingest --project-ref <your-project-ref> --no-verify-jwt
```

`--no-verify-jwt` is deliberate: the function verifies the signed-in user's token itself and writes only under that user's ID. You can read that check in [`healthkit-ingest/index.ts`](supabase/functions/healthkit-ingest/index.ts).

**3. Create your user.** In the dashboard, Authentication → Users → add a user, and copy its UID. The app signs in; it does not sign up.

**4. Connect the iOS app.** Install it from the [App Store](https://apps.apple.com/app/health4ai/id6783074944), open the **Connect** tab and choose **Your database**. Enter your Project URL and anon key, then sign in as the user you created. Signing in starts the first import, which covers the last year. A free Supabase project fills up after about a year of Apple Watch data, so upgrade the project before you set **History to import** to **Everything** under **Health History**. The full import can take hours. For a TestFlight beta build, follow [the tester-isolation guide](docs/TESTFLIGHT-BETA.md); never use another person's backend or credentials.

**5. Set up the MCP server** (from the same checkout):

```bash
cp mcp-server/.env.example mcp-server/.env
pip install -r mcp-server/requirements.txt
```

Edit `mcp-server/.env`:

```env
DATABASE_URL=postgresql://...  # your project's pooler connection string (database password, not a key)
HEALTHKIT_USER_ID=...           # your Supabase Auth user's UID (see mcp-server/.env.example)
```

**6. Add it to your AI client.** Replace the path and both `env` values with your own; they override the ones in `.env`.

<details>
<summary><strong>Claude Desktop</strong></summary>

Add to `claude_desktop_config.json`:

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
</details>

<details>
<summary><strong>Claude Code</strong></summary>

Add it at user scope, so your database password stays out of project files:

```bash
claude mcp add --scope user health4ai \
  -e DATABASE_URL='postgresql://...' \
  -e HEALTHKIT_USER_ID='<your auth user UID>' \
  -- python /path/to/health4ai/mcp-server/main.py
```

The command, including the password, may stay in your shell history. Clear it after.
</details>

<details>
<summary><strong>Cursor</strong></summary>

Same block as Claude Desktop → `~/.cursor/mcp.json`
</details>

<details>
<summary><strong>Ollama (local model)</strong></summary>

Pair with [`mcphost`](https://github.com/mark3labs/mcphost) or [`mcp-client-for-ollama`](https://github.com/jonigl/mcp-client-for-ollama):

```bash
mcphost --model ollama/llama3.2 \
  --mcp-server "health4ai:python /path/to/health4ai/mcp-server/main.py"
```

The model runs on your hardware and the MCP server runs locally; your health data is read from your own Supabase project.
</details>

---

## MCP tools

| Tool | What it answers |
|------|----------------|
| `get_health_summary` | Overview of key metrics for the past N days |
| `get_sleep` | Per-night sleep breakdown with REM, Deep, Core stages. One source per night: Oura > Apple Watch > Whoop > Garmin > Withings > whichever other source (iPhone included) has the most stage records |
| `get_hrv_trend` | Daily HRV (SDNN) with rolling comparison and trend |
| `get_daily_snapshot` | Everything recorded for a specific date |
| `get_workouts` | Recent workouts with type, duration, distance, calories |
| `query_metric` | Raw time-series for any HealthKit metric type |
| `get_long_term_trend` | Monthly aggregates over years (raw + summary tiers) |
| `get_coaching_brief` | Recovery status, sleep quality (same one-source-per-night rule as `get_sleep`), training load, fitness markers |
| `search_records` | Find days where a metric crossed a threshold |
| `get_metric_stats` | Personal baseline: min/max/mean/percentiles |
| `compare_periods` | Compare a metric between two date ranges |
| `get_workout_details` | Optional, off by default: heart rate, running dynamics and steps for one exported workout |
| `get_workout_routes` | Optional, off by default: GPS route and splits for one exported workout |

The two optional tools need extra setup. See the [technical deployment notes](docs/workout-detail-deployment.md), written before the feature shipped in 1.0.8.

### If a metric is empty, read `data_status` before believing it

**iOS never tells an app that a Health permission was denied.** A type you have not
shared returns an *empty result*, byte-for-byte identical to a day where you genuinely
did nothing. Nothing in HealthKit's API can distinguish the two, so an assistant reading
a bare `0` will confidently tell you that you took no steps.

Tools that can return an empty result therefore attach a `data_status` block:

- `never_recorded`: this metric has **never** produced a sample for you. For steps,
  heart rate, active energy or walking distance that is not possible if the data were
  being shared, so it almost certainly is not. Open **Health → Sharing → Apps →
  health4ai**, switch the metric on, then re-run the import from the app's Home tab.
- `empty_window`: nothing in the window you asked about. If the `guidance` text says the
  metric has data at other times, treat it as a gap. Otherwise this does not rule out a
  permission that is off.
- `no_data_yet`: the account has no health data at all, so the first import has probably
  not finished.
- `no_recording_device`: the metric needs a watch or ring, and none has sent data.

This is not hypothetical. On the author's own account, step count, heart rate, active
energy and walking distance were silently unshared for nearly three months while every
other metric synced normally, and the app displayed a green "Complete" throughout.

---

## Architecture (database option)

```
┌─────────────────────────────────────────────────────────────┐
│  iPhone                                                      │
│  HKObserverQuery + BGTaskScheduler                          │
│  → background sync, when iOS allows                         │
└──────────────────────────┬──────────────────────────────────┘
                           │ HTTPS → your healthkit-ingest Edge Function
                           ▼
┌─────────────────────────────────────────────────────────────┐
│  Your Supabase project (you own it)                         │
│  healthkit_metrics · healthkit_daily_summaries              │
│  row-level security on · own rows only                      │
└──────────────────────────┬──────────────────────────────────┘
                           │ Postgres connection (database password, from your machine)
                           ▼
┌─────────────────────────────────────────────────────────────┐
│  FastMCP server  (mcp-server/main.py)                       │
│  FastMCP tools · stdio transport                             │
└──────────────────────────┬──────────────────────────────────┘
                           │ MCP
                           ▼
      Claude · Cursor · Ollama · any client that runs local MCP servers
```

**Data tiers:** queries within the last 30 days return raw samples. Older days use a pre-aggregated row from `healthkit_daily_summaries` where one exists and are otherwise aggregated per day inside Postgres from the raw samples, so results are complete whether or not the summariser has ever run on your project (on a fresh self-hosted project it never has). Responses carry a `tier` block saying how many days each tier served. Calendar days follow `HEALTH4AI_TZ` (default UTC; set it in `mcp-server/.env`).

---

## Repo structure

```
health4ai/
├── backends/netlify/            # Optional self-hosted backend on your own Netlify account
├── ios/                         # Swift/SwiftUI iOS app (iOS 17+)
│   └── Health4AI/               # HealthKit sync engine, auth, settings
├── mcp-server/
│   ├── main.py                  # FastMCP server entry point
│   ├── tools.py                 # MCP tool implementations
│   └── .env.example             # Required environment variables
├── web/
│   ├── public/schema.sql        # Generated from supabase/bootstrap (Supabase only)
│   └── src/                     # Astro marketing site
├── scripts/
│   ├── import_health_export.py  # One-time XML backfill from Apple Health export
│   └── summarize_historical.py  # Backfill daily summaries table
└── docs/                        # Setup, data and release notes (start at docs/README.md)
```

---

## Privacy

Your health data goes **directly from your iPhone to the destination you choose**: your Google Sheet, your Supabase project or your Netlify site. health4.ai never receives, stores, or has access to it. With the database option, the MCP server runs on your machine with your own credentials. A Netlify site can also serve it at `/mcp`, to AI clients that hold a Read key you issued.

The company hosting your destination (Google, Supabase or Netlify) stores the data under its own terms, and an AI assistant you connect sees whatever it reads. Choose both with that in mind.

Found a security problem? See [SECURITY.md](SECURITY.md).

See the [Privacy Policy](https://health4.ai/privacy) for full details.

---

## Contributing

Bug reports and focused pull requests are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) covers building the app, running the tests and the few hard rules.

Thanks to the people who have already improved health4ai:

- [@zmingxie](https://github.com/zmingxie): the Netlify backend and dashboard, the CPAP importer, and many MCP server accuracy fixes
- [@AdamDanklefsen](https://github.com/AdamDanklefsen): dietary energy in the Google Sheet
- [@nunoguilherme](https://github.com/nunoguilherme): sleeping wrist temperature
- [@jaredbob](https://github.com/jaredbob): alcohol consumption
- [@stillabris](https://github.com/stillabris): the crash report that fixed workout route export

## License

MIT, see [LICENSE](LICENSE).

If health4.ai has been useful, a ⭐ on [GitHub](https://github.com/jefflitt1/health4ai) helps others find it.
