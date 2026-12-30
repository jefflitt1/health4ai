import Foundation

// Off-device tests for Health4AI/SheetsLogic.swift. Run: ios/scripts/test_sheets_logic.sh
// There is no Xcode test target yet, so this compiles the pure file plus these checks into
// a macOS executable. Every check must fail against a deliberately broken implementation
// (the script's --mutants mode proves it) or it is not guarding anything.

var failures = 0
func check(_ ok: Bool, _ name: String) {
    print(ok ? "PASS \(name)" : "FAIL \(name)")
    if !ok { failures += 1 }
}

var ny = Calendar(identifier: .gregorian)
ny.timeZone = TimeZone(identifier: "America/New_York")!

func at(_ s: String) -> Date {
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime]
    return f.date(from: s)!
}
func hours(_ t: TimeInterval) -> Double { (t / 3600 * 100).rounded() / 100 }

// PKCE: RFC 7636 appendix B test vector.
check(PKCE.challenge(for: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk") == "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
      "pkce_rfc7636_vector")
let v = PKCE.makeVerifier()
check(v.count == 43 && !v.contains("=") && !v.contains("+") && !v.contains("/"), "pkce_verifier_shape")
check(PKCE.makeVerifier() != v, "pkce_verifier_random")

// Sleep window: noon to noon, owned by the wake-up date.
let w = SleepMath.window(for: at("2026-09-28T09:00:00-04:00"), calendar: ny)
check(w.start == at("2026-09-27T12:00:00-04:00") && w.end == at("2026-09-28T12:00:00-04:00"), "sleep_window_noon_to_noon")

// Two sources recording the same night overlap: count it once.
let watch = DateInterval(start: at("2026-09-27T23:00:00-04:00"), end: at("2026-09-28T06:00:00-04:00"))
let ring = DateInterval(start: at("2026-09-27T23:30:00-04:00"), end: at("2026-09-28T06:30:00-04:00"))
check(hours(SleepMath.unionDuration([watch, ring], clippedTo: w)) == 7.5, "sleep_overlap_counted_once")

// Disjoint segments add; contained segments do not.
let nap = DateInterval(start: at("2026-09-28T10:00:00-04:00"), end: at("2026-09-28T10:30:00-04:00"))
let inner = DateInterval(start: at("2026-09-28T01:00:00-04:00"), end: at("2026-09-28T02:00:00-04:00"))
check(hours(SleepMath.unionDuration([watch, nap, inner], clippedTo: w)) == 7.5, "sleep_disjoint_add_contained_not")

// Adjacent segments (stage boundaries) join without a gap or double count.
let a1 = DateInterval(start: at("2026-09-28T00:00:00-04:00"), end: at("2026-09-28T01:00:00-04:00"))
let a2 = DateInterval(start: at("2026-09-28T01:00:00-04:00"), end: at("2026-09-28T02:00:00-04:00"))
check(hours(SleepMath.unionDuration([a2, a1], clippedTo: w)) == 2.0, "sleep_adjacent_unsorted")

// Sleep that starts before the window only counts from noon.
let early = DateInterval(start: at("2026-09-27T10:00:00-04:00"), end: at("2026-09-27T13:00:00-04:00"))
check(hours(SleepMath.unionDuration([early], clippedTo: w)) == 1.0, "sleep_clipped_to_window")
check(SleepMath.unionDuration([], clippedTo: w) == 0, "sleep_empty")

// DST: 2026-11-01 is 25 hours long in New York; the fall-back night still gets one window.
let dst = SleepMath.window(for: at("2026-11-01T09:00:00-05:00"), calendar: ny)
check(hours(dst.duration) == 25.0, "sleep_window_dst_fall_back")

// A sleep record's night is the noon-to-noon window it starts in (the wake-up date).
check(SleepMath.night(for: at("2026-09-27T23:00:00-04:00"), calendar: ny) == "2026-09-28"
      && SleepMath.night(for: at("2026-09-27T13:00:00-04:00"), calendar: ny) == "2026-09-28"
      && SleepMath.night(for: at("2026-09-27T11:00:00-04:00"), calendar: ny) == "2026-09-27", "sleep_night_noon_to_noon")
check((0...5).map { SleepStageLayout.stage(rawValue: $0) } == ["In bed", "Asleep (no stage)", "Awake", "Core", "Deep", "REM"]
      && SleepStageLayout.stage(rawValue: 99) == "Other", "sleep_stage_names")
// Where a pass starts reading record IDs: the first row on or after the night, skipping typed text.
check(SleepStageLayout.firstRow(nights: ["2026-07-01", "my notes", "2026-09-01", "2026-08-15"], onOrAfter: "2026-08-01") == 4
      && SleepStageLayout.firstRow(nights: ["2026-07-01"], onOrAfter: "2026-08-01") == nil
      && SleepStageLayout.firstRow(nights: [], onOrAfter: "2026-08-01") == nil, "sleep_tail_first_row")

// Blood pressure tab layout: Record ID column matches header, numeric columns are systolic/diastolic.
check(BloodPressureLayout.header.count == 6 && BloodPressureLayout.header[BloodPressureLayout.idIndex] == "Record ID"
      && A1Start("X!\(BloodPressureLayout.idColumn)2")?.column == BloodPressureLayout.idIndex, "blood_pressure_id_column_matches_header")
check(SheetSchema.numericColumns[SheetTabs.bloodPressure] == [2, 3], "blood_pressure_numeric_columns")
check(BloodPressureLayout.row(date: "2026-09-29", time: "08:00", systolic: 120, diastolic: 80, source: "Omron", id: "bp-1")
      == ["2026-09-29", "08:00", "120", "80", "Omron", "bp-1"]
      && BloodPressureLayout.row(date: "2026-09-29", time: "08:00", systolic: nil, diastolic: 80, source: "Omron", id: "bp-2") == nil
      && BloodPressureLayout.row(date: "2026-09-29", time: "08:00", systolic: 120, diastolic: nil, source: "Omron", id: "bp-3") == nil
      && BloodPressureLayout.row(date: "2026-09-29", time: "08:00", systolic: .nan, diastolic: 80, source: "Omron", id: "bp-4") == nil,
      "blood_pressure_row_requires_both_values")

// Cadence is steps per active minute, and blank rather than 0 when there is nothing to divide.
check(WorkoutMetricsLayout.cadence(steps: 5100, duration: 1800) == 170
      && WorkoutMetricsLayout.cadence(steps: 100, duration: 90).map { SheetCell.number($0, decimals: 0) } == "67", "cadence_steps_per_active_minute")
check(WorkoutMetricsLayout.cadence(steps: nil, duration: 1800) == nil && WorkoutMetricsLayout.cadence(steps: 0, duration: 1800) == nil
      && WorkoutMetricsLayout.cadence(steps: 5100, duration: 0) == nil, "cadence_blank_without_steps_or_time")
check(WorkoutMetricsLayout.header.count == 12 && WorkoutMetricsLayout.header[WorkoutMetricsLayout.idIndex] == "Workout ID"
      && A1Start("X!\(WorkoutMetricsLayout.idColumn)2")?.column == WorkoutMetricsLayout.idIndex, "workout_metrics_id_column_matches_header")
check(SheetSchema.numericColumns[SheetTabs.workoutMetrics] == [5, 6, 7, 8, 9, 10, 11], "workout_metrics_numeric_columns")

// Day keys and day stepping across DST.
check(DayKey.string(for: at("2026-09-28T23:30:00-04:00"), calendar: ny) == "2026-09-28", "daykey_local_late_evening")
let days = DayKey.days(from: at("2026-10-31T12:00:00-04:00"), through: at("2026-11-02T12:00:00-05:00"), calendar: ny)
check(days.map { DayKey.string(for: $0, calendar: ny) } == ["2026-10-31", "2026-11-01", "2026-11-02"], "days_across_dst")

// Upsert: existing dates update in place (row = index + 2), new dates append in order.
let plan = UpsertPlan.make(existingDates: ["2026-09-26", "2026-09-27"],
                           rows: [["2026-09-28", "3"], ["2026-09-27", "2"], ["2026-09-29", "4"]])
check(plan.updates.map(\.row) == [3] && plan.updates.first?.values == ["2026-09-27", "2"], "upsert_updates_existing_row")
check(plan.appends == [["2026-09-28", "3"], ["2026-09-29", "4"]], "upsert_appends_new_in_order")
let empty = UpsertPlan.make(existingDates: [], rows: [["2026-09-02", "b"], ["2026-09-01", "a"]])
check(empty.updates.isEmpty && empty.appends.map { $0[0] } == ["2026-09-01", "2026-09-02"], "upsert_empty_sheet_sorted")
let dup = UpsertPlan.make(existingDates: ["2026-09-27", "", "2026-09-27"], rows: [["2026-09-27", "x"]])
check(dup.updates.map(\.row) == [2], "upsert_first_duplicate_wins")

// Sheets date serials (read UNFORMATTED so a locale's "9/28/2026" never breaks matching).
check(DayKey.string(fromSheetsSerial: 46293) == "2026-09-28", "serial_to_daykey")
check(DayKey.string(fromSheetsSerial: 46293.75) == "2026-09-28", "serial_fraction_ignored")
check([0, -1, .nan, .infinity, 2_958_466, 1e19, 1e300].allSatisfy { DayKey.string(fromSheetsSerial: $0) == nil }
      && DayKey.string(fromSheetsSerial: 2_958_465) == "9999-12-31", "serial_invalid")

// Formula injection: outside text never becomes a live formula.
check(SheetCell.text("=IMPORTXML(\"http://x\",\"//a\")") == "'=IMPORTXML(\"http://x\",\"//a\")", "text_neutralizes_equals")
check(SheetCell.text("+1") == "'+1" && SheetCell.text("-x") == "'-x" && SheetCell.text("@x") == "'@x", "text_neutralizes_plus_minus_at")
check(SheetCell.text("Apple Watch") == "Apple Watch" && SheetCell.text("") == "", "text_plain_unchanged")

// Cells: missing data is blank, never zero.
check(SheetCell.number(nil, decimals: 1) == "" && SheetCell.number(.nan, decimals: 1) == "", "cell_blank_for_missing")
check(SheetCell.number(7.456, decimals: 1) == "7.5" && SheetCell.number(0, decimals: 0) == "0", "cell_formats")

// First-connect sweep start: the oldest sample across types, and a failed query is an error.
struct ProbeError: Error {}
let today = at("2026-09-29T00:00:00-04:00")
let floor10 = at("2016-09-29T00:00:00-04:00")
let oldest = at("2014-05-01T08:00:00-04:00")
let recent = at("2026-08-22T08:00:00-04:00")
let resolved = try? SweepStart.resolve([.success(recent), .success(oldest), .success(nil)], today: today, floor: floor10, calendar: ny)
check(resolved == floor10, "sweep_start_floored_at_ten_years")
let mid = try? SweepStart.resolve([.success(recent), .success(at("2020-03-04T08:00:00-05:00"))], today: today, floor: floor10, calendar: ny)
check(mid == at("2020-03-04T00:00:00-05:00"), "sweep_start_is_oldest_type")
check((try? SweepStart.resolve([.success(nil), .success(nil)], today: today, floor: floor10, calendar: ny)) == today, "sweep_start_no_samples_is_today")
// Steps and heart rate fail, sleep answers with a later day: must throw, not start from sleep's day.
var threw = false
do { _ = try SweepStart.resolve([.failure(ProbeError()), .failure(ProbeError()), .success(recent)], today: today, floor: floor10, calendar: ny) }
catch { threw = true }
check(threw, "sweep_start_failed_type_throws")

// Grid: a new tab is 1000 rows; a decade of days must grow it before the write.
check(GridGrowth.rowsToAdd(currentRows: 1000, needed: 3652) == 2652, "grid_grows_for_decade")
check(GridGrowth.rowsToAdd(currentRows: 1000, needed: 42) == 0, "grid_no_growth_when_fits")
check(GridGrowth.rowsToAdd(currentRows: 1000, needed: 1001, headroom: 500) == 501 && GridGrowth.rowsToAdd(currentRows: 1000, needed: 1000, headroom: 500) == 0, "grid_headroom_only_when_growing")
let body = GridGrowth.appendRowsBody(sheetId: 7, count: 2652)
let req = (body["requests"] as? [[String: Any]])?.first?["appendDimension"] as? [String: Any]
check(req?["sheetId"] as? Int == 7 && req?["dimension"] as? String == "ROWS" && req?["length"] as? Int == 2652, "grid_append_dimension_body")

// History version: a sheet with rows from before the rebuild is rebuilt once.
check(HistoryVersion.needsRebuild(lastWrittenDay: "2026-09-30", historyVersion: nil), "rebuild_old_sheet")
check(!HistoryVersion.needsRebuild(lastWrittenDay: "2026-09-30", historyVersion: HistoryVersion.current), "rebuild_not_repeated")
check(HistoryVersion.needsRebuild(lastWrittenDay: "2026-10-02", historyVersion: 1), "rebuild_build57_sheet_once_more")
check(HistoryVersion.needsRebuild(lastWrittenDay: "2026-10-02", historyVersion: 2), "rebuild_build58_sheet_once_more")
check(HistoryVersion.needsRebuild(lastWrittenDay: "2026-12-16", historyVersion: 4), "rebuild_adds_food_columns_to_old_sheet")

do {
    let sheet = #"{"properties":{"sheetId":0,"title":"Daily","gridProperties":{"columnCount":16}}}"#
    let data = Data("{\"sheets\":[\(sheet)]}".utf8)
    let batch = try NutritionColumns.reservation(metadata: data)
    let requests = batch?["requests"] as? [[String: Any]] ?? []
    let insert = requests.dropFirst().first?["insertDimension"] as? [String: Any]
    let span = insert?["range"] as? [String: Any]
    check(requests.count == 3 && requests.first?["appendDimension"] != nil &&
          span?["startIndex"] as? Int == 16 && span?["endIndex"] as? Int == 21 &&
          span?["dimension"] as? String == "COLUMNS", "reserve_before_Q_even_on_narrow_sheets")
    let add = requests.last?["addNamedRange"] as? [String: Any]
    let marker = add?["namedRange"] as? [String: Any] ?? [:]
    var response = try JSONSerialization.jsonObject(with: data) as? [String: Any] ?? [:]
    response["namedRanges"] = [marker]
    let retry = try NutritionColumns.reservation(metadata: JSONSerialization.data(withJSONObject: response))
    check(retry == nil, "reserve_marker_prevents_double_insert")
    var zero = marker
    zero["range"] = ["startColumnIndex": 16, "endColumnIndex": 21]
    response["namedRanges"] = [zero]
    let omitted = try NutritionColumns.reservation(metadata: JSONSerialization.data(withJSONObject: response))
    check(omitted == nil, "range_with_omitted_zero_sheet_id")
    zero["range"] = ["sheetId": 1, "startColumnIndex": 16, "endColumnIndex": 21]
    response["namedRanges"] = [zero]
    do {
        _ = try NutritionColumns.reservation(metadata: JSONSerialization.data(withJSONObject: response))
        check(false, "wrong_tab_blocks_writes")
    } catch SheetsError.columnsChanged { check(true, "wrong_tab_blocks_writes") }
    // Google can return the whole-column range with row limits (Daily!Q1:U1000).
    func recorded(_ range: [String: Int]) -> Result<Bool, Error> {
        Result {
            zero["range"] = range
            response["namedRanges"] = [zero]
            return try NutritionColumns.reservation(metadata: JSONSerialization.data(withJSONObject: response)) == nil
        }
    }
    func blocked(_ range: [String: Int]) -> Bool {
        if case .failure(SheetsError.columnsChanged) = recorded(range) { return true }
        return false
    }
    let rows = ["startRowIndex": 0, "endRowIndex": 1000]
    let good = ["sheetId": 0, "startColumnIndex": 16, "endColumnIndex": 21].merging(rows) { a, _ in a }
    check((try? recorded(good).get()) == true, "range_with_row_limits_accepted")
    check(blocked(good.merging(["sheetId": 1]) { _, b in b })
          && blocked(good.merging(["startColumnIndex": 17]) { _, b in b })
          && blocked(good.merging(["endColumnIndex": 22]) { _, b in b })
          && blocked(rows), "moved_columns_with_row_limits_block_writes")
} catch { check(false, "reservation_payload_\(error)") }
check(AccessLimit.widened(previous: "2026-08-22", current: nil), "access_lifted_is_widened")
check(AccessLimit.widened(previous: "2026-08-22", current: "2026-01-01"), "access_earlier_is_widened")
check(!AccessLimit.widened(previous: "2026-08-22", current: "2026-08-22"), "access_same_not_widened")
check(!AccessLimit.widened(previous: "2026-08-22", current: "2026-09-01"), "access_later_not_widened")
check(!AccessLimit.widened(previous: nil, current: nil), "access_unknown_before_not_widened")
check(!AccessLimit.widened(previous: nil, current: "2026-08-22"), "access_first_seen_not_widened")
check(!HistoryVersion.needsRebuild(lastWrittenDay: nil, historyVersion: nil), "rebuild_not_needed_before_first_write")

// Workout names read as words, not HealthKit identifiers.
check(WorkoutName.display(fromIdentifier: "HKWorkoutActivityTypeUnderwaterDiving") == "Underwater Diving", "workout_name_words")
check(WorkoutName.display(fromIdentifier: "HKWorkoutActivityTypeOther") == "Other", "workout_name_single")
check(WorkoutName.display(fromIdentifier: "HKWorkoutActivityTypeHighIntensityIntervalTraining") == "High Intensity Interval Training", "workout_name_long")
check(WorkoutName.display(fromIdentifier: "HKWorkoutActivityTypeTableTennis") == "Table Tennis", "workout_name_two")

// Sheets HTTP answers (SheetsResponse.step). A 5xx on a request that is not safe to resend
// (values:append) is NOT resent: Google may have applied it before the front end failed, and a
// resend writes the same rows twice (review I1, 2026-11-04). The append is retried by the sync
// core instead, after re-reading the IDs (see SheetsSyncTests).
func step(_ status: Int, _ body: String = "", attempt: Int = 0, refreshed: Bool = false, replay: SheetsReplay = .safe) -> SheetsStep {
    SheetsResponse.step(status: status, body: Data(body.utf8), attempt: attempt, forcedRefresh: refreshed, replay: replay)
}
check(step(503, replay: .unsafe) != .retry(afterSeconds: 2) && step(500, replay: .unsafe) != .retry(afterSeconds: 2)
      && step(503, replay: .unsafe) == .fail(status: 503), "http_5xx_not_resent_when_unsafe")
check(step(503) == .retry(afterSeconds: 2) && step(502, attempt: 1) == .retry(afterSeconds: 4)
      && step(504, attempt: 2) == .retry(afterSeconds: 8) && step(503, attempt: 3) == .fail(status: 503), "http_5xx_resent_when_safe_with_backoff")
check(step(429, replay: .unsafe) == .retry(afterSeconds: 2) && step(429, attempt: 3, replay: .unsafe) == .fail(status: 429), "http_429_resent_even_when_unsafe")
check(step(200) == .done && step(401) == .refreshTokenAndRetry && step(401, refreshed: true) == .accessRevoked
      && step(404) == .spreadsheetMissing && step(400) == .fail(status: 400), "http_other_statuses_unchanged")

// 403: only Google's plain "caller does not have permission" (the drive.file answer for a sheet
// the app can no longer see) forgets the sheet. A project-level refusal or anything unrecognised
// keeps it (review I3, 2026-11-04), and a missing scope asks to reconnect Google, same sheet.
let sheetGone = #"{"error":{"code":403,"message":"The caller does not have permission","status":"PERMISSION_DENIED"}}"#
let serviceDisabled = #"{"error":{"code":403,"message":"Google Sheets API has not been used in project 546712901991 before or it is disabled.","status":"PERMISSION_DENIED","details":[{"@type":"type.googleapis.com/google.rpc.Help","links":[]},{"@type":"type.googleapis.com/google.rpc.ErrorInfo","reason":"SERVICE_DISABLED","domain":"googleapis.com","metadata":{"service":"sheets.googleapis.com"}}]}}"#
let scopeMissing = #"{"error":{"code":403,"message":"Request had insufficient authentication scopes.","status":"PERMISSION_DENIED","details":[{"@type":"type.googleapis.com/google.rpc.ErrorInfo","reason":"ACCESS_TOKEN_SCOPE_INSUFFICIENT","domain":"googleapis.com"}]}}"#
let quota403 = #"{"error":{"code":403,"message":"Quota exceeded","status":"PERMISSION_DENIED","details":[{"@type":"type.googleapis.com/google.rpc.ErrorInfo","reason":"RATE_LIMIT_EXCEEDED","domain":"googleapis.com"}]}}"#
let unknownReason = #"{"error":{"code":403,"message":"Denied","status":"PERMISSION_DENIED","details":[{"@type":"type.googleapis.com/google.rpc.ErrorInfo","reason":"SOME_NEW_REASON","domain":"googleapis.com"}]}}"#
let proxyPage = "<html><body>403 Forbidden PERMISSION_DENIED</body></html>"
check(step(403, sheetGone) == .spreadsheetMissing, "http_403_sheet_out_of_reach_forgets_sheet")
check(step(403, serviceDisabled) != .spreadsheetMissing && step(403, serviceDisabled) == .fail(status: 403), "http_403_service_disabled_keeps_sheet")
check(step(403, quota403) != .spreadsheetMissing, "http_403_quota_keeps_sheet")
check(step(403, scopeMissing) == .accessRevoked, "http_403_scope_missing_asks_reconnect")
check(step(403, unknownReason) != .spreadsheetMissing && step(403, proxyPage) != .spreadsheetMissing
      && step(403, "") != .spreadsheetMissing && step(403, "{}") != .spreadsheetMissing, "http_403_ambiguous_keeps_sheet")

// Values payload: numeric columns go as JSON numbers, so the sheet's locale (a German sheet reads
// "7.50" as text, "1.5" as a date) cannot change what is stored (review I2, 2026-11-04).
func json(_ range: String, _ rows: [[String]]) -> String {
    String(data: try! JSONSerialization.data(withJSONObject: SheetPayload.values(range: range, rows: rows)), encoding: .utf8)!
}
let dailyRow = ["2026-09-28", "12345", "7.50", "512", "34", "", "9", "52", "71", "48", "7.25", "8.00", "1", "45", "72.4", "48.1", "2318", "142.5", "80.0", "230.1", ""]
check(json("Daily!A7:U7", [dailyRow])
      == #"[["2026-09-28",12345,7.5,512,34,"",9,52,71,48,7.25,8,1,45,72.4,48.1,2318,142.5,80,230.1,""]]"#, "payload_daily_numbers_are_numbers")
check(json("Daily!A1:U1", [["Date", "Steps", "Distance (km)"]]) == #"[["Date","Steps","Distance (km)"]]"#, "payload_header_row_stays_text")
check(json("Daily!C7:I7", [["7.50", "512", "34", "", "9", "52", "71"]]) == #"[[7.5,512,34,"",9,52,71]]"#, "payload_partial_row_offsets_columns")
check(json("Daily!A2:U3", [["2026-09-28", "none", "-3.5", "1e5", "0x10", "nan", " 7", "1,5"]])
      == #"[["2026-09-28","none",-3.5,"1e5","0x10","nan"," 7","1,5"]]"#, "payload_text_in_numeric_column_kept_as_typed")
check(json("Workouts!A:H", [["2026-09-28", "07:00", "Running", "30", "250", "5.20", "1234", "6F9619FF-8B86-D011-B42D-00CF4FC964FF"]])
      == #"[["2026-09-28","07:00","Running",30,250,5.2,"1234","6F9619FF-8B86-D011-B42D-00CF4FC964FF"]]"#, "payload_workouts_numeric_columns_only")
check(json("Workouts!C5", [["Running"]]) == #"[["Running"]]"#, "payload_workout_type_fix_stays_text")
check(json("'Sleep stages'!A:G", [["2026-09-28", "Core", "2026-09-27 23:10", "2026-09-28 00:40", "90.0", "42", "sl-1"]])
      == #"[["2026-09-28","Core","2026-09-27 23:10","2026-09-28 00:40",90,"42","sl-1"]]"#, "payload_sleep_duration_is_number")
check(json("'Workout metrics'!A:H", [["2026-09-28", "07:00", "Running", "42", "1234", "170", "150", "180"],
                                     ["2026-09-28", "18:00", "Swimming", "Watch", "6F9619FF-8B86-D011-B42D-00CF4FC964FF", "", "", ""]])
      == #"[["2026-09-28","07:00","Running","42","1234",170,150,180],["2026-09-28","18:00","Swimming","Watch","6F9619FF-8B86-D011-B42D-00CF4FC964FF","","",""]]"#,
      "payload_workout_metrics_numbers_are_numbers")
check(json("About!A1:B2", [["Column", "Meaning"], ["Units", "12"]]) == #"[["Column","Meaning"],["Units","12"]]"#, "payload_about_stays_text")
check([0.0, 7.456, -2.5, 123456.0, 0.04].allSatisfy { v in
    json("Daily!B2", [[SheetCell.number(v, decimals: 2)]]).first(where: { $0 == "\"" }) == nil
}, "payload_every_formatted_number_is_sent_as_number")

check(SheetsForbidden.classify(Data(serviceDisabled.utf8)) == .refused(reason: "SERVICE_DISABLED")
      && SheetsForbidden.classify(Data(proxyPage.utf8)) == .refused(reason: nil), "forbidden_reason_kept_for_history")
check(SheetsForbidden.classify(Data(#"{"error":{"code":403,"status":"PERMISSION_DENIED","errors":[{"reason":"forbidden"}]}}"#.utf8)) == .sheetOutOfReach
      && SheetsForbidden.classify(Data(#"{"error":{"code":403,"status":"PERMISSION_DENIED","errors":[{"reason":"dailyLimitExceeded"}]}}"#.utf8)) != .sheetOutOfReach,
      "forbidden_legacy_reasons")
check(A1Start("Daily!C7:I7") == A1Start(tab: "Daily", column: 2, row: 7) && A1Start("'Sleep stages'!A:G")?.row == nil
      && A1Start("'Sleep stages'!A:G")?.tab == "Sleep stages" && A1Start("Workouts!H2:H")?.column == 7
      && A1Start("Daily!AA10")?.column == 26 && A1Start("no range") == nil, "a1_start_parsing")
check(Set(DailyColumn.index.values).isSubset(of: SheetSchema.numericColumns[SheetTabs.daily]!), "schema_covers_every_daily_value_column")
// Held values read UNFORMATTED come back as JSON numbers and are kept as POSIX digits.
let unformatted = try! JSONSerialization.jsonObject(with: Data(#"{"values":[[7.5,12345,72.4,-0.0,0.30000000000000004,"none",""]]}"#.utf8)) as! [String: Any]
check(((unformatted["values"] as! [[Any]])[0]).map { SheetCell.stored($0) } == ["7.5", "12345", "72.4", "0", "0.3", "none", ""]
      && SheetCell.stored(NSNull()) == nil, "stored_renders_posix_digits")
check(SheetCell.isPlainDecimal("12345") && SheetCell.isPlainDecimal("-3.50") && !SheetCell.isPlainDecimal("")
      && !SheetCell.isPlainDecimal("-") && !SheetCell.isPlainDecimal("1.") && !SheetCell.isPlainDecimal(".5")
      && !SheetCell.isPlainDecimal("1.2.3") && !SheetCell.isPlainDecimal("٣"), "plain_decimal_shape")

await runSyncTests(check, calendar: ny, at: at)
await runServerTests(check, calendar: ny, at: at)

// Column A of the Daily tab: only real yyyy-MM-dd keys count, and only from 2000 on.
check(DateKeys.isKey("2026-09-30") && !DateKeys.isKey("1/5/2020") && !DateKeys.isKey("2019") && !DateKeys.isKey("2026-13-01") && !DateKeys.isKey("my notes"), "datekey_shape")
check(DateKeys.earliestHeld(["2019", "1/5/2020", "1900-01-04", "2026-08-22", "2026-08-21"]) == "2026-08-21", "datekey_earliest_ignores_stray")
check(DateKeys.earliestHeld(["1/5/2020", "note"]) == nil, "datekey_earliest_none_when_only_stray")
check(DateKeys.staleRuns(["2026-01-01", "2026-01-02", "2026-01-03", "my notes", "2026-01-05"], keptRows: 3) == [4...4, 6...6], "datekey_stale_runs_skip_text")
check(DateKeys.staleRuns(["2026-01-01", "2026-01-02"], keptRows: 3).isEmpty, "datekey_stale_none_inside_table")
let t0 = at("2026-09-30T12:00:00-04:00")
check(RebuildBackoff.isBlocked(notBefore: t0.addingTimeInterval(60), now: t0) && !RebuildBackoff.isBlocked(notBefore: nil, now: t0) && !RebuildBackoff.isBlocked(notBefore: t0, now: t0), "backoff_window")

// RangeSplit: a HealthKit range refusal splits down to the bad day; nothing else is split.
struct Refused: Error {}
struct Other: Error {}
let splitDays = DayKey.days(from: at("2025-03-01T12:00:00-05:00"), through: at("2025-08-27T12:00:00-04:00"), calendar: ny)
let badDay = splitDays[4]
var splitCalls = 0
let split = try? await RangeSplit.run(splitDays, splittable: { $0 is Refused }) { piece -> Int in
    splitCalls += 1
    if piece.contains(badDay) { throw Refused() }
    return piece.count
}
check(split?.failedDays == [badDay] && split?.parts.map(\.value).reduce(0, +) == splitDays.count - 1, "split_isolates_bad_day")
check(split.map { $0.parts.flatMap(\.days) + $0.failedDays }.map { Set($0) == Set(splitDays) } == true
      && split?.parts.allSatisfy { !$0.days.contains(badDay) } == true, "split_covers_every_other_day_once")
check(splitCalls < 25, "split_is_logarithmic")
var clean = 0
let whole = try? await RangeSplit.run(splitDays, splittable: { $0 is Refused }) { piece -> Int in clean += 1; return piece.count }
check(clean == 1 && whole?.parts.count == 1 && whole?.failedDays.isEmpty == true, "split_not_used_when_query_succeeds")
var otherThrown = false
do { _ = try await RangeSplit.run(splitDays, splittable: { $0 is Refused }) { _ -> Int in throw Other() } } catch { otherThrown = error is Other }
check(otherThrown, "split_rethrows_other_errors")
var cancelThrown = false
do { _ = try await RangeSplit.run(splitDays, splittable: { $0 is Refused }) { _ -> Int in throw CancellationError() } } catch { cancelThrown = error is CancellationError }
check(cancelThrown, "split_rethrows_cancellation")
// Rewriting a row around refused columns: the refused cells are left out of the write.
check(DailyColumn.rewrite(row: 7, values: (0..<21).map(String.init), refused: [1, 9]).map(\.range)
      == ["Daily!A7:A7", "Daily!C7:I7", "Daily!K7:U7"], "rewrite_skips_refused_columns")
check(DailyColumn.rewrite(row: 7, values: (0..<21).map(String.init), refused: []).map(\.range) == ["Daily!A7:U7"], "rewrite_whole_row_when_none_refused")
check(DailyColumn.rewrite(row: 7, values: (0..<21).map(String.init), refused: [20]).map(\.rows) == [[(0..<20).map(String.init)]], "rewrite_values_match_columns")

// A one-day retry of a day still refused: reported, never thrown (that failed every pass).
let oneDay = try? await RangeSplit.run([badDay], splittable: { $0 is Refused }) { _ -> Int in throw Refused() }
check(oneDay?.failedDays == [badDay] && oneDay?.parts.isEmpty == true, "split_single_refused_day_reported_not_thrown")
let allRefused = try? await RangeSplit.run(splitDays, splittable: { $0 is Refused }) { _ -> Int in throw Refused() }
check(allRefused?.failedDays == splitDays, "split_every_refused_day_reported")

// RefusedHourLedger: hours HealthKit refused to total, retried oldest first (GitHub #28).
let basal = "HKQuantityTypeIdentifierBasalEnergyBurned"
let h0 = at("2026-10-20T00:00:00Z")
func hr(_ n: Int) -> Date { h0.addingTimeInterval(TimeInterval(n) * 3600) }
var ledger = RefusedHourLedger()
ledger.add([hr(0), hr(1), hr(2), hr(5), hr(1)], for: basal)
check(ledger.runs[basal] == [[RefusedHourLedger.hourIndex(hr(0)), 3], [RefusedHourLedger.hourIndex(hr(5)), 1]], "ledger_stores_runs")
check(ledger.hours(for: basal).count == 4 && ledger.pendingTypes == [basal], "ledger_counts_hours_once")
let decoded = try? JSONDecoder().decode(RefusedHourLedger.self, from: JSONEncoder().encode(ledger))
check(decoded == ledger, "ledger_round_trips")
let due = ledger.due(for: basal, limit: 2, notBefore: nil, now: hr(10))
check(due == [hr(0), hr(1)], "ledger_due_oldest_first_capped")
ledger.resolve(asked: due, stillRefused: [hr(1)], for: basal, now: hr(10))
check(ledger.hours(for: basal) == Set([hr(1), hr(2), hr(5)].map(RefusedHourLedger.hourIndex)), "ledger_answered_hours_leave")
check(ledger.due(for: basal, limit: 10, notBefore: nil, now: hr(10)).isEmpty
      && ledger.due(for: basal, limit: 10, notBefore: nil, now: hr(11)).count == 3, "ledger_partial_answer_waits_an_hour")
ledger.resolve(asked: [hr(1)], stillRefused: [hr(1)], for: basal, now: hr(11))
check(ledger.due(for: basal, limit: 10, notBefore: nil, now: hr(12)).isEmpty, "ledger_no_answer_backs_off")
check(ledger.due(for: basal, limit: 10, notBefore: nil, now: hr(17)).count == 3, "ledger_backoff_expires")
// The window moves on: two hours refused for good cannot hold it while later ones wait.
var stuck = RefusedHourLedger()
stuck.add((0..<6).map(hr), for: basal)
let first = stuck.due(for: basal, limit: 2, notBefore: nil, now: hr(10))
stuck.resolve(asked: first, stillRefused: first, for: basal, now: hr(10))
let second = stuck.due(for: basal, limit: 2, notBefore: nil, now: hr(20))
stuck.resolve(asked: second, stillRefused: second, for: basal, now: hr(20))
let third = stuck.due(for: basal, limit: 2, notBefore: nil, now: hr(30))
stuck.resolve(asked: third, stillRefused: third, for: basal, now: hr(30))
check(first == [hr(0), hr(1)] && second == [hr(2), hr(3)] && third == [hr(4), hr(5)]
      && stuck.due(for: basal, limit: 2, notBefore: nil, now: hr(40)) == [hr(0), hr(1)], "ledger_window_rotates_and_wraps")
check(stuck.hasPending(basal) && !stuck.hasPending("HKQuantityTypeIdentifierStepCount"), "ledger_has_pending")
stuck.backOff(basal, now: hr(40))
check(stuck.due(for: basal, limit: 2, notBefore: nil, now: hr(45)).isEmpty
      && stuck.due(for: basal, limit: 2, notBefore: nil, now: hr(46)).count == 2, "ledger_failed_retry_backs_off")
// A ledger saved before `cursor` and `retryAfter` existed still decodes, hours intact.
let older = #"{"runs":{"\#(basal)":[[\#(RefusedHourLedger.hourIndex(hr(0))),3]]}}"#
let olderLedger = try? JSONDecoder().decode(RefusedHourLedger.self, from: Data(older.utf8))
check(olderLedger?.hours(for: basal).count == 3 && olderLedger?.cursor.isEmpty == true, "ledger_decodes_without_newer_fields")
check(Set(ledger.due(for: basal, limit: 10, notBefore: hr(2), now: hr(17))) == Set([hr(2), hr(5)])
      && ledger.hours(for: basal).count == 2, "ledger_drops_hours_before_floor")
ledger.resolve(asked: [hr(2), hr(5)], stillRefused: [], for: basal, now: hr(17))
check(ledger.runs[basal] == nil && ledger.pendingTypes.isEmpty && ledger.retryAfter[basal] == nil
      && ledger.cursor[basal] == nil, "ledger_empty_when_all_answered")

print(failures == 0 ? "ALL PASS" : "\(failures) FAILED")
exit(failures == 0 ? 0 : 1)
