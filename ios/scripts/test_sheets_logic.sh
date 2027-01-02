#!/usr/bin/env bash
# Off-device tests for the Google Sheets destination: its logic and sync order against fakes, and
# the real SheetsClient against an in-memory Google (FakeGoogle.swift). No request leaves the Mac.
# Usage: ios/scripts/test_sheets_logic.sh            # run the checks
#        ios/scripts/test_sheets_logic.sh --mutants  # prove each guarded behaviour fails when broken
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
SRC="$HERE/../Health4AI/SheetsLogic.swift"
SYNC="$HERE/../Health4AI/SheetsSync.swift"
SLEEP="$HERE/../Health4AI/SheetsSync+SleepStages.swift"
CLIENT="$HERE/../Health4AI/SheetsClient.swift"
SYNCTESTS="$HERE/SheetsSyncTests.swift"
TESTS="$HERE/SheetsLogicTests.swift"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

run() { # $1 = logic, $2 = sync, $3 = sleep stages, $4 = client file. Exit 2 = did not build (never a killed mutant).
  # Top-level test code is only legal in a file named main.swift.
  cp "$TESTS" "$WORK/main.swift"
  cp "$1" "$WORK/SheetsLogic.swift"; cp "$2" "$WORK/SheetsSync.swift"; cp "$3" "$WORK/SheetsSleep.swift"; cp "$4" "$WORK/SheetsClient.swift"
  cp "$SYNCTESTS" "$WORK/SheetsSyncTests.swift"; cp "$HERE/SheetsServerTests.swift" "$HERE/FakeGoogle.swift" "$WORK/"
  xcrun swiftc -O -D H4A_SHEETS -o "$WORK/t" "$WORK/SheetsLogic.swift" "$WORK/SheetsSync.swift" "$WORK/SheetsSleep.swift" \
    "$WORK/SheetsClient.swift" "$WORK/SheetsSyncTests.swift" "$WORK/SheetsServerTests.swift" "$WORK/FakeGoogle.swift" "$WORK/main.swift" 2>"$WORK/build.log" || { cat "$WORK/build.log"; return 2; }
  "$WORK/t"
}

# These files need HealthKit or SwiftUI, so they are not compiled here: check the wiring as text.
if grep -nE 'Calendar(\??) = \.current|calendar: \.current' "$HERE/../Health4AI/SheetsSink.swift" "$HERE/../Health4AI/DailySummaryBuilder.swift" \
  "$HERE/../Health4AI/SheetsDestinationView.swift"; then
  echo "FAIL: sheet dates must use DayKey.sheetCalendar, never the phone's calendar"; exit 1
fi

if [ "${1:-}" != "--mutants" ]; then
  run "$SRC" "$SYNC" "$SLEEP" "$CLIENT"
  exit $?
fi

