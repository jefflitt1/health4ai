import Foundation

// Stand-ins for GoogleAuth.swift (UIKit) so the real SheetsClient compiles off device.
enum GoogleAuthError: Error { case accessRevoked, notSignedIn }
final class GoogleTokenStore: @unchecked Sendable {
    static let shared = GoogleTokenStore()
    func validAccessToken(forceRefresh: Bool = false) async throws -> String { "fake" }
}

/// A small in-memory Google Sheets, answering the HTTP requests SheetsClient makes.
final class FakeGoogle {
    static var current = FakeGoogle()
    final class Tab {
        let id: Int; var title: String; var rows = 1000; var cols = 26; var isGrid = true
        var cells: [[Any]] = []
        init(_ id: Int, _ title: String) { self.id = id; self.title = title }
        func lastUsed() -> Int { (cells.lastIndex { $0.contains { ($0 as? String) != "" } } ?? -1) + 1 }
        func column(_ c: Int) -> [Any] { cells.map { $0.count > c ? $0[c] : "" } }
    }
    var tabs = [Tab(0, "Daily"), Tab(1, "Workouts"), Tab(2, "About")]
    var named: [[String: Any]] = []
    var rowLimits = true            // Google returns Q1:U1000 for the whole columns asked for
    var requests = 0
    /// Answers 400 once: to the write or append naming this range, or, for "addSheet-after",
    /// to the first request after a tab was added (the app was stopped in between).
    var failOnce: String?
    func tab(_ t: String) -> Tab? { tabs.first { $0.title.lowercased() == t.lowercased() } }

    static let day: DateFormatter = {
        let f = DateFormatter(); f.calendar = Calendar(identifier: .gregorian); f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = TimeZone(identifier: "UTC"); f.dateFormat = "yyyy-MM-dd"; return f
    }()
    static let epoch = day.date(from: "1899-12-30")!
    private func entered(_ v: Any) -> Any {
        guard let s = v as? String else { return v }
        if s.count == 10, let d = Self.day.date(from: s), d > Self.epoch { return (d.timeIntervalSince(Self.epoch) / 86400).rounded() }
        let clock = s.split(separator: ":").compactMap { Double($0) }
        if s.count == 5, clock.count == 2 { return (clock[0] * 60 + clock[1]) / 1440 }   // "07:00" is stored as a day fraction
        return s.hasPrefix("'") ? String(s.dropFirst()) : s
    }
    private func split(_ r: String) -> (tab: String, c1: Int, r1: Int?, c2: Int, r2: Int?) {
        let bang = r.lastIndex(of: "!")!
        let name = r[..<bang].trimmingCharacters(in: CharacterSet(charactersIn: "'"))
        let ends = r[r.index(after: bang)...].split(separator: ":").map(String.init)
        func p(_ s: String) -> (Int, Int?) {
            let l = s.prefix { $0.isLetter }
            return (l.unicodeScalars.reduce(0) { $0 * 26 + Int($1.value) - 64 } - 1, Int(s.dropFirst(l.count)))
        }
        let a = p(ends[0]), b = ends.count > 1 ? p(ends[1]) : a
        return (name, a.0, a.1, b.0, b.1)
    }
    private func put(_ t: Tab, _ rows: [[Any]], _ r0: Int, _ c0: Int) {
        for (i, row) in rows.enumerated() {
            while t.cells.count < r0 + i { t.cells.append([]) }
            for (j, v) in row.enumerated() {
                while t.cells[r0 + i - 1].count <= c0 + j { t.cells[r0 + i - 1].append("") }
                t.cells[r0 + i - 1][c0 + j] = entered(v)
            }
        }
    }
    private func bad(_ m: String) -> (Int, Any) { (400, ["error": ["code": 400, "message": m, "status": "INVALID_ARGUMENT"]]) }
    private func failing(_ range: String) -> Bool {
        guard failOnce == range else { return false }
        failOnce = nil
        return true
    }

