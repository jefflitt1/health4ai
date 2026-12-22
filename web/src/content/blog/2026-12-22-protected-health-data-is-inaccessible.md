---
title: "What does \"Protected health data is inaccessible\" mean?"
description: "HealthKit error code 6 means the iPhone was locked when an app tried to read Health data. What to do, and how developers should retry."
pubDate: 2026-12-22
slug: "protected-health-data-is-inaccessible"
tags: ["healthkit", "troubleshooting", "background-sync", "apple-health", "health4ai"]
draft: false
---

**"Protected health data is inaccessible"** means your iPhone was locked when an app tried to read Health data. Nothing has been deleted, and it is not a permission problem. Unlock the phone, open the app, and let it sync again.

In a log, the full message is usually one line. It is split here to fit small screens:

```
Error Domain=com.apple.healthkit
Code=6
"Protected health data
is inaccessible"
```

Sources below were checked on December 21, 2026.

## Why a locked phone causes this

Apple encrypts Health data and limits when it can be opened. Its developer documentation says [this error occurs when an app queries HealthKit while the device is locked](https://developer.apple.com/documentation/healthkit/hkerror/code/errordatabaseinaccessible).

The cutoff is not instant. Apple's security guide says [access to Health data is given up 10 minutes after the device locks](https://support.apple.com/guide/security/sec88be9900f/web). So a sync that starts just after you lock the phone can work, while the same sync an hour later fails.

New readings are still saved while the phone is locked. Apple says they go into a temporary file and are merged with the rest of your Health data when you unlock.

## How to clear it

1. Unlock your iPhone.
2. Open the app that showed the error and keep it on screen while it syncs.
3. Check the time of the error. If it is from overnight, or from hours when the phone was in your pocket, it is probably an old message from a locked period.
4. If a newer sync worked, there is nothing to fix.

If the error comes back while the phone is unlocked and the app is open, restart the iPhone and try again. If it still appears, send the app's developer the time of the error and whether the phone was locked.

## What it is not

- **Not a denied permission.** When you deny an app access to read a type of Health data, Apple does not tell the app. [It sees only data it saved itself](https://developer.apple.com/documentation/healthkit/authorizing-access-to-health-data), which is often nothing, and gets no error like this one.
- **Not the 30-day limit in iOS 27.** That one shows up as [history that starts about a month ago](/blog/apple-health-export-only-30-days-ios-27/).
- **Not the "no data source available" error.** That is [a different HealthKit error, code 3](/blog/unable-to-invalidate-interval-no-data-source-available/), and unlocking the phone does not clear it.

## Why it often shows up overnight

iOS can wake an app in the background when new Health data arrives or when a refresh is due. Being woken does not unlock the data. If the phone is locked at that moment, the app is running but cannot read anything.

A [report about another health app](https://github.com/CodeWithCJ/SparkyFitness/issues/2851) shows the pattern. Four scheduled syncs in about a day each had 87 to 90 Health queries refused with this message. Two later syncs, started by new Health data instead of the schedule, worked.

This is also why no app can promise an exact overnight delivery time for Health data. If you need this morning's numbers, unlock the phone and open the app first.

## For developers: wait, do not fail

Treat this error as "try again after unlock":

- Check whether protected data is available before you start, and check again when an error comes back, because the phone can lock halfway through.
- Match the error by its domain and code, not by its text.
- Do not move your saved anchor or your "last synced" time forward.
- Do not show it as a permission problem.
- Retry when the device is unlocked and when the app returns to the foreground.

In the example below, `needsRetry` and `runSync()` stand for your own code. In `runSync()`, when `isLockedDeviceError(error)` is true, set `needsRetry = true` and keep your anchor. Call `syncIfUnlocked()` when the app returns to the foreground too.

```swift
import HealthKit
import UIKit

func isLockedDeviceError(_ error: Error) -> Bool {
    let e = error as NSError
    return e.domain == HKErrorDomain
        && e.code == HKError.Code.errorDatabaseInaccessible.rawValue
}

@MainActor
func syncIfUnlocked() {
    guard UIApplication.shared.isProtectedDataAvailable else {
        needsRetry = true
        return
    }
    runSync()
}

// In your app delegate:
func applicationProtectedDataDidBecomeAvailable(
    _ application: UIApplication
) {
    guard needsRetry else { return }
    needsRetry = false
    syncIfUnlocked()
}
```

The simulator does not show real locked-device behavior, so test this on a phone. health4ai is open source, and you can read [the check it uses](https://github.com/jefflitt1/health4ai/blob/main/ios/Health4AI/ProtectedHealthData.swift).

## How health4ai handles it

health4ai copies Apple Health data to a Google Sheet in your own Drive, or to your own database. Versions before 1.0.7 could report a locked phone as a failed sync for every type of data.

Since 1.0.7, the app is built to treat a locked phone as a wait:

- The Home screen says **Waiting for device unlock**.
- It does not record a successful sync that did not happen, and it does not skip the readings it could not reach.
- It tries again after you unlock, if iOS still has the app running. Otherwise it tries the next time you open the app, or when iOS wakes it while the phone is unlocked.

You will usually see that message only briefly, because opening the app starts another try. If it stays, switch to another app and come back to health4ai. For other sync problems, see the [troubleshooting guide](/blog/debug-health4ai-sync/).

health4ai is free: [Download on the App Store](https://apps.apple.com/app/health4ai/id6783074944).