# Each mutant breaks one behaviour; the suite must FAIL on every one.
mutate() { # name, old, new, [sync|sleep|client] - mutates SheetsLogic.swift unless a 4th arg names another file
  local name="$1" old="$2" new="$3" target="$SRC"
  [ "${4:-}" = sync ] && target="$SYNC"
  [ "${4:-}" = sleep ] && target="$SLEEP"
  [ "${4:-}" = client ] && target="$CLIENT"
  python3 - "$target" "$WORK/m.swift" "$old" "$new" <<'EOF'
import sys
src, out, old, new = sys.argv[1:]
s = open(src).read()
assert s.count(old) == 1, f"mutant anchor not unique: {old!r}"
open(out, "w").write(s.replace(old, new))
EOF
  local rc=0
  case "${4:-}" in
    sync)  run "$SRC" "$WORK/m.swift" "$SLEEP" "$CLIENT" >/dev/null 2>&1 || rc=$? ;;
    sleep) run "$SRC" "$SYNC" "$WORK/m.swift" "$CLIENT" >/dev/null 2>&1 || rc=$? ;;
    client) run "$SRC" "$SYNC" "$SLEEP" "$WORK/m.swift" >/dev/null 2>&1 || rc=$? ;;
    *)     run "$WORK/m.swift" "$SYNC" "$SLEEP" "$CLIENT" >/dev/null 2>&1 || rc=$? ;;
  esac
  if [ "$rc" -eq 0 ]; then echo "MUTANT SURVIVED: $name"; survivors=$((survivors+1))
  elif [ "$rc" -eq 2 ]; then echo "MUTANT DID NOT BUILD (invalid mutant, not a kill): $name"; survivors=$((survivors+1))
  else echo "mutant killed: $name"; fi
}
survivors=0
mutate "sleep sums instead of union"  'if let cur = current, interval.start <= cur.end {' 'if false, let cur = current, interval.start <= cur.end {'
mutate "sleep not clipped"            '.compactMap { $0.intersection(with: window) }' '.compactMap { Optional($0) }'
mutate "window midnight not noon"     'bySettingHour: 12' 'bySettingHour: 0'
mutate "upsert row off by one"        'rowForDate[key] = i + 2' 'rowForDate[key] = i + 1'
mutate "upsert appends unsorted"      'for row in rows.sorted(by: { ($0.first ?? "") < ($1.first ?? "") }) {' 'for row in rows {'
mutate "missing data written as 0"    'guard let value, value.isFinite else { return "" }' 'guard let value, value.isFinite else { return "0" }'
mutate "pkce challenge not hashed"    'base64url(Data(SHA256.hash(data: Data(verifier.utf8))))' 'base64url(Data(verifier.utf8))'
mutate "days step by 86400s"          'day = calendar.date(byAdding: .day, value: 1, to: day)!' 'day = day.addingTimeInterval(86_400)'
mutate "serial epoch off by one"      'DateComponents(year: 1899, month: 12, day: 30)' 'DateComponents(year: 1899, month: 12, day: 31)'
mutate "formula text not neutralized" 'guard let first = value.first, "=+-@".contains(first) else { return value }' 'guard let first = value.first, "@".contains(first) else { return value }'
mutate "sweep start swallows query errors" 'if let date = try result.get(), date < earliest' 'if let date = (try? result.get()) ?? nil, date < earliest'
mutate "grid never grows"             'currentRows >= needed ? 0 : needed + headroom - currentRows' '0'
mutate "workout name left raw"        'return out.isEmpty ? id : out' 'return id'
mutate "old sheet never rebuilt"      'lastWrittenDay != nil && (historyVersion ?? 0) < current' 'false'
mutate "rebuild repeats forever"      '(historyVersion ?? 0) < current' '(historyVersion ?? 0) <= current'
mutate "rebuild ignores a late start"  'if let firstHeld = DateKeys.earliestHeld(existing), DayKey' 'if false, let firstHeld = DateKeys.earliestHeld(existing), DayKey' sync
mutate "rebuild runs in background"    'if allowRebuild, !RebuildBackoff' 'if !RebuildBackoff' sync
mutate "refused rebuild not reported"  'result.rebuildSkipped = rebuildRefused' '' sync
mutate "rebuild never marks version"   'progress.historyVersion = HistoryVersion.current
                    progress.rebuildNotBefore = nil' 'progress.rebuildNotBefore = nil' sync
mutate "no up-front grid growth"       'needed: existing.count + 1 + days, headroom: Self.gridHeadroom)' 'needed: 1, headroom: 0)' sync
mutate "rebuild drops stale tail"      'if !stale.isEmpty {' 'if false {' sync
mutate "rebuild skips about rewrite"   'if !rebuildExtras.isEmpty {
            _ = try await api.ensureTab(spreadsheetId: id, title: SheetTabs.about)
            try await api.writeRanges(spreadsheetId: id, rebuildExtras)' 'if false {
            _ = try await api.ensureTab(spreadsheetId: id, title: SheetTabs.about)
            try await api.writeRanges(spreadsheetId: id, rebuildExtras)' sync
mutate "workouts not merged"           'added = try await addWorkouts(id: id, from: start, today: today, progress: &progress, persist: persist)' '' sync
mutate "raw workout names left"        'try await tidyWorkoutNames(id: id)   // only here' '// only here' sync
mutate "failed rebuild not backed off" 'progress.rebuildNotBefore = now.addingTimeInterval(RebuildBackoff.interval)
                progress.rebuildFailed = true
                persist(progress)
                throw error' 'progress.rebuildFailed = true
                throw error' sync
mutate "backoff ignored"               'allowRebuild, !RebuildBackoff.isBlocked(notBefore: progress.rebuildNotBefore, now: now),' 'allowRebuild,' sync
mutate "daily written in one request"  'static let writeChunkRows = 800' 'static let writeChunkRows = 100000' sync
mutate "stale clear wipes any text"    'guard row > keptRows, isKey(raw.trimmingCharacters(in: .whitespaces)) else { continue }' 'guard row > keptRows else { continue }'
mutate "stray keys steer the guard"    'minYear: Int = 2000' 'minYear: Int = 0'
mutate "cancel treated as failure"     'throw CancellationError()   // iOS took' 'throw Injected()   // iOS took' sync
mutate "empty first chunk fails the sweep" 'guard chunkEnd < today else {
                    throw SheetsError.noHealthData(checked: Self.checkedRange(start, today, calendar: calendar))
                }' 'throw SheetsError.noHealthData(checked: "")' sync
