---
title: "Apple Health Privacy-First AI Integration: Your Data Never Leaves Your Database"
description: "How health4ai's architecture keeps your HealthKit data in your own Postgres instance — health4ai never sees it. Why this matters in 2026."
pubDate: 2026-07-28
slug: "apple-health-private-ai"
tags: ["privacy", "apple-health", "healthkit", "postgres", "supabase", "architecture", "data-ownership"]
draft: false
legacySetup: true
---

Health data is personal in a way that most other data isn't. Heart rate variability trends, sleep patterns, medication adherence, blood glucose readings — this is information about your body over time. The question of where it lives and who can see it deserves a direct answer.

Here's exactly how health4ai handles it.

## The Architecture

health4ai is two components:

**1. An iOS app** that reads from HealthKit on your iPhone and writes to a Supabase project you own. The app signs in with Supabase Auth and sends data over TLS to an Edge Function in your project. If you don't want a database, it can write to a Google Sheet in your own Drive instead. There is no health4ai server that receives your data.

**2. An MCP server** that runs as a local process on your Mac. It connects to your Postgres database and exposes your health data as tool calls for Claude Code, Cursor, or any client that can run a local MCP server. Again: no health4ai server. The MCP server talks directly to your database.

The flow is:

```
Apple Watch → HealthKit → health4ai iOS app → your Postgres database
                                                        ↑
                                           health4ai MCP server (local, on your Mac)
                                                        ↑
                                               Claude Code / Cursor
```

health4ai is not in this chain as a data processor. Your health data goes from your iPhone to your database. That's it.

## What health4ai Never Sees

- Your health metrics
- Your database credentials (the connection string stays in your local MCP config, and your Supabase sign-in goes only to your own project)
- Your query history
- Which AI tools you're calling
- Anything you ask Claude about your health

The iOS app sends your health data only to the destination you choose: your Supabase project, your own Netlify site, or Google if you use a Sheet. It doesn't phone home to a health4ai API. There's no analytics SDK. There's no telemetry.

## Your Database Choices and What They Mean

**Supabase (managed Postgres):** Your data lives in Supabase's infrastructure. Supabase operates under standard managed-service terms. Your data is in their data centers, but health4ai is not a processor — Supabase is your database provider, and you're the controller. If you're already using Supabase, the privacy posture is the same as any other data you store there.

**Neon, a Postgres container or another plain Postgres host:** Not supported. The app writes through a Supabase Edge Function, so these hosts can't receive its data ([why](/blog/healthkit-neon-postgres/)). An earlier version of this post said they would work. That was wrong. Technical users can run the whole Supabase stack on their own computer instead; see the [setup guide](https://github.com/jefflitt1/health4ai/blob/main/docs/SETUP.md).

## What About the AI?

When you query your health data in Claude Code, the tool call returns JSON from your Postgres database. That JSON — your actual health metrics — goes into the Claude API request as part of the conversation context. Anthropic's standard data handling terms apply.

If this is a concern, the Ollama path described in [the local setup guide](/blog/apple-health-ollama-local/) keeps the AI part on your Mac: the model runs locally and the MCP server hands it the data. Your data is still stored in your own Supabase project. The tradeoff is model capability.

For most developers, sending health metrics to the Claude API is acceptable — it's the same data you'd share with any health analytics service, and the analysis is why you're doing this. But you can keep the AI local if you prefer.

## No Account Required

health4ai doesn't have user accounts. You don't create a health4ai account to use the product. The user ID in your configuration (`HEALTHKIT_USER_ID`) is the ID of the user you created in your own Supabase project. health4ai never receives it.

This is deliberate. An account system would require health4ai to store at least an email address and a link between you and your database. We chose not to build that. There's nothing to subpoena.

## Open Source

The MCP server and the iOS app are both open source. You can read exactly what the app sends, what queries the server runs, and what data it returns.

If you're evaluating this for organizational use or building on top of it, the source is at [github.com/jefflitt1/health4ai](https://github.com/jefflitt1/health4ai).

## Practical Privacy Posture

For most people using health4ai:

- Apple Health data goes to their own Supabase project
- The MCP server runs on their Mac and never forwards data anywhere
- AI queries go to the Claude API with health data in context
- health4ai as a company sees none of it

For people who want maximum privacy:

- Ollama for local inference, so no AI provider sees the data
- A Supabase project that only they can sign in to

In both cases the data is stored in your Supabase project. What changes is whether an AI provider also sees it.

---

health4ai: free on the App Store.  
[Download on the App Store →](https://apps.apple.com/app/health4ai/id6783074944)
