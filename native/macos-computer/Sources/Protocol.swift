import Foundation

/// JSON-lines protocol: one request per stdin line, one response per stdout line.
/// Request:  {"id": "...", "method": "...", "params": {...}}
/// Response: {"id": "...", "ok": true, "result": {...}} | {"id": "...", "ok": false, "error": {"code": "...", "message": "..."}}
struct HelperError: Error {
  let code: String
  let message: String
  init(_ code: String, _ message: String) { self.code = code; self.message = message }
  static func invalid(_ message: String) -> HelperError { HelperError("invalid", message) }
}

typealias Params = [String: Any]
typealias JSON = [String: Any]

enum Output {
  private static let lock = NSLock()
  static func send(_ object: JSON) {
    guard JSONSerialization.isValidJSONObject(object), var data = try? JSONSerialization.data(withJSONObject: object) else {
      // Never emit a partial frame; report the encoding failure for the same request instead.
      let fallback: JSON = ["id": object["id"] as? String ?? "", "ok": false, "error": ["code": "failed", "message": "Helper could not encode its response."]]
      if let data = try? JSONSerialization.data(withJSONObject: fallback) { write(data) }
      return
    }
    data.append(0x0A)
    lock.lock(); defer { lock.unlock() }
    FileHandle.standardOutput.write(data)
  }
  private static func write(_ data: Data) {
    var data = data; data.append(0x0A)
    lock.lock(); defer { lock.unlock() }
    FileHandle.standardOutput.write(data)
  }
  static func reply(_ id: String, _ result: JSON) { send(["id": id, "ok": true, "result": result]) }
  static func fail(_ id: String, _ error: Error) {
    let value = error as? HelperError ?? HelperError("failed", String(describing: error).prefix(500).description)
    send(["id": id, "ok": false, "error": ["code": value.code, "message": value.message]])
  }
}

extension Dictionary where Key == String, Value == Any {
  func int(_ key: String) throws -> Int {
    if let value = self[key] as? NSNumber, CFGetTypeID(value) != CFBooleanGetTypeID(), value.doubleValue == value.doubleValue.rounded() { return value.intValue }
    throw HelperError.invalid("\(key) must be an integer.")
  }
  func optionalInt(_ key: String, _ fallback: Int, min: Int, max: Int) throws -> Int {
    guard self[key] != nil, !(self[key] is NSNull) else { return fallback }
    let value = try int(key)
    guard value >= min && value <= max else { throw HelperError.invalid("\(key) must be between \(min) and \(max).") }
    return value
  }
  func double(_ key: String) throws -> Double {
    if let value = self[key] as? NSNumber, CFGetTypeID(value) != CFBooleanGetTypeID(), value.doubleValue.isFinite { return value.doubleValue }
    throw HelperError.invalid("\(key) must be a finite number.")
  }
  func string(_ key: String, max: Int = 4096) throws -> String {
    guard let value = self[key] as? String, !value.isEmpty, value.utf16.count <= max, !value.contains("\0") else { throw HelperError.invalid("\(key) must be a non-empty string.") }
    return value
  }
  func optionalString(_ key: String, max: Int = 4096) throws -> String? {
    guard self[key] != nil, !(self[key] is NSNull) else { return nil }
    return try string(key, max: max)
  }
  func bool(_ key: String, _ fallback: Bool) -> Bool { (self[key] as? Bool) ?? fallback }
}
