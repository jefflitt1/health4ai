# Contributing to health4ai

Bug reports, data corrections and focused pull requests are all useful.

## Before you start

- **A bug or a small fix:** open a pull request, or an issue if you would rather not write code.
- **A new feature, destination or data type:** open an issue first so we can agree on the shape.
- **A security problem:** do not open an issue. See [SECURITY.md](SECURITY.md).

## Hard rules

- **No health4ai-operated server.** Data goes from the iPhone to a destination the user owns. A change that sends
  health data through a server run by this project will not be merged.
- **No real health data** in issues, fixtures, screenshots or logs. Use made-up values.
- **An empty result is not a zero.** iOS does not say when permission was denied, so missing data must be shown as missing.
- **New SQL tables need explicit grants.** Start from
  [`scripts/migration-templates/public_table.sql`](scripts/migration-templates/public_table.sql). A table customers install
  belongs in `supabase/bootstrap/`; then run `scripts/build_schema_sql.sh`. CI fails a table without a grant.

## Build the iOS app

You need a Mac with Xcode 27 or later (the app runs on iOS 17 and up, but one check for limited Health history needs the iOS 27 SDK to compile). No paid Apple account is
needed for the simulator:

```bash
git clone https://github.com/jefflitt1/health4ai.git
cd health4ai
xcodebuild build -project ios/Health4AI.xcodeproj -scheme Health4AI \
  -destination "generic/platform=iOS Simulator" CODE_SIGNING_ALLOWED=NO
```

Or open `ios/Health4AI.xcodeproj` and run the `Health4AI` scheme on a simulator. To run on your own iPhone, set your own
team and bundle identifier in Signing & Capabilities, and leave that change out of your pull request.

## Run the tests

| You changed | Run |
|---|---|
| `ios/` | The `Health4AI` scheme's tests on a simulator |
| Google Sheets or sync code in `ios/` | Also `ios/scripts/test_sheets_logic.sh`, `test_sync_position.sh` and `test_newly_readable_types.sh`, and with `python3`, `test_connection_attempt.py` and `test_ingest_payload.py` |
| `supabase/functions/healthkit-ingest/` | `deno test --allow-env --import-map supabase/functions/healthkit-ingest/test_import_map.json supabase/functions/healthkit-ingest/index_test.ts` |
| `scripts/` | `python3 -m unittest discover -s scripts/tests -p 'test_*.py'` |
| `mcp-server/` | `pip install -r requirements.txt pytest`, then `python -m pytest tests`, in `mcp-server/` |
| `backends/netlify/` | `pnpm install --frozen-lockfile`, `pnpm run typecheck`, `pnpm test`, in that folder |
| `web/` | `npm ci`, then `npm run build`, in `web/` |

## Pull requests

Keep each one to a single change and say what you ran. A fix should come with a test that fails without it. The
"Completion receipt" in the template is for the maintainer; fill in what you can and leave the rest.

By submitting a contribution, you confirm you have the right to share it and agree that it is licensed under this
project's [MIT License](LICENSE).

App Store releases are made by the maintainer, so a merged change reaches users with the next version.
