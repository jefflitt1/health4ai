"""Run the actual SyncEngine.postSamples and check what it puts on the wire against the ingest
endpoint's limits (supabase/functions/healthkit-ingest/index.ts). No HealthKit, no network.

The endpoint refuses a whole batch for one sample over a limit, and the app does not retry a 4xx
and never moves past a batch that failed, so one such sample stopped its metric for good.

    python3 ios/scripts/test_ingest_payload.py
"""
import json
import os
from pathlib import Path
import subprocess
import tempfile

root = Path(__file__).resolve().parents[1]
source = Path(os.environ.get("SYNC_ENGINE_SOURCE", root / "Health4AI/SyncEngine.swift")).read_text()


def cut(start, end):
    first = source.index(start)
    return source[first:source.index(end, first)]


HARNESS = r'''
import Foundation
import JavaScriptCore

/// Each sample's metadata size as the endpoint measures it: parsed, then JSON.stringify in UTF-8.
let endpointSizes: JSValue = JSContext()!.evaluateScript("""
    (body => JSON.parse(body).samples.map(s =>
        s.metadata ? unescape(encodeURIComponent(JSON.stringify(s.metadata))).length : 0))
    """)

final class Wire: URLProtocol {
    nonisolated(unsafe) static var bodies: [String] = []
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        var body = Data()
        if let stream = request.httpBodyStream {
            stream.open()
            var buffer = [UInt8](repeating: 0, count: 65_536)
            while case let n = stream.read(&buffer, maxLength: buffer.count), n > 0 { body.append(buffer, count: n) }
        } else { body = request.httpBody ?? Data() }
        Self.bodies.append(String(decoding: body, as: UTF8.self))
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(#"{"inserted":1}"#.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}

final class SyncEngine {
DATE_FORMATTER
PARSE
POST
}
SYNC_ERROR

@main struct Main {
    static func main() async throws {
        URLProtocol.registerClass(Wire.self)
        func sample(_ minute: Int, value: Double = 61, unit: String = "count/min", device: String = "Watch",
                    meta: [String: AnyCodableValue]? = nil) -> HealthSample {
            let at = Date(timeIntervalSince1970: 1_797_760_800 + Double(minute) * 60)
            return HealthSample(metricType: "HKQuantityTypeIdentifierHeartRate", value: value, unit: unit,
                                sourceDevice: device, startedAt: at, endedAt: at, metadata: meta)
        }
        let good = sample(0)
        let batches: [(String, [HealthSample])] = [
            ("plain", [good, sample(1, meta: ["HKWasUserEntered": .int(1)])]),
            ("near_limit", [sample(1, meta: ["note": .string(String(repeating: "x", count: 4_000))])]),
            ("near_limit_numbers", [sample(1, meta: [
                "note": .string(String(repeating: "x", count: 3_800)),
                "readings": .array((0..<30).map { .double(Double($0) + 0.25) }), "count": .int(30)])]),
            ("near_limit_slashes", [sample(1, meta: ["url": .string(String(repeating: "/a", count: 2_000))])]),
            // 4,093 bytes as Swift writes 1e+20, 4,109 as JavaScript does.
            ("number_longer_in_javascript", [sample(1, meta: [
                "big": .double(1e20), "note": .string(String(repeating: "x", count: 4_070))])]),
            ("large_metadata", [good, sample(1, meta: ["HKFoodType": .string("Soup"), "count": .int(3),
                                                       "recipe": .string(String(repeating: "x", count: 6_000))])]),
            // 1,500 characters and 3,000 UTF-16 units, but 6,000 bytes: the endpoint counts bytes.
            ("large_in_bytes", [good, sample(1, meta: ["HKFoodType": .string("Soup"),
                                                       "note": .string(String(repeating: "🚴", count: 1_500))])]),
            ("many_entries", [good, sample(1, meta: Dictionary(uniqueKeysWithValues: (0..<400).map {
                ("key\($0)", AnyCodableValue.string("value \($0)")) }))]),
            ("long_strings", [good, sample(1, unit: String(repeating: "u", count: 300),
                                           device: String(repeating: "🚴", count: 200))]),
            ("nul_character", [good, sample(1, device: "Wa\0tch", meta: ["no\0te": .string("a\0b"),
                                                                        "list": .array([.string("c\0d")])])]),
            ("number_not_finite", [good, sample(1, meta: ["ratio": .double(.infinity), "kept": .double(2.5),
                                                          "deep": .object(["x": .double(.nan)])])]),
            ("value_not_finite", [good, sample(1, value: .nan), sample(2, value: .infinity)]),
            ("nothing_to_send", [sample(1, value: .nan)]),
        ]
        var report: [[String: Any]] = []
        for (name, samples) in batches {
            Wire.bodies = []
            var entry: [String: Any] = ["name": name]
            do {
                let stored = try await SyncEngine().postSamples(samples, token: "t", serverURL: "https://ingest.invalid/")
                entry["stored"] = stored.map { $0 as Any } ?? NSNull()
            } catch { entry["error"] = "\(error)" }
            entry["bodies"] = Wire.bodies
            entry["metadata_sizes"] = Wire.bodies.map { endpointSizes.call(withArguments: [$0])!.toArray()! }
            report.append(entry)
        }
        try JSONSerialization.data(withJSONObject: report).write(to: URL(fileURLWithPath: CommandLine.arguments[1]))
    }
}
'''
harness = (HARNESS
           .replace("DATE_FORMATTER", cut("    private static let dateFormatter", "    }()\n") + "    }()\n")
           .replace("PARSE", cut("    static func parseInsertedCount", "    /// - Returns: the count the SERVER"))
           .replace("POST", cut("    @discardableResult\n    func postSamples(", "    // MARK: - Anchor persistence"))
           .replace("SYNC_ERROR", source[source.index("enum SyncError"):]))