mutate "empty history reported as synced" 'guard chunkEnd < today else {
                    throw SheetsError.noHealthData(checked: Self.checkedRange(start, today, calendar: calendar))
                }
                chunkStart' 'chunkStart' sync
mutate "sleep night midnight-based"    'value: 12, to: start)!, calendar: calendar)' 'value: 0, to: start)!, calendar: calendar)'
mutate "sleep stage names swapped"     'case 4: return "Deep"' 'case 4: return "REM"'
mutate "sleep tail reads typed text"   'if DateKeys.isKey(night), night >= key { return i + 2 }' 'if night >= key { return i + 2 }'
mutate "sleep stages on by default"    'var saveSleepStages = false' 'var saveSleepStages = true' sync
mutate "sleep records not deduped"     '.filter { !known.contains($0[SleepStageLayout.idIndex]) }' '.filter { _ in true }' sleep
mutate "sleep overlap only two nights" 'static let sleepOverlapDays = 7' 'static let sleepOverlapDays = 2' sleep
mutate "sleep progress never advances" 'progress.sleepStagesThrough = DayKey.string(for: chunkEnd, calendar: calendar)' '' sleep
mutate "deleted sleep tab not refilled" 'progress.sleepStagesThrough = nil
            persist(progress)' 'persist(progress)' sleep
mutate "sleep refill not saved first"  'progress.sleepStagesThrough = nil
            persist(progress)' 'progress.sleepStagesThrough = nil' sleep
mutate "sleep header not written"      'try await api.writeRanges(spreadsheetId: id, header)' '' sleep
mutate "header only on a new tab"      'if progress.sleepStagesThrough == nil {
            // Written' 'if false {
            // Written' sleep
mutate "late choice ignored"           'let latest = latestChoices?() ?? SaveChoiceFlags' 'let latest = Optional<SaveChoiceFlags>.none ?? SaveChoiceFlags' sync
mutate "catch-up never reported done"  'result.workoutsCaughtUp = true' '' sync
mutate "sleep appended in one request" 'static let appendChunkRows = 2000' 'static let appendChunkRows = 1000000' sleep
mutate "empty sleep marked done"       'guard let oldest = try await source.oldestSleepRecord() else { return 0 }' 'guard let oldest = try await source.oldestSleepRecord() else { progress.sleepStagesThrough = DayKey.string(for: today, calendar: calendar); return 0 }' sleep
mutate "workouts off ignored"          'private var mergeRecentWorkouts: Bool { saveWorkouts && !workoutsCatchUp }' 'private var mergeRecentWorkouts: Bool { !workoutsCatchUp }' sync
mutate "workouts catch-up ignored"     'if latest.workouts && latest.workoutsCatchUp {' 'if false {' sync
mutate "workouts appended in one request" 'try await appendInPieces(id: id, range: "\(tab)!A:H", rows: fresh, ids: (range: "\(tab)!H2:H", index: 7))' 'try await api.append(spreadsheetId: id, range: "\(tab)!A:H", rows: fresh)' sync
mutate "range refusal not split"       '} catch let error where splittable(error) {' '} catch let error where false && splittable(error) {'
mutate "split stops at whole range"    'guard days.count > 1 else { out.failedDays.append(days[0]); return }' 'out.failedDays += days; return'
mutate "single refused day thrown"     'guard days.count > 1 else { out.failedDays.append(days[0]); return }' 'guard days.count > 1 else { throw error }'
mutate "unread not saved per chunk"    'progress.unreadDays = Set(progress.unreadDays).union(chunk.unread.values.joined()).sorted()' '' sync
mutate "split swallows other errors"   'out.parts.append((days, try await query(days)))' 'if let v = try? await query(days) { out.parts.append((days, v)) } else { out.failedDays += days }'
mutate "unread cells not reported"     'result.daysWritten += rows.count
            result.addUnread(chunk.unread)' 'result.daysWritten += rows.count' sync
