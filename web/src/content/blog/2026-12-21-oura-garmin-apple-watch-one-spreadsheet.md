---
title: "How do I get my Oura, Garmin and Apple Watch data into one spreadsheet?"
description: "Bring Oura, Garmin and Apple Watch data into one Google Sheet through the Health app. See what syncs, how overlaps work and when to export directly."
pubDate: 2026-12-21
slug: "oura-garmin-apple-watch-one-spreadsheet"
tags: ["oura", "garmin", "apple-watch", "google-sheets", "apple-health"]
draft: false
---

How do I get my Oura, Garmin and Apple Watch data into one spreadsheet? Use the Health app as the meeting point, then health4ai to save daily summaries to Google Sheets. For proprietary scores or separate device totals, use direct Oura and Garmin exports instead. The steps and sources below explain both routes.

## Connect the sources, then the Sheet

1. **Oura:** Open its menu, then Settings, Data sharing, Apple Health. Enable Connect to Health; enable Save Mindful Minutes to Health if wanted. In the Health app, open your profile, Privacy, Apps, Oura and choose categories. Gen3 and newer require an active membership for this integration; Gen2 does not. [Oura setup guide](https://support.ouraring.com/hc/en-us/articles/360025438734-Apple-Health-Integration).
2. **Garmin:** In Garmin Connect, use More, Settings, Connect Apps, Apple Health, Connect with Apple Health. Allow the categories you want. To change them later, use the Health app's profile, Apps and Services, Connect. Sync your device with Garmin Connect open in the foreground. [Garmin sharing guide](https://support.garmin.com/en-US/?faq=lK5FPB9iPF5PXFkIpFlFPA).
3. **Apple Watch:** Pair it with your iPhone. Activity and heart-rate data can flow directly into the Health app, without passing through Oura or Garmin. [Apple's guide](https://support.apple.com/en-us/108779).
4. **health4ai:** Install the [free app](https://apps.apple.com/app/health4ai/id6783074944), choose Google Sheet, tap Connect Google, grant Health access and sign in to Google. It creates a spreadsheet in your own Drive. Let the first sync finish, then open the Sheet. The [Sheets walkthrough](/blog/apple-health-to-google-sheets-health4ai/) covers setup.

## What reaches the Health app?

Oura lists active energy, heart rate at one-minute intervals, height, mindful minutes, nighttime respiratory rate, sleep duration/times/stages, steps, weight, workout routes and workouts. HRV and Readiness, Sleep and Activity scores are absent from its published export list. [Oura's shared types](https://support.ouraring.com/hc/en-us/articles/360025438734-Apple-Health-Integration).

Garmin lists active/resting energy, body fat, BMI, flights climbed, heart rate, sleep, steps, walking/running distance, water, weight and workouts. Body Battery and training scores are absent from that list. Workout GPS tracks do not transfer; timed activities send only high/low heart-rate values. Initial history reaches back up to two weeks. [Garmin's shared types and limits](https://support.garmin.com/en-US/?faq=lK5FPB9iPF5PXFkIpFlFPA).

Reaching the Health app does not mean reaching every Sheet column. health4ai's Daily tab has a fixed set of columns, not every available metric. For example, respiratory rate and water are not Daily columns.

## How the Sheet handles overlapping devices

The Daily tab has **one row per day, with no separate Oura, Garmin or Apple Watch columns**. It is a combined daily record. Here is what the iOS code calculates:

| Daily fields | How readings become one value |
|---|---|
| Steps, walking/running distance, active energy, exercise minutes, flights climbed | HealthKit cumulative totals, using its merged handling of overlapping sources rather than adding each device's total |
| Resting heart rate, average heart rate, HRV | Daily averages of available readings, not a separate average for each device |
| Weight, VO2 max | Most recent reading that day |
| Sleep and in-bed hours | Overlapping intervals merged, so the same minutes count once; a noon-to-noon window groups the night |
| Workout count and minutes | Count of workout records and sum of their durations; separate recordings of the same session can both count |
| Stand hours | Count of Apple Watch hours marked as stood |

health4ai relies on [HealthKit's merged statistics](https://developer.apple.com/documentation/healthkit/hkstatistics) for the quantity totals. It does not choose one preferred brand for all metrics. A combined average also cannot tell you whether two devices agreed.

## Limits to check before relying on a chart

Compare a few finished days with your source apps before charting months. Start with dates when you wore just one device, then dates with overlap. A blank cell is not zero, and today's row may be incomplete.

Background sync is best effort because iOS decides when apps run. Open health4ai to prompt a catch-up. Data must first reach the Health app and be shared with health4ai; the app cannot recover vendor data that never arrived there.

Keep manually imported scores and notes on another tab. Each sync rewrites recent days in columns A through P, and a rebuild rewrites them all. This is data organization, not medical advice.

## Can I compare devices inside the same Sheet?

For sleep, turn on **Sleep stages** under What to save. It keeps individual sleep records with a Source column, including overlapping records from different sources. It is off by default. The **Workouts** tab, which is on by default, also retains Source and Workout ID. Repeated syncs skip existing workout IDs, but different IDs for the same real-world session remain separate records.

For separate daily steps or heart-rate totals by device, use native exports and build your own columns. The Daily tab cannot provide that comparison.

## How do I keep proprietary scores?

Use the vendors' direct routes. Oura offers a CSV download through Membership Hub, including without an active membership. Its [membership guide](https://support.ouraring.com/hc/en-us/articles/4409086524819-Oura-Membership) confirms this; its [export instructions](https://support.ouraring.com/hc/en-us/articles/360025441594-Export-Share-Your-Oura-Data) say to choose Export data, then Request your data. Download preparation can take up to ten days. For a custom integration, [Oura's API](https://cloud.ouraring.com/v2/docs) documents daily readiness, sleep and activity scores. API access requires an active membership, unlike the CSV download.

Garmin provides activity-summary CSVs, report CSVs, daily wellness FIT files and a full account-data request. Start with Reports for an available category, or request the full archive through Account Data Management. Garmin says the archive link usually arrives within 48 hours but can take up to 30 days. An activity CSV is not a complete wellness export. [Garmin's export instructions](https://support.garmin.com/en-US/?faq=W1TvTPW8JZ6LfJSfK512Q8).

If a Garmin proprietary score is essential, check the received files before choosing your workflow. These instructions do not establish a dedicated CSV export for every score. Native exports suit that requirement better than expecting health4ai to reconstruct missing scores.

## How do I combine direct exports with the daily rows?

Keep each import on its own tab. Normalize dates and units, label columns by source, then match dates into a comparison tab. Check whether a sleep date means bedtime or wake-up day before joining it. Keep original files so you can revisit a mismatch.

## Where does health4ai send the data?

The default is your Google Sheet, using the narrow `drive.file` Google scope. There is no health4ai account or shared health4ai health-data server. Optional destinations are your own Supabase-backed Postgres database or Netlify backend. The MCP server uses the database route, not the Sheet. The app and MCP server are MIT open source. See [how it works](/how-it-works/) and [privacy](/privacy/).
