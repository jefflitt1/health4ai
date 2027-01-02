# Changelog

What changed in each App Store version of the health4ai iPhone app. Dates are when the version became available.
The MCP server, database schema and Netlify backend ship from `main`, so pull the latest to update them.

## Next version

On `main`, for the version after 1.0.13.

- Google Sheets: add a **Running dynamics** switch under **What to save** (off by default) to include average running
  power, stride length, ground contact time and vertical oscillation on new **Workout metrics** rows.
- Google Sheets: add an optional **Blood pressure** tab with one row per reading (date, time, systolic, diastolic,
  source and record ID). Off by default; turn it on under **What to save**.
- Google Sheets: if you delete the **Sleep stages** tab and the sync that refills it is cut off, the next sync now adds
  your whole history again instead of only the last week.

## 1.0.13 (2026-12-30)

- The logo plays one short heartbeat when you open the app, and when you tap it on the welcome screen. Off when Reduce
  Motion is on.
- Google Sheets: add a **Workout metrics** tab with each workout's average cadence and its average and maximum heart rate.
  Off by default; turn it on under **What to save**.

## 1.0.12 (2026-12-22)

1.0.11 was not released.

- Google Sheets sync resumes when the nutrition columns have row limits, and copes better with sheets you have edited.
- Sheet dates always use the Gregorian calendar. If an earlier version saved your sheet's dates in another calendar, sync
  pauses and asks you to create a new sheet. The original stays in your Drive.

## 1.0.10 (2026-12-21)

- Add daily calories, protein, fat, carbs and fiber to the Google Sheet. Off by default; turn it on under **What to save**
  to include up to 10 years of available history.

## 1.0.9 (2026-12-01)

- Fixed a crash when turning on manual workout route export.

## 1.0.8 (2026-11-21)

- A metric you switch on after the first import now gets its full history automatically.
- **Import Full History** is on the Home screen.
- Optional and off by default: export a run's heart rate, running dynamics and steps, and separately its GPS route, to your
  own Supabase project.

## 1.0.7 (2026-11-17)

- Sync to a Netlify site you deploy and control.
- Database workout exports keep the workout identifier, laps, segments, pauses and resumes.
- Sync waits while the iPhone is locked and retries after unlock.
- Added alcohol consumption.
- Better handling when you switch destinations or sign out during setup.

## 1.0.6 (2026-11-09)

- Optional: import rides from an indoor bike that runs a ride server on your home Wi-Fi.
- Added sleeping wrist temperature and breathing disturbances (iOS 18 and later).
- Google Sheets: numbers are saved as numbers, and a Google server error no longer adds duplicate rows.
- Reliability fixes for opening the app, sign-in, background sync and **Erase Local Data**.

## 1.0.5 (2026-10-26)

- Fixed database syncs where some metrics never arrived. If Apple Health refuses certain hours, sync keeps going and fills
  them in later.

## 1.0.4 (2026-10-21)

- Choose which kinds of data your Google Sheet keeps.
- Added a **Sleep stages** tab.
- If Apple Health refuses a day, sync keeps going and lists the skipped days.

## 1.0.3 (2026-10-10)

- Fixed a first Google Sheets sync that said "No health data found" for people who had data.

## 1.0.2 (2026-10-08)

- New installs start with Google Sheets.
- iOS 27: older history is imported to your database if you first shared only recent data and later share all of it.
- Setup screens are easier to read at larger text sizes.

## 1.0.1 (2026-10-03)

- Save to Google Sheets, with no database needed.
- Added Sync History, Your Sources, a setup checklist and copy-paste AI client setup.

## 1.0 (2026-09-24)

- First App Store release.