mutate "retry result ignored"          'let chunk = try await source.dailyRows(from: day, through: day)
            result.addUnread(chunk.unread)' 'let chunk = try await source.dailyRows(from: day, through: day)' sync
mutate "rebuild unread not reported"   'unread.addUnread(chunk.unread)' '' sync
mutate "unread days never retried"     'try await retryUnread(id: id, before: start, existing: existing, progress: &progress, result: &result)' '' sync
mutate "retried rows not written"      'if !ranges.isEmpty { try await api.writeRanges(spreadsheetId: id, ranges) }' '' sync
mutate "unreached retries dropped"     '.union(earlier.dropFirst(tried.count))' '' sync
mutate "retries unbounded"             'static let unreadRetriesPerPass = 30' 'static let unreadRetriesPerPass = 100000' sync
mutate "refused-only chunk skipped"    'if pendingFirstWrite, !Self.hasData(rows), chunk.unread.isEmpty {' 'if pendingFirstWrite, !Self.hasData(rows) {' sync
mutate "refused cells blank good data" 'guard !refused.isEmpty else { return [(' 'guard false else { return [(' sync
mutate "rebuild blanks held values"    'try await keepHeldValues(id: id, refused: refused, in: &daily)' '' sync
mutate "rebuild holds by position"     'for (i, key) in existing.enumerated() where i < values.count && !values[i].isEmpty { byDay[key] = values[i] }' 'for (i, key) in daily.map({ $0[0] }).enumerated() where i < values.count && !values[i].isEmpty { byDay[key] = values[i] }' sync
mutate "rebuild fills unheld refused"  'if let value = held[col]?[daily[i][0]] { daily[i][col] = value }' 'daily[i][col] = held[col]?[daily[i][0]] ?? "100"' sync
mutate "rewrite ignores refused cols"  'var kept = chunk.refusedColumns(on: update.values[0])' 'var kept = Set<Int>()' sync
mutate "5xx append resent blind"      '500...599 where attempt < maxRetries && replay == .safe:' '500...599 where attempt < maxRetries:'
mutate "refused 403 forgets sheet"     'case .refused: return .fail(status: 403)' 'case .refused: return .spreadsheetMissing'
mutate "scope 403 forgets sheet"       'case .scopeMissing: return .accessRevoked' 'case .scopeMissing: return .spreadsheetMissing'
mutate "403 with a reason read as gone" 'if details.isEmpty, legacy.allSatisfy' 'if true, legacy.allSatisfy'
mutate "numbers sent as text"          '&& SheetCell.isPlainDecimal(cell) ? NSDecimalNumber(string: cell) : cell' '&& false ? NSDecimalNumber(string: cell) : cell'
mutate "partial row offset ignored"    'numeric.contains(start.column + j)' 'numeric.contains(j)'
mutate "typed text sent as number"     '$0.allSatisfy { ("0"..."9").contains($0) }' '$0.allSatisfy { $0 != " " }'
mutate "held values read as displayed" 'try await api.readValueColumn(spreadsheetId: id, range: "\(SheetTabs.daily)!\(letter)2:\(letter)")' 'try await api.readColumn(spreadsheetId: id, range: "\(SheetTabs.daily)!\(letter)2:\(letter)")' sync
mutate "append retry resends all rows" 'pending = pending.filter { !present.contains($0[ids.index]) }' 'pending = pending.filter { _ in true }' sleep
mutate "append 5xx not retried"        'catch let error where SheetsResponse.isServerError(error) && retries' 'catch let error where false && retries' sleep
mutate "append retries unbounded"      'static let appendServerRetries = 2' 'static let appendServerRetries = 3' sleep
mutate "stored keeps padding zeros"    'while out.hasSuffix("0") { out.removeLast() }' ''
mutate "moved floor refuses rebuild"   'held < start { start = held }' 'false, held < start { start = held }' sync
mutate "headings wait for the rebuild" 'var header = needsNutrition ? addedHeader : []' 'var header = false ? addedHeader : []' sync
mutate "headings rewritten every pass" 'var header = needsNutrition ? addedHeader : []' 'var header = addedHeader' sync
mutate "reservation omitted" 'try await api.reserveNutritionColumns(spreadsheetId: id, allowInsert: needsNutrition && !previouslyReserved)' 'try Task.checkCancellation()' sync
mutate "row limits read as moved columns" '(existing.range ?? [:]).filter { columns.keys.contains($0.key) }' '(existing.range ?? [:])'
mutate "moved columns accepted" 'guard recorded == columns else { throw SheetsError.columnsChanged }' 'guard recorded["sheetId"] == tab.sheetId else { throw SheetsError.columnsChanged }'
mutate "chart tab breaks growth"       'let gridProperties: Grid?   // absent for a chart on its own tab' 'let gridProperties: Grid?
                    enum CodingKeys: CodingKey { case sheetId, title, gridProperties }
                    init(from d: Decoder) throws {
                        let c = try d.container(keyedBy: CodingKeys.self)
                        sheetId = try c.decode(Int.self, forKey: .sheetId); title = try c.decode(String.self, forKey: .title)
                        gridProperties = try c.decode(Grid.self, forKey: .gridProperties)
                    }' client
