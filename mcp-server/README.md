# health4ai MCP server

Local MCP server that queries **your** Apple Health data from a Supabase/Postgres project you own. Use it with Claude Desktop, Claude Code, Cursor, or any stdio MCP client.

The data gets there from the free health4ai iOS app: [download it on the App Store](https://apps.apple.com/app/health4ai/id6783074944). Setup guide: https://health4.ai/setup/

<!-- mcp-name: io.github.jefflitt1/health4ai -->

## Install

```bash
pip install "git+https://github.com/jefflitt1/health4ai#subdirectory=mcp-server"
```

This installs the latest version from GitHub and needs git. `pip install health4ai` also works, but PyPI still has the older 0.1.0.

Requires Python 3.11+. From a clone of the repo you can still run the previous path:

```bash
pip install -r mcp-server/requirements.txt
python mcp-server/main.py
```

## Configure

The server talks to **your** database over stdio. Set these environment variables (or a `.env` file in the working directory):

| Variable | Required | Secret | Description |
|---|---|---|---|
| `DATABASE_URL` | yes | yes | Postgres connection string for your Supabase project (transaction pooler; database password, not the service_role key). `SUPABASE_DB_URL` is accepted as an alias. |
| `HEALTHKIT_USER_ID` | yes | no | UUID of the Supabase Auth user whose HealthKit rows to query. The server refuses to start if this is unset, not a UUID, or the `00000000-…` placeholder. |
| `HEALTH4AI_TZ` | no | no | IANA time zone for calendar-day buckets (default `UTC`). |
| `HEALTH4AI_WORKOUT_DETAILS_ENABLED` | no | no | Set to `true` to use `get_workout_details` (heart rate, running dynamics and steps for one workout). |
| `HEALTH4AI_WORKOUT_ROUTES_ENABLED` | no | no | Set to `true` to use `get_workout_routes` (GPS route and splits for one workout). |

The two workout tools also need the [optional workout tables](https://github.com/jefflitt1/health4ai/blob/main/supabase/optional/README.md) and
workout export turned on in the app. Without the setting they answer `feature_disabled`.

Full walkthrough: [docs/SETUP.md](https://github.com/jefflitt1/health4ai/blob/main/docs/SETUP.md).

## Run

After installing with pip:

```bash
health4ai
# or
python -m health4ai
```

Claude Desktop (`claude_desktop_config.json`) or Cursor (`~/.cursor/mcp.json`):

```json
{
  "mcpServers": {
    "health4ai": {
      "command": "health4ai",
      "env": {
        "DATABASE_URL": "postgresql://...",
        "HEALTHKIT_USER_ID": "<your auth user UID>"
      }
    }
  }
}
```

From a git clone, `"command": "python"` and `"args": ["/path/to/health4ai/mcp-server/main.py"]` still work.

Claude Code, at user scope so your database password stays out of project files:

```bash
claude mcp add --scope user health4ai \
  -e DATABASE_URL='postgresql://...' \
  -e HEALTHKIT_USER_ID='<your auth user UID>' \
  -- health4ai
```

From a git clone, end the command with `-- python /path/to/health4ai/mcp-server/main.py` instead.

The command, including the password, may stay in your shell history. Clear it after.

## What's new in 0.2.0

- Sleep: every night in the window is returned whole, and nights run noon to noon.
- Step totals, health summaries and the coaching brief no longer lose rows to fixed limits.
- Body weight is reported in kg by every tool.
- `get_workouts` returns laps, segments and pauses when the app exported them.
- New, off by default: `get_workout_details` and `get_workout_routes`, with per-km and per-mile splits.
- Works with a Netlify site's database as well as Supabase.

To upgrade, run this, then restart your AI app:

```bash
pip install --force-reinstall "git+https://github.com/jefflitt1/health4ai#subdirectory=mcp-server"
```

## License

MIT. See the repository [LICENSE](https://github.com/jefflitt1/health4ai/blob/main/LICENSE).
