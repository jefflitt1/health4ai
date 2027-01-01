# health4ai on Netlify

A backend for the health4ai iOS app that runs on your own Netlify account: the app syncs Apple
Health into a Netlify Database, and the health4ai MCP server queries it. Nothing leaves your
account except what an AI client you connect reads. Vocabulary: [GLOSSARY.md](GLOSSARY.md).

## What it deploys

- `POST /api/ingest`: the app's sync endpoint, authenticated by a Device key. Same request and
  response contract as the Supabase `healthkit-ingest` function. A merged hour of 0 or less is
  skipped, not stored, and counted in a `skipped_merged_hours` response field.
- `/` and `/api/setup/*`: a setup page, behind a setup secret the first deploy generates, that
  issues and revokes Device keys and shows your person ID.
- `/cpap.html`: a CPAP import page, behind the same secret. Pick a ResMed AirSense 11 SD card's top
  folder; the browser reads `STR.edf`, the settings file, the `DATALOG` event files and the leak
  signal of each session's trend file (never the breathing waveforms), and uploads for you, as Samples, each
  Night's `cpap.ahi`, `cpap.usage_hours`, `cpap.leak_p95` and `cpap.pressure_median`, every
  `cpap.event.<type>`, and the `cpap.leak_trace` (`POST /api/setup/samples`). Importing the same
  card again, or a later one that overlaps it, overwrites the matching Samples instead of adding
  them twice, as long as the machine's clock is read the same way; it never removes a Sample. The
  machine keeps a fixed offset from UTC all year, so the page reads it from the card's
  `SETTINGS/CurrentSettings.json` (or uses this computer's time zone when the card has none) and
  warns when earlier imports used another clock (`GET /api/setup/cpap-clock`).
  `scripts/cpap-import.mjs` does the same from a terminal.
  Events and leak traces come from the card's `DATALOG` folders, so a Night whose folder is not on
  the card (the card was not in the machine that night, or another tool such as OSCAR removed it)
  gets its summary from `STR.edf` and no events or leak trace.
- `/dashboard/` and `GET /api/dashboard`: a dashboard of daily trends (steps, Stand hours, HRV,
  resting heart rate, sleeping wrist temperature, weight in kg, and workouts per week) over 7, 30,
  90 or 365 days or a custom range. It opens with a Read Device key for one person.
  Press Lock before leaving. A restored or duplicated tab can retain its own copy of the key.
  Above the trends it shows sleep by Night: the latest Night, the period's averages, a calendar and
  a table. A Night is noon to noon and dated by the evening it began. With a CPAP card imported, it
  adds AHI, mask-on time, leak and pressure. Each Night opens to a timeline of sleep stages, CPAP
  events, leak, heart rate and blood oxygen (`GET /api/nights` and `GET /api/nights/<date>`, with
  the same Read key).
  The charts use the
  same daily figures as the MCP server's tools, dated in `HEALTH4AI_TZ`.
- `POST /mcp`: a remote MCP server for AI clients, opened with a Read Device key. It has eleven
  read-only tools that answer as the ones in `mcp-server/` do, without its two workout detail
  and route tools, which read tables only the Supabase schema has. A Write key is refused.
- `netlify/database/migrations/`: the schema, applied by Netlify on every deploy.

## Set up

1. Deploy, with the button or by hand. The first deploy creates the database, applies the
   migrations, and generates your setup secret.
   - **Deploy button**: [![Deploy to Netlify](https://www.netlify.com/img/deploy/button.svg)](https://app.netlify.com/start/deploy?repository=https://github.com/jefflitt1/health4ai&base=backends/netlify)
     Netlify copies the repository to your GitHub account and deploys `backends/netlify`.
   - **By hand**, from a fork. The button's copy is a plain repository, so use a fork if you want
     to pull later changes from this one. Fork it on GitHub, then either:
     - In the Netlify UI, add a new project from your fork and set **Base directory** to
       `backends/netlify`. Leave the other build settings empty: `backends/netlify/netlify.toml`
       sets them.
     - Or, with the [Netlify CLI](https://docs.netlify.com/cli/get-started/), run `netlify init`
       in `backends/netlify` of a clone of your fork and keep `backends/netlify` as the base
       directory when it asks.
2. Read your setup secret. The site never shows it; it is in the `setup_secret` table of your
   site's database, which only your Netlify login can read. Either:
   - In the Netlify UI: your site → **Data & Storage** → **Database**, table `setup_secret`.
   - From a terminal, in `backends/netlify` of a clone of your repository. Needs the
     [Netlify CLI](https://docs.netlify.com/cli/get-started/) and pnpm:
     ```bash
     npm install -g netlify-cli
     netlify login
     netlify link              # pick this site
     pnpm install
     pnpm run setup-secret
     ```
3. Open the site, unlock it with the secret, and issue a Device key for your phone, with the
   default Write scope. Paste the site URL and key into the app (Connection → Your Netlify site).
   A Read key cannot send data. Issue one to open the dashboard at `/dashboard/`,
   or to connect an AI client (step 4).
   Set `HEALTH4AI_TZ` (an IANA name such as `America/New_York`) in the site's environment
   variables to your time zone, so the dashboard and `/mcp` start a day at your midnight; without
   it both use UTC. If you also run the local MCP server, give it the same zone.
4. To connect an AI client, issue it a Read key of its own, so you can revoke it alone. The client
   needs the URL `https://<your site>/mcp` and the header `Authorization: Bearer <read key>`. In
   Claude Code, run the first line, paste the key and press Enter. Nothing shows as you paste, and
   the key stays out of your shell history:
   ```bash
   read -rs READ_KEY
   claude mcp add --transport http health4ai "https://<your site>/mcp" --header "Authorization: Bearer $READ_KEY"
   unset READ_KEY
   ```
   Claude Code saves the key in its own settings file on your computer.
   What the client reads goes to the AI service behind it. A client that accepts only an OAuth
   sign-in, with no place for a header, cannot connect. Neither can one that sends several
   messages in one JSON-RPC array: `/mcp` takes one message per request.
5. Or run the local MCP server in `mcp-server/` instead: copy the person ID into
   `HEALTHKIT_USER_ID`, and the connection string from Data & Storage → Database into
   `DATABASE_URL`.

If your site was deployed before it had `/mcp`: once you deploy a version that has it, every Read
key you already issued opens `/mcp` too, not only the dashboard. Through `/mcp` a
key can read individual samples and workout details. Before you update, revoke on the setup page
any Read key whose holder should not see those.

To replace the secret, delete its row in `setup_secret`, then try to unlock the setup page once
with any text: the site stores a new secret, which you read the same way. You can also edit the
row to a secret of your own, of 32 characters or more.

## Develop

Tools are pinned in `mise.toml`.

```bash
pnpm install --frozen-lockfile
pnpm test        # unit tests + migrations and SQL against a local Netlify Database
pnpm test:parity # /mcp's tools against mcp-server/'s Python tools on the same throwaway
                 # Postgres (needs uv and mise, which fetch Python 3.13 and Postgres 18)
pnpm typecheck
CPAP_CARD=/path/to/card pnpm test:cpap
                 # the CPAP reader on a real SD card: checks that print counts, never readings
```