mutate "tab height assumed"            'if lastRow > gridRows {' 'if lastRow > max(gridRows, 1000) {' sync
mutate "phone calendar used for dates" 'var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = .current' 'var calendar = Calendar(identifier: .buddhist)
        calendar.timeZone = .current'
mutate "wrong-calendar sheet synced"   'phone: phoneCalendar) { throw SheetsError.wrongCalendar }' 'phone: phoneCalendar) { }' sync
mutate "renamed Daily read as deleted" 'if let range = marked?.range,' 'if false, let range = marked?.range,'
mutate "daily tab matched by case"     'a.caseInsensitiveCompare(b) == .orderedSame' 'a == b' sync
mutate "named range must have a range" 'let range: [String: Int]? }' 'let range: [String: Int] }'
mutate "deleted workouts tab not added" 'if try await api.ensureTab(spreadsheetId: id, title: tab) {
            progress.workoutsRefill = true' 'if false {
            progress.workoutsRefill = true' sync
mutate "workouts refill only recent"   'progress.workoutsRefill ? floor : start' 'start' sync
mutate "workouts refill never ends"    'progress.workoutsRefill = false' '' sync
mutate "workouts header not repaired"  'if ids.isEmpty && dates.isEmpty {' 'if false {' sync
mutate "missing IDs refill the tab"    'if ids.isEmpty && dates.isEmpty {' 'if ids.isEmpty {' sync
mutate "rows without IDs added twice"  'if !fresh.isEmpty && !withoutID.isEmpty {' 'if false {' sync
mutate "IDs missing at the bottom"     '($0 >= ids.count || UUID(uuidString: ids[$0]) == nil)' '($0 < ids.count && UUID(uuidString: ids[$0]) == nil)' sync
mutate "notes read as workout IDs"    'UUID(uuidString: ids[$0]) == nil' 'ids[$0].isEmpty' sync
mutate "typed number read as a date"  'guard (1..<2_958_466).contains(serial) else' 'guard serial.isFinite, serial >= 1 else'
mutate "stored start time misread"     'return "\(day) \(Int((fraction * 1440).rounded()))"' 'return "\(day) 420"'
mutate "typed start time unbounded"   '(0..<24).contains(parts[0]), (0..<60).contains(parts[1])' 'true'
mutate "refill not saved first"        'progress.workoutsRefill = true
            persist(progress)
        }
        var rows' 'progress.workoutsRefill = true
        }
        var rows' sync
