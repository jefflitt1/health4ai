import Foundation

// MARK: - HealthSample

/// Codable struct matching the HTTP POST payload schema for a single HealthKit sample.
struct HealthSample: Codable, Equatable {
    let metricType: String
    let value: Double
    let unit: String
    let sourceDevice: String
    let startedAt: Date
    let endedAt: Date
    let metadata: [String: AnyCodableValue]?

    enum CodingKeys: String, CodingKey {
        case metricType = "metric_type"
        case value
        case unit
        case sourceDevice = "source_device"
        case startedAt = "started_at"
        case endedAt = "ended_at"
        case metadata
    }
}

// MARK: - SampleBatch

struct SampleBatch: Codable {
    let samples: [HealthSample]
}

// MARK: - IngestLimits

/// What the ingest endpoint accepts in one sample (supabase/functions/healthkit-ingest/index.ts
/// and backends/netlify/src/ingest.ts). It refuses the whole batch for one sample over a limit, and
/// the sync never moves past a refused batch, so a single long note from another app would stop
/// that metric for good.
///
/// Foundation only, so `ios/scripts/test_ingest_payload.py` compiles it without the app.
enum IngestLimits {
    static let metadataBytes = 4 * 1024
    /// UTF-16 units, which is what a JavaScript string's length counts.
    static let textLength = 256
    /// Metadata key holding how many entries were left out to fit `metadataBytes`.
    static let omittedKey = "h4ai_metadata_omitted"

    static func fits(_ metadata: [String: AnyCodableValue]) -> Bool {
        size(metadata) <= metadataBytes
    }

    /// The endpoint parses the JSON, then measures JSON.stringify, which leaves "/" unescaped and
    /// can spell a very large or small number longer than Swift: 1e+20 becomes 21 digits.
    private static func size(_ metadata: [String: AnyCodableValue]) -> Int {
        let encoder = JSONEncoder()
        encoder.outputFormatting = .withoutEscapingSlashes
        guard let data = try? encoder.encode(metadata) else { return .max }
        return data.count + metadata.values.reduce(0) { $0 + numericReserve($1) }
    }

    /// Nothing for a number of ordinary size, which both spell with the same digits. Otherwise 32
    /// bytes, more than a finite JavaScript number's longest decimal spelling.
    private static func numericReserve(_ value: AnyCodableValue) -> Int {
        func reserve(_ number: Double) -> Int {
            number == 0 || (1e-4...9e15).contains(abs(number)) ? 0 : 32
        }
        switch value {
        case .double(let v): return reserve(v)
        case .int(let v): return reserve(Double(v))
        case .array(let values): return values.reduce(0) { $0 + numericReserve($1) }
        case .object(let values): return values.values.reduce(0) { $0 + numericReserve($1) }
        case .string, .bool, .null: return 0
        }
    }

    /// `metadata` as it is when it fits. Otherwise its smallest entries, as many as fit, and the
    /// number left out: one long text costs that text, not the short facts beside it.
    static func fitted(_ metadata: [String: AnyCodableValue]) -> [String: AnyCodableValue] {
        guard !fits(metadata) else { return metadata }
        // Each entry is measured as its own object, whose braces outweigh the comma it needs here.
        let entries = metadata.map { (key: $0.key, value: $0.value, size: size([$0.key: $0.value])) }
            .sorted { ($0.size, $0.key) < ($1.size, $1.key) }
        var kept: [String: AnyCodableValue] = [:]
        var room = metadataBytes - size([omittedKey: .int(metadata.count)])
        for entry in entries {
            guard entry.size <= room else { break }
            kept[entry.key] = entry.value
            room -= entry.size
        }
        kept[omittedKey] = .int(metadata.count - kept.count)
        return kept
    }

    /// `text` without NUL characters, which Postgres cannot store in text or jsonb.
    static func storable(_ text: String) -> String {
        guard text.utf8.contains(0) else { return text }
        return String(String.UnicodeScalarView(text.unicodeScalars.filter { $0 != "\0" }))
    }

    /// The start of `text` that fits `textLength`, never splitting a character.
    static func short(_ text: String) -> String {
        var result = storable(text)
        while result.utf16.count > textLength { result.removeLast() }
        return result
    }
}

extension HealthSample {
    /// This sample within IngestLimits, or nil when its value is not a finite number: JSON cannot
    /// carry one, and a reading without its number says nothing.
    func fittedToIngest() -> HealthSample? {
        guard value.isFinite else { return nil }
        return HealthSample(
            metricType: IngestLimits.short(metricType),
            value: value,
            unit: IngestLimits.short(unit),
            sourceDevice: IngestLimits.short(sourceDevice),
            startedAt: startedAt,
            endedAt: endedAt,
            metadata: metadata.map { IngestLimits.fitted(AnyCodableValue.storable($0)) }
        )
    }
}

// MARK: - AnyCodableValue
// A heterogeneous JSON value type for metadata fields.

enum AnyCodableValue: Codable, Equatable {
    case string(String)
    case double(Double)
    case int(Int)
    case bool(Bool)
    case null
    case array([AnyCodableValue])
    case object([String: AnyCodableValue])

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() {
            self = .null
        } else if let v = try? container.decode(Bool.self) {
            self = .bool(v)
        } else if let v = try? container.decode(Int.self) {
            self = .int(v)
        } else if let v = try? container.decode(Double.self) {
            self = .double(v)
        } else if let v = try? container.decode(String.self) {
            self = .string(v)
        } else if let v = try? container.decode([AnyCodableValue].self) {
            self = .array(v)
        } else if let v = try? container.decode([String: AnyCodableValue].self) {
            self = .object(v)
        } else {
            throw DecodingError.typeMismatch(
                AnyCodableValue.self,
                DecodingError.Context(codingPath: decoder.codingPath,
                                      debugDescription: "Unsupported type")
            )
        }
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .string(let v): try container.encode(v)
        case .double(let v): try container.encode(v)
        case .int(let v):    try container.encode(v)
        case .bool(let v):   try container.encode(v)
        case .null:          try container.encodeNil()
        case .array(let v):  try container.encode(v)
        case .object(let v): try container.encode(v)
        }
    }

    /// This value as JSON and Postgres can hold it: no NUL characters, and null for a number that
    /// is not finite.
    private var storable: AnyCodableValue {
        switch self {
        case .string(let v): return .string(IngestLimits.storable(v))
        case .double(let v): return v.isFinite ? self : .null
        case .array(let v):  return .array(v.map(\.storable))
        case .object(let v): return .object(Self.storable(v))
        case .int, .bool, .null: return self
        }
    }

    static func storable(_ metadata: [String: AnyCodableValue]) -> [String: AnyCodableValue] {
        Dictionary(metadata.map { (IngestLimits.storable($0.key), $0.value.storable) },
                   uniquingKeysWith: { first, _ in first })
    }

    /// Convenience initializer from Any (used when building metadata dicts from HK metadata).
    static func from(_ value: Any) -> AnyCodableValue? {
        switch value {
        case let v as String:  return .string(v)
        case let v as Double:  return .double(v)
        case let v as Float:   return .double(Double(v))
        case let v as Int:     return .int(v)
        case let v as Bool:    return .bool(v)
        default:               return .string("\(value)")
        }
    }
}
