import Foundation

// Off-device tests for Health4AI/SyncPosition.swift. Run: ios/scripts/test_sync_position.sh
// Expected values come from the rule the app needs, not from the code: the HealthKit anchors
// belong to one database, a different database must get the whole history, and the same
// database must not be sent its history again.

var failures = 0
func check(_ ok: Bool, _ name: String) {
    print(ok ? "PASS \(name)" : "FAIL \(name)")
    if !ok { failures += 1 }
}

let supabase = "https://abcd.supabase.co/functions/v1/healthkit-ingest"
let otherSupabase = "https://wxyz.supabase.co/functions/v1/healthkit-ingest"
let siteA = "https://site-a.netlify.app/api/ingest"
let siteB = "https://site-b.netlify.app/api/ingest"

extension SyncPosition {
    /// The endpoint rule on its own, with no account known on either side.
    static func needsReset(recorded: String?, connecting endpoint: String, connectingIsSupabase: Bool) -> Bool {
        needsReset(recorded: recorded, connecting: endpoint, connectingIsSupabase: connectingIsSupabase,
                   recordedAccount: nil, connectingAccount: nil)
    }
}

// An install from before the record: its anchors were built against Supabase.
check(!SyncPosition.needsReset(recorded: nil, connecting: supabase, connectingIsSupabase: true),
      "unrecorded_then_supabase_keeps_position")
check(SyncPosition.needsReset(recorded: nil, connecting: siteA, connectingIsSupabase: false),
      "unrecorded_then_netlify_restarts")

// Signing in again to the same database (after a sign-out, or a Sheets detour) keeps it.
check(!SyncPosition.needsReset(recorded: supabase, connecting: supabase, connectingIsSupabase: true),
      "same_supabase_keeps_position")
check(!SyncPosition.needsReset(recorded: siteA, connecting: siteA, connectingIsSupabase: false),
      "same_site_keeps_position")

// A different database restarts it, whichever kind it is.
check(SyncPosition.needsReset(recorded: supabase, connecting: siteA, connectingIsSupabase: false),
      "supabase_then_netlify_restarts")
check(SyncPosition.needsReset(recorded: siteA, connecting: supabase, connectingIsSupabase: true),
      "netlify_then_supabase_restarts")
check(SyncPosition.needsReset(recorded: siteA, connecting: siteB, connectingIsSupabase: false),
      "site_a_then_site_b_restarts")
check(SyncPosition.needsReset(recorded: supabase, connecting: otherSupabase, connectingIsSupabase: true),
      "other_supabase_project_restarts")

// Spelling the same address differently is not a different database.
check(!SyncPosition.needsReset(recorded: siteA, connecting: "https://Site-A.netlify.app/api/ingest", connectingIsSupabase: false),
      "host_case_ignored")
check(!SyncPosition.needsReset(recorded: siteA, connecting: siteA + "/", connectingIsSupabase: false),
      "trailing_slash_ignored")
check(!SyncPosition.needsReset(recorded: siteA, connecting: " " + siteA + "\n", connectingIsSupabase: false),
      "surrounding_whitespace_ignored")

// Rows belong to one account, so another account on the same project has received nothing.
let userA = "0a1b2c3d-0000-4000-8000-00000000000a", userB = "0a1b2c3d-0000-4000-8000-00000000000b"
func signIn(recorded: String?, from: String?, to: String?) -> Bool {
    SyncPosition.needsReset(recorded: recorded, connecting: supabase, connectingIsSupabase: true,
                            recordedAccount: from, connectingAccount: to)
}
check(!signIn(recorded: supabase, from: userA, to: userA), "same_account_keeps_position")
check(!signIn(recorded: supabase, from: userA, to: userA.uppercased()), "account_id_case_ignored")
check(signIn(recorded: supabase, from: userA, to: userB), "other_account_same_project_restarts")
check(signIn(recorded: nil, from: userA, to: userB), "unrecorded_endpoint_other_account_restarts")
check(!signIn(recorded: nil, from: userA, to: userA), "unrecorded_endpoint_same_account_keeps_position")
// Not known is not different: restarting would re-send the whole history on a guess.
check(!signIn(recorded: supabase, from: nil, to: userB), "unknown_previous_account_keeps_position")
check(signIn(recorded: otherSupabase, from: userA, to: userA), "same_account_id_other_project_restarts")
// A Netlify site has no accounts; the id left from an earlier Supabase sign-in is not compared.
check(!SyncPosition.needsReset(recorded: siteA, connecting: siteA, connectingIsSupabase: false,
                               recordedAccount: userA, connectingAccount: nil),
      "same_site_ignores_old_supabase_account")

print(failures == 0 ? "ALL PASS" : "\(failures) FAILED")
exit(failures == 0 ? 0 : 1)