mutate "retry blanks old values"       'chunk, blankingFrom: swept)' 'chunk, blankingFrom: "")' sync
mutate "empty refill read as finished" 'if progress.workoutsRefill && !rows.isEmpty {' 'if progress.workoutsRefill {' sync
mutate "ethiopic sheet not noticed"    'guard let phoneYear = phone?.component(.year, from: today) else { return false }' 'guard let phoneYear = phone?.component(.year, from: today), false else { return false }'
mutate "future years accepted"         'year < 2000 || year > thisYear + 1' 'year < 2000'
mutate "unfinished sweep stopped"      'phoneYear < thisYear - 1 && year <= phoneYear' 'year <= phoneYear'
mutate "old values blanked"            'if update.values[0] < blankingFrom {' 'if false {' sync
mutate "recent blanks never written"   'if update.values[0] < blankingFrom {' 'if true {' sync
mutate "blank days before the first"   'firstHeld.map { row[0] >= $0 } ?? true ||' 'true ||' sync
mutate "rebuild assumes an About tab"  '_ = try await api.ensureTab(spreadsheetId: id, title: SheetTabs.about)
            try await' 'try await' sync
mutate "sleep assumes an About tab"    'if !rebuildExtras.isEmpty { _ = try await api.ensureTab(spreadsheetId: id, title: SheetTabs.about) }' '' sleep
mutate "daily overlap under a week"     'static let overlapDays = 7' 'static let overlapDays = 6' sync
mutate "workout metrics on by default" 'var saveWorkoutMetrics = false' 'var saveWorkoutMetrics = true' sync
mutate "workout metrics not deduped"   'let fresh = rows.filter { !known.contains($0[ids.index]) }
        let toAppend =' 'let fresh = rows.filter { _ in true || known.isEmpty }
        let toAppend =' sync