with tempfile.TemporaryDirectory() as tmp:
    folder = Path(tmp)
    (folder / "Harness.swift").write_text(harness)
    subprocess.run(["xcrun", "swiftc", "-parse-as-library", str(root / "Health4AI/HealthSample.swift"),
                    str(folder / "Harness.swift"), "-o", str(folder / "checks")], check=True)
    subprocess.run([str(folder / "checks"), str(folder / "report.json")], check=True, cwd=tmp)
    report = {entry["name"]: entry for entry in json.loads((folder / "report.json").read_text())}


def refusals(sample, metadata_size):
    """What the ingest endpoint (or Postgres behind it) would refuse this sample for."""
    found = []
    for field in ("metric_type", "unit", "source_device"):
        if len(sample[field].encode("utf-16-le")) // 2 > 256:
            found.append(f"{field} over 256")
    if metadata_size > 4096:
        found.append(f"metadata is {metadata_size} bytes")
    if "\\u0000" in json.dumps(sample):
        found.append("NUL character")
    return found


failures = 0


def check(name, wanted, condition):
    """`condition` receives the samples posted for `name`; every one must also be acceptable."""
    global failures
    entry = report[name]
    samples = [s for body in entry["bodies"] for s in json.loads(body)["samples"]]
    sizes = [size for batch in entry["metadata_sizes"] for size in batch]
    problems = [r for s, size in zip(samples, sizes, strict=True) for r in refusals(s, size)]
    if "error" in entry:
        problems.append(f"postSamples threw {entry['error'][:90]}")
    elif not condition(samples):
        problems.append(f"expected {wanted}")
    print(f"FAIL {name}: {'; '.join(problems)}" if problems else f"PASS {name}")
    failures += bool(problems)


OMITTED = "h4ai_metadata_omitted"
check("plain", "both samples unchanged",
      lambda s: len(s) == 2 and "metadata" not in s[0] and s[1]["metadata"] == {"HKWasUserEntered": 1})
check("near_limit", "metadata inside the limit untouched", lambda s: s[0]["metadata"] == {"note": "x" * 4000})
check("near_limit_numbers", "metadata inside the limit untouched",
      lambda s: s[0]["metadata"] == {"note": "x" * 3800, "readings": [n + 0.25 for n in range(30)], "count": 30})
check("near_limit_slashes", "metadata inside the limit untouched", lambda s: s[0]["metadata"] == {"url": "/a" * 2000})
check("number_longer_in_javascript", "size measured as JavaScript spells it",
      lambda s: s[0]["metadata"] == {"big": 1e20, OMITTED: 1})
check("large_metadata", "the small entries kept and the omission counted",
      lambda s: len(s) == 2 and s[1]["metadata"] == {"HKFoodType": "Soup", "count": 3, OMITTED: 1})
check("large_in_bytes", "size measured in bytes",
      lambda s: len(s) == 2 and s[1]["metadata"] == {"HKFoodType": "Soup", OMITTED: 1})
check("many_entries", "as many entries as fit",
      lambda s: s[1]["metadata"].get(OMITTED) == 400 - (len(s[1]["metadata"]) - 1) and len(s[1]["metadata"]) > 100)
check("long_strings", "both cut to 256 without splitting a character",
      lambda s: s[1]["unit"] == "u" * 256 and s[1]["source_device"] == "🚴" * 128)
check("nul_character", "only the NUL characters gone",
      lambda s: s[1]["source_device"] == "Watch" and s[1]["metadata"] == {"note": "ab", "list": ["cd"]})
check("number_not_finite", "null in place of the number, the rest kept",
      lambda s: len(s) == 2 and s[1]["metadata"] == {"ratio": None, "kept": 2.5, "deep": {"x": None}})
check("value_not_finite", "only the sample that has a value",
      lambda s: len(s) == 1 and s[0]["value"] == 61)
check("nothing_to_send", "no request, nothing stored",
      lambda s: report["nothing_to_send"]["bodies"] == [] and report["nothing_to_send"]["stored"] == 0)
raise SystemExit(1 if failures else 0)