    func answer(_ method: String, _ url: URL, _ body: [String: Any]) -> (Int, Any) {
        requests += 1
        if failing("next") { return bad("injected") }
        let tail = url.path.components(separatedBy: "/spreadsheets/").last!
        let q = Dictionary(uniqueKeysWithValues: (URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []).map { ($0.name, $0.value ?? "") })
        if method == "GET", !tail.contains("/values/") {
            let sheets = tabs.map { t -> [String: Any] in
                var p: [String: Any] = ["sheetId": t.id, "title": t.title]
                if t.isGrid { p["gridProperties"] = ["rowCount": t.rows, "columnCount": t.cols, "frozenRowCount": 1] }
                return ["properties": p]
            }
            var out: [String: Any] = ["sheets": sheets]
            if !named.isEmpty, q["fields"]?.contains("namedRanges") == true { out["namedRanges"] = named }
            return (200, out)
        }
        if method == "GET" {
            let r = split(tail.components(separatedBy: "/values/").last!)
            guard let t = tab(r.tab) else { return bad("Unable to parse range") }
            var col = Array(t.column(r.c1).dropFirst((r.r1 ?? 1) - 1))
            while let l = col.last as? String, l.isEmpty { col.removeLast() }
            if q["valueRenderOption"] != "UNFORMATTED_VALUE" { col = col.map { "\($0)" } }
            return (200, col.isEmpty ? ["range": "x"] : ["values": [col]])
        }
        if tail.hasSuffix("/values:batchUpdate") {
            for d in body["data"] as! [[String: Any]] {
                if failing(d["range"] as! String) { return bad("injected") }
                let r = split(d["range"] as! String), rows = d["values"] as! [[Any]]
                guard let t = tab(r.tab) else { return bad("Unable to parse range: \(d["range"]!)") }
                if (r.r2 ?? r.r1!) > t.rows || r.c2 >= t.cols { return bad("Range (\(d["range"]!)) exceeds grid limits. Max rows: \(t.rows), max columns: \(t.cols)") }
                put(t, rows, r.r1!, r.c1)
            }
            return (200, [:] as [String: Any])
        }
        if tail.hasSuffix("/values:batchClear") {
            for s in body["ranges"] as! [String] {
                let r = split(s), t = tab(r.tab)!
                for i in r.r1!...min(r.r2!, t.cells.count) { for c in r.c1...r.c2 where c < t.cells[i - 1].count { t.cells[i - 1][c] = "" } }
            }
            return (200, [:] as [String: Any])
        }
        if tail.hasSuffix(":append") {
            let range = tail.components(separatedBy: "/values/").last!.replacingOccurrences(of: ":append", with: "")
            if failing(range) { return bad("injected") }
            let r = split(range)
            guard let t = tab(r.tab) else { return bad("Unable to parse range: \(r.tab)") }
            let rows = body["values"] as! [[Any]], at = t.lastUsed() + 1
            put(t, rows, at, r.c1); t.rows = max(t.rows, at + rows.count - 1)
            return (200, [:] as [String: Any])
        }
        for req in body["requests"] as! [[String: Any]] {
            if let a = req["appendDimension"] as? [String: Any] {
                let t = tabs.first { $0.id == a["sheetId"] as! Int }!, n = a["length"] as! Int
                if a["dimension"] as! String == "ROWS" { t.rows += n } else { t.cols += n }
            } else if let i = (req["insertDimension"] as? [String: Any])?["range"] as? [String: Any] {
                let t = tabs.first { $0.id == i["sheetId"] as! Int }!, s = i["startIndex"] as! Int, n = i["endIndex"] as! Int - s
                t.cols += n
                for k in t.cells.indices where t.cells[k].count > s { t.cells[k].insert(contentsOf: Array(repeating: "" as Any, count: n), at: s) }
            } else if let nr = (req["addNamedRange"] as? [String: Any])?["namedRange"] as? [String: Any] {
                var copy = nr, range = nr["range"] as! [String: Any]
                if rowLimits { range["startRowIndex"] = 0; range["endRowIndex"] = tabs[0].rows }
                copy["range"] = range; named.append(copy)
            } else if let p = (req["addSheet"] as? [String: Any])?["properties"] as? [String: Any] {
                tabs.append(Tab(100 + tabs.count, p["title"] as! String))
                if failing("addSheet-after") { failOnce = "next" }
            }
        }
        return (200, [:] as [String: Any])
    }
}

final class FakeHTTP: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool { true }   // nothing leaves this Mac
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}
    override func startLoading() {
        var data = request.httpBody ?? Data()
        if let s = request.httpBodyStream {
            s.open(); var buf = [UInt8](repeating: 0, count: 65536)
            while true { let n = s.read(&buf, maxLength: buf.count); if n <= 0 { break }; data.append(buf, count: n) }
            s.close()
        }
        let body = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
        let (status, json) = FakeGoogle.current.answer(request.httpMethod!, request.url!, body)
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: try! JSONSerialization.data(withJSONObject: json))
        client?.urlProtocolDidFinishLoading(self)
    }
}
