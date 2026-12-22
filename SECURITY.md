# Security policy

health4ai handles health data, so security reports are welcome and come first.

## Report a problem

Use [**Report a vulnerability**](https://github.com/jefflitt1/health4ai/security/advisories/new) to send a private
report. Please do not open a public issue, and do not include real health data or working credentials.

Say what you found, how to reproduce it, and which version or commit you used.

## What is covered

The latest App Store release and the current `main` branch: the iOS app, the MCP server, the Supabase schema and Edge
Functions, the Netlify backend, and health4.ai.

## Where to look

| Question | Code |
|---|---|
| Does ingest check who is calling? | [`supabase/functions/healthkit-ingest/index.ts`](supabase/functions/healthkit-ingest/index.ts) |
| Can one user read another's rows? | [`supabase/bootstrap/002_health4ai_prod_rls.sql`](supabase/bootstrap/002_health4ai_prod_rls.sql), tested by [`scripts/verify_tenant_isolation.py`](scripts/verify_tenant_isolation.py) (creates and deletes two test users, so use a spare project) |
| What Google access does the app ask for? | [`ios/Health4AI/GoogleAuth.swift`](ios/Health4AI/GoogleAuth.swift) |
| What does the app declare to Apple? | [`ios/Health4AI/PrivacyInfo.xcprivacy`](ios/Health4AI/PrivacyInfo.xcprivacy) |