mutate "metrics header not upgraded"   'if (progress.workoutMetricsHeader ?? 0) < WorkoutMetricsLayout.headerVersion {' 'if false {' sync
mutate "metrics upgrade overwrites notes" 'if allEmpty {
                    let coreRow1 =' 'if true {
                    let coreRow1 =' sync
mutate "metrics header not written"    'if created {
            if !rebuildExtras.isEmpty { _ = try await api.ensureTab(spreadsheetId: id, title: SheetTabs.about) }
            let header = [(range: SheetTabs.range(tab, "A1:L1"), rows: [WorkoutMetricsLayout.header])]
            try await api.writeRanges(spreadsheetId: id, header + rebuildExtras)' 'if created {
            if !rebuildExtras.isEmpty { _ = try await api.ensureTab(spreadsheetId: id, title: SheetTabs.about) }
            let header = [(range: SheetTabs.range(tab, "A1:L1"), rows: [WorkoutMetricsLayout.header])]
            try await api.writeRanges(spreadsheetId: id, rebuildExtras)' sync
mutate "deleted metrics tab not refilled" 'progress.workoutMetricsThrough = nil
            progress.workoutMetricsHeader = nil
            progress.workoutMetricsBlocked = false
            persist(progress)' 'persist(progress)' sync
mutate "metrics refill not saved first" 'progress.workoutMetricsThrough = nil
            progress.workoutMetricsHeader = nil
            progress.workoutMetricsBlocked = false
            persist(progress)' 'progress.workoutMetricsThrough = nil
            progress.workoutMetricsHeader = nil
            progress.workoutMetricsBlocked = false' sync
mutate "empty metrics read marked done" 'let rows = try await source.workoutMetricRows(from: start, to: tomorrow)' 'let rows = try await source.workoutMetricRows(from: start, to: tomorrow)
        progress.workoutMetricsThrough = DayKey.string(for: today, calendar: calendar); persist(progress)' sync
mutate "metrics overlap only two days" 'if let through = progress.workoutMetricsThrough.flatMap({ Self.date(fromKey: $0, calendar: calendar) }) {
            start = min(calendar.date(byAdding: .day, value: -Self.overlapDays, to: through)!, today)' 'if let through = progress.workoutMetricsThrough.flatMap({ Self.date(fromKey: $0, calendar: calendar) }) {
            start = min(calendar.date(byAdding: .day, value: -2, to: through)!, today)' sync
mutate "cadence without steps is 0"    'guard let steps, steps > 0, duration > 0 else { return nil }' 'guard let steps, steps > 0, duration > 0 else { return 0 }'
mutate "metrics sent as text"          'SheetTabs.workoutMetrics: [5, 6, 7, 8, 9, 10, 11],' 'SheetTabs.workoutMetrics: [],'
mutate "metrics blocked skips reread"  'if created {
            if !rebuildExtras.isEmpty { _ = try await api.ensureTab(spreadsheetId: id, title: SheetTabs.about) }
            let header = [(range: SheetTabs.range(tab, "A1:L1"), rows: [WorkoutMetricsLayout.header])]
            try await api.writeRanges(spreadsheetId: id, header + rebuildExtras)
            progress.workoutMetricsHeader = WorkoutMetricsLayout.headerVersion
            persist(progress)
        } else if progress.workoutMetricsBlocked {' 'if created {
            if !rebuildExtras.isEmpty { _ = try await api.ensureTab(spreadsheetId: id, title: SheetTabs.about) }
            let header = [(range: SheetTabs.range(tab, "A1:L1"), rows: [WorkoutMetricsLayout.header])]
            try await api.writeRanges(spreadsheetId: id, header + rebuildExtras)
            progress.workoutMetricsHeader = WorkoutMetricsLayout.headerVersion
            persist(progress)
        } else if false {' sync
mutate "blood pressure on by default"  'var saveBloodPressure = false' 'var saveBloodPressure = true' sync
mutate "blood pressure not deduped"    'let fresh = rows.filter { !known.contains($0[ids.index]) }
        try await appendInPieces(id: id, range: SheetTabs.range(tab, "A:F"),' 'let fresh = rows.filter { _ in true || known.isEmpty }
        try await appendInPieces(id: id, range: SheetTabs.range(tab, "A:F"),' sync
mutate "blood pressure header skipped" 'if colCount < letters.count {
                        try await api.ensureColumns(spreadsheetId: id, tab: tab, needed: letters.count)
                    }
                    if !rebuildExtras.isEmpty { _ = try await api.ensureTab(spreadsheetId: id, title: SheetTabs.about) }
                    let header = [(range: SheetTabs.range(tab, "A1:F1"), rows: [BloodPressureLayout.header])]
                    try await api.writeRanges(spreadsheetId: id, header + rebuildExtras)' 'if colCount < letters.count {
                        try await api.ensureColumns(spreadsheetId: id, tab: tab, needed: letters.count)
                    }
                    if !rebuildExtras.isEmpty { _ = try await api.ensureTab(spreadsheetId: id, title: SheetTabs.about) }
                    let header = [(range: SheetTabs.range(tab, "A1:F1"), rows: [BloodPressureLayout.header])]
                    try await api.writeRanges(spreadsheetId: id, rebuildExtras)' sync
mutate "bp foreign tab overwritten"    'if row1 != BloodPressureLayout.header && !matchesOwnIDs {' 'if false && row1 != BloodPressureLayout.header && !matchesOwnIDs {' sync
mutate "bp checks only header row"     'let allEmpty = cols.allSatisfy { col in col.allSatisfy { $0.trimmingCharacters(in: .whitespaces).isEmpty } }
                if allEmpty {
                    if colCount < letters.count {' 'let allEmpty = cols.allSatisfy { col in (col.first ?? "").trimmingCharacters(in: .whitespaces).isEmpty }
                if allEmpty {
                    if colCount < letters.count {' sync
mutate "bp ignores relabelled uuids"   'if row1 != BloodPressureLayout.header && !matchesOwnIDs {' 'if row1 != BloodPressureLayout.header {' sync
mutate "bp ignores narrow non-empty"   '} else if colCount < letters.count {' '} else if false {' sync
mutate "metrics expand swallows all"   'catch SheetsError.http(let status, _) where status == 400 {' 'catch {' sync
mutate "bp partial reading kept"       'guard let systolic, systolic.isFinite, let diastolic, diastolic.isFinite else { return nil }' 'guard systolic == nil || true else { return nil }'
mutate "blood pressure refill lost"    'progress.bloodPressureThrough = nil
            persist(progress)' 'persist(progress)' sync
mutate "blood pressure sent as text"   'SheetTabs.bloodPressure: [2, 3],' 'SheetTabs.bloodPressure: [],'
mutate "empty bp read marked done"     'let rows = try await source.bloodPressureRows(from: start, to: tomorrow)' 'let rows = try await source.bloodPressureRows(from: start, to: tomorrow)
        progress.bloodPressureThrough = DayKey.string(for: today, calendar: calendar); persist(progress)' sync
echo "survivors: $survivors"
[ "$survivors" -eq 0 ]
