---
title: "Every Way to Get Apple Health Data into an AI in 2026 — Compared"
description: "A fair comparison of six approaches for connecting HealthKit to an AI: native connectors, Health Auto Export, VitalTrends, Open Wearables, Health Bridge, and health4ai."
pubDate: 2026-06-23
slug: "apple-health-ai-compared"
tags: ["apple-health", "healthkit", "mcp", "comparison", "health-auto-export", "supabase"]
draft: false
legacySetup: true
---

The fundamental problem is simple: Apple has no server-side HealthKit API. Your health data lives on your device. There is no endpoint you can call to fetch someone's step count or HRV trend. Every solution in this space is working around the same constraint, and the approach each one takes determines what you can and can't do.

Here's a direct comparison of the options available today.

## The Core Constraint

HealthKit is on-device only by design. Third-party apps can request permission to read your Health data on your iPhone, but that access is sandboxed to the device. Nothing in Apple's ecosystem provides a way to push HealthKit data to a server without an iOS app with explicit user permission.

This means every approach in this list requires either: (a) an iOS app that reads from HealthKit and sends data somewhere, or (b) a manual export of your Health data XML file. There's no shortcut.

## Approach 1: Native AI Connectors (Claude, ChatGPT)

> **Updated December 22, 2026.** An earlier version said Claude's Apple Health access worked on the claude.ai website and was free. [Anthropic's help page](https://support.claude.com/en/articles/11869619-use-claude-with-ios-apps) describes it for the Claude app on iPhone, on paid plans in the US.

Both Anthropic and OpenAI let you connect Apple Health to their own products. Anthropic's launched in January 2026.

**What it does:** In the Claude app on iPhone, you can let Claude read Apple Health. It can then use your health data when you ask about it in a chat. It is in beta, for Pro, Max and Ultra plans in the US.

**The gap:** These are features of each company's own apps. They do not extend to Claude Code, the Claude API, MCP clients, or other automation. If you run Claude Code in your terminal, build n8n workflows, or call the Anthropic API directly, the native connector is invisible. The bridge doesn't reach.

This is the single most common misunderstanding in this space. A developer who uses Apple Health in the Claude app reasonably assumes their Claude Code environment has the same access. It doesn't. Claude Code uses the MCP protocol for data access, and the app's Health access isn't an MCP server.

**Who this is for:** Non-developers using Claude's iPhone app or ChatGPT.

## Approach 2: Health Auto Export

A well-established HealthKit export app with an MCP server. In the US App Store on December 20, 2026, the free tier had widgets and charts, Basic was $2.99 once for manual export, and Premium was $1.99 a month, $6.99 a year or $24.99 for life for automatic export.

**What it does:** Exports HealthKit data in various formats, by hand or automatically to places like Google Drive, Dropbox or a REST API. Its MCP server runs on your iPhone or your Mac. The [connection guide](https://help.healthyapps.dev/en/health-auto-export/automations/server-connection/) recommends HTTP, with HTTPS as an option.

**The constraint:** The MCP server is local. On the iPhone it needs the app open, the phone unlocked and your AI client on the same local network. On the Mac it is for apps on that same Mac, using data synced to it. If you run Claude Code on a remote machine, neither is set up for that. The automatic exports do not depend on your local network.

Background timing is up to iOS, as it is for any iOS app, including health4ai. Health Auto Export's [help pages](https://help.healthyapps.dev/en/health-auto-export/automations/) say the sync frequency is a desired cadence and that automations run only while the phone is unlocked.

**Who this is for:** People who want a range of export formats and destinations, or whose AI client runs on their own Mac or home network.

## Approach 3: VitalTrends

A subscription app ($5/month) focused on health trend analysis with AI integration.

**What it does:** Syncs HealthKit data and provides AI-powered trend analysis within the app.

**The constraints:** Available via TestFlight only — not on the App Store as of this writing. Closed source. Uses `BGProcessingTask` for background sync, which iOS schedules opportunistically — typically once per day, not on every new sample. If you want data in your AI client at query time (not a day stale), this architecture has a ceiling.

**Who this is for:** Users comfortable with TestFlight beta software who want a polished in-app experience and aren't trying to connect to an external AI client.

## Approach 4: Open Wearables

An open-source project that handles multi-device health data including HealthKit, Oura, and Garmin.

**What it does:** A self-hosted system (Docker) that collects data from multiple wearable sources and provides a unified API. Genuinely useful architecture for anyone with hardware from multiple brands.

**The constraints:** No App Store app — getting the HealthKit component running requires a Discord TestFlight invite and then setting up the Docker stack yourself. For a developer comfortable with self-hosting, this is manageable. For most people, the barrier is real.

**Who this is for:** Developers with multiple wearable devices who are comfortable with Docker and self-hosting, and want a unified data layer across brands.

## Approach 5: Health Bridge (Alex Morris)

A free, open-source tool that syncs HealthKit data directly to a Postgres database.

**What it does:** Handles the iOS → Postgres sync correctly. This is the right architecture — your data in your own database.

**The gap:** No MCP server. No AI integration layer. You get data in Postgres, but you have to build everything on top of that yourself — the MCP server, the query tools, the schema. If you're comfortable doing that, it's a solid foundation. If you want to go from zero to querying your health data in Claude Code without building the tooling, you're missing the second half.

**Who this is for:** Developers who want raw HealthKit → Postgres sync and plan to build their own integration layer on top.

## Approach 6: health4ai

Full-stack: iOS app + MCP server + schema, built as a system.

**What it does:** The iOS app registers `HKObserverQuery` listeners for each metric type — when Apple Watch records new data, HealthKit pushes it to the app, which writes it to your Postgres database. HealthKit can wake the app when new data arrives, so it does not rely only on a schedule. iOS still decides the exact timing.

The MCP server's tools cover everything from a daily snapshot (`get_daily_snapshot(date)`) to long-term trend analysis (`get_long_term_trend(metric, months)`) to arbitrary metric queries (`query_metric(metric_type, days)`). It runs on your Mac and connects to any MCP-compatible client — Claude Code, Cursor, Ollama via mcphost.

The first import covers the last year. You can choose **Everything** in the app to import older history, which needs a paid Supabase project for most Apple Watch users. The database-as-store architecture means queries aren't limited by what the iOS app can return in real time.

**Who this is for:** Developers who want the complete pipeline — sync, persistence, and AI-queryable tools — without assembling the pieces manually.

## Summary Table

| Solution | App Store | Remote Access | MCP Server | Background Sync Method | Database | Price |
|---|---|---|---|---|---|---|
| Claude's iPhone app | Yes | In-app only | No | Not stated | Not stated | Pro, Max or Ultra plan (US) |
| Health Auto Export | Yes | Exports yes, MCP no | Yes (local) | Not stated | None (files or your API) | Free tier; exports from $2.99 |
| VitalTrends | TestFlight | In-app only | No | BGProcessingTask | Proprietary | $5/mo |
| Open Wearables | No (Discord TF) | Yes (self-hosted) | No | Varies | Self-hosted | Free |
| Health Bridge | No | Yes | No | HKObserverQuery | Your Postgres | Free |
| health4ai | Yes | Yes | Yes | HKObserverQuery | Your Postgres | Free |

## Which Should You Use?

If you use Claude's iPhone app or ChatGPT and don't need developer-level access: the native connectors are fine.

If you're a developer working in Claude Code, building n8n workflows, or querying the Anthropic API: the native connectors won't reach you. You need an MCP server backed by a database.

If you already self-host everything and have multiple wearables: Open Wearables is worth evaluating.

If you want the iOS → Postgres → MCP pipeline working without assembling it from scratch, health4ai covers the full stack.

---

health4ai: free on the App Store.  
[Download on the App Store →](https://apps.apple.com/app/health4ai/id6783074944)
