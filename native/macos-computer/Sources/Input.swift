import AppKit
import ApplicationServices
import CoreGraphics

/// Image pixels per window point from the latest screenshot of each window. Coordinates given by the
/// model are in that screenshot's pixel space; without a screenshot they are window points.
var screenshotScale: [CGWindowID: CGFloat] = [:]
private let eventSource = CGEventSource(stateID: .hidSystemState)

private func pause(_ seconds: TimeInterval) { RunLoop.current.run(until: Date().addingTimeInterval(seconds)) }

func requireInputPermission() throws {
  guard AXIsProcessTrusted() else { throw HelperError("permission", "Accessibility permission is required to send input.") }
}

func modifierFlags(_ params: Params) throws -> CGEventFlags {
  guard let raw = params["modifiers"], !(raw is NSNull) else { return [] }
  guard let names = raw as? [String], names.count <= 5 else { throw HelperError.invalid("modifiers must be an array of modifier names.") }
  var flags: CGEventFlags = []
  for name in names { flags.insert(try modifier(name.lowercased())) }
  return flags
}

private func modifier(_ name: String) throws -> CGEventFlags {
  switch name {
  case "cmd", "command", "meta", "super": return .maskCommand
  case "shift": return .maskShift
  case "alt", "option", "opt": return .maskAlternate
  case "ctrl", "control": return .maskControl
  case "fn": return .maskSecondaryFn
  default: throw HelperError.invalid("Unknown modifier \(name).")
  }
}

/// Resolves model coordinates (or an element center) to a global point, after checking that the
/// topmost window there belongs to the target app.
func targetPoint(_ app: NSRunningApplication, _ params: Params, x xKey: String = "x", y yKey: String = "y") throws -> CGPoint {
  let point: CGPoint
  if let elementId = try params.optionalString("elementId", max: 40), xKey == "x" {
    let element = try elementCache.lookup(elementId, pid: app.processIdentifier)
    guard let rect = elementFrame(element), rect.width > 0, rect.height > 0 else { throw HelperError("unsupported", "The element has no on-screen frame.") }
    point = CGPoint(x: rect.midX, y: rect.midY)
  } else {
    let window = try targetWindow(app, params)
    let scale = screenshotScale[window.id] ?? 1
    let x = try params.double(xKey), y = try params.double(yKey)
    guard x >= 0, y >= 0, x <= Double(window.frame.width * scale), y <= Double(window.frame.height * scale) else {
      throw HelperError.invalid("(\(xKey), \(yKey)) is outside window \(window.id); use coordinates of the latest screenshot of that window.")
    }
    point = CGPoint(x: window.frame.minX + CGFloat(x) / scale, y: window.frame.minY + CGFloat(y) / scale)
  }
  try requireHit(point, pid: app.processIdentifier)
  return point
}

private func mouse(_ type: CGEventType, _ point: CGPoint, _ button: CGMouseButton, clicks: Int64 = 1, flags: CGEventFlags = []) {
  guard let event = CGEvent(mouseEventSource: eventSource, mouseType: type, mouseCursorPosition: point, mouseButton: button) else { return }
  event.setIntegerValueField(.mouseEventClickState, value: clicks)
  event.flags = flags
  event.post(tap: .cghidEventTap)
}

func click(_ app: NSRunningApplication, _ params: Params) throws -> JSON {
  try requireInputPermission()
  activate(app)
  let point = try targetPoint(app, params)
  let count = try params.optionalInt("clickCount", 1, min: 1, max: 3)
  let flags = try modifierFlags(params)
  let (down, up, button): (CGEventType, CGEventType, CGMouseButton)
  switch (params["button"] as? String) ?? "left" {
  case "left": (down, up, button) = (.leftMouseDown, .leftMouseUp, .left)
  case "right": (down, up, button) = (.rightMouseDown, .rightMouseUp, .right)
  case "middle": (down, up, button) = (.otherMouseDown, .otherMouseUp, .center)
  default: throw HelperError.invalid("button must be left, right, or middle.")
  }
  mouse(.mouseMoved, point, .left)
  pause(0.03)
  for index in 1...count {
    mouse(down, point, button, clicks: Int64(index), flags: flags)
    pause(0.02)
    mouse(up, point, button, clicks: Int64(index), flags: flags)
    pause(0.04)
  }
  return ["point": ["x": Double(point.x), "y": Double(point.y)]]
}

func move(_ app: NSRunningApplication, _ params: Params) throws -> JSON {
  try requireInputPermission()
  let point = try targetPoint(app, params)
  mouse(.mouseMoved, point, .left)
  return ["point": ["x": Double(point.x), "y": Double(point.y)]]
}

func drag(_ app: NSRunningApplication, _ params: Params) throws -> JSON {
  try requireInputPermission()
  activate(app)
  let start = try targetPoint(app, params, x: "fromX", y: "fromY")
  let end = try targetPoint(app, params, x: "toX", y: "toY")
  let flags = try modifierFlags(params)
  mouse(.mouseMoved, start, .left)
  pause(0.03)
  mouse(.leftMouseDown, start, .left, flags: flags)
  let steps = 16
  for step in 1...steps {
    let t = CGFloat(step) / CGFloat(steps)
    mouse(.leftMouseDragged, CGPoint(x: start.x + (end.x - start.x) * t, y: start.y + (end.y - start.y) * t), .left, flags: flags)
    pause(0.015)
  }
  mouse(.leftMouseUp, end, .left, flags: flags)
  return ["from": ["x": Double(start.x), "y": Double(start.y)], "to": ["x": Double(end.x), "y": Double(end.y)]]
}

func scroll(_ app: NSRunningApplication, _ params: Params) throws -> JSON {
  try requireInputPermission()
  let point = try targetPoint(app, params)
  let amount = Int32(try params.optionalInt("amount", 3, min: 1, max: 50))
  let (vertical, horizontal): (Int32, Int32)
  switch try params.string("direction", max: 10) {
  case "up": (vertical, horizontal) = (amount, 0)
  case "down": (vertical, horizontal) = (-amount, 0)
  case "left": (vertical, horizontal) = (0, amount)
  case "right": (vertical, horizontal) = (0, -amount)
  default: throw HelperError.invalid("direction must be up, down, left, or right.")
  }
  mouse(.mouseMoved, point, .left)
  pause(0.03)
  guard let event = CGEvent(scrollWheelEvent2Source: eventSource, units: .line, wheelCount: 2, wheel1: vertical, wheel2: horizontal, wheel3: 0) else { throw HelperError("failed", "Could not create a scroll event.") }
  event.location = point
  event.post(tap: .cghidEventTap)
  return ["point": ["x": Double(point.x), "y": Double(point.y)]]
}

private func requireFrontmost(_ app: NSRunningApplication) throws {
  activate(app)
  guard app.isActive else { throw HelperError("not_frontmost", "The target app could not be brought to the front; keyboard input was not sent.") }
}

private func key(_ code: CGKeyCode, _ down: Bool, flags: CGEventFlags, pid: pid_t, unicode: [UniChar]? = nil) {
  guard let event = CGEvent(keyboardEventSource: eventSource, virtualKey: code, keyDown: down) else { return }
  event.flags = flags
  if let unicode { unicode.withUnsafeBufferPointer { event.keyboardSetUnicodeString(stringLength: $0.count, unicodeString: $0.baseAddress) } }
  event.postToPid(pid)
}

/// Text is delivered as Unicode keyboard events posted to the target PID only.
func typeText(_ app: NSRunningApplication, _ params: Params) throws -> JSON {
  try requireInputPermission()
  guard let text = params["text"] as? String, !text.isEmpty, text.utf16.count <= 2000, !text.contains("\0") else { throw HelperError.invalid("text must be 1-2000 characters.") }
  try requireFrontmost(app)
  let pid = app.processIdentifier
  var buffer: [UniChar] = []
  func flush() {
    guard !buffer.isEmpty else { return }
    key(0, true, flags: [], pid: pid, unicode: buffer); key(0, false, flags: [], pid: pid, unicode: buffer)
    buffer.removeAll(); pause(0.012)
  }
  for character in text {
    if character == "\n" || character == "\r\n" || character == "\r" { flush(); key(36, true, flags: [], pid: pid); key(36, false, flags: [], pid: pid); pause(0.012); continue }
    if character == "\t" { flush(); key(48, true, flags: [], pid: pid); key(48, false, flags: [], pid: pid); pause(0.012); continue }
    let units = Array(String(character).utf16)
    if buffer.count + units.count > 16 { flush() }
    buffer += units
  }
  flush()
  return ["characters": text.count]
}

private let keyCodes: [String: CGKeyCode] = [
  "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9, "b": 11, "q": 12, "w": 13, "e": 14, "r": 15,
  "y": 16, "t": 17, "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26, "-": 27, "8": 28, "0": 29,
  "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35, "return": 36, "enter": 36, "l": 37, "j": 38, "'": 39, "k": 40, ";": 41,
  "\\": 42, ",": 43, "/": 44, "n": 45, "m": 46, ".": 47, "tab": 48, "space": 49, "`": 50, "backspace": 51, "delete": 51,
  "escape": 53, "esc": 53, "f5": 96, "f6": 97, "f7": 98, "f3": 99, "f8": 100, "f9": 101, "f11": 103, "f10": 109, "f12": 111,
  "home": 115, "pageup": 116, "forwarddelete": 117, "f4": 118, "end": 119, "f2": 120, "pagedown": 121, "f1": 122,
  "left": 123, "right": 124, "down": 125, "up": 126,
]

func pressKey(_ app: NSRunningApplication, _ params: Params) throws -> JSON {
  try requireInputPermission()
  let combo = try params.string("key", max: 60).lowercased().replacingOccurrences(of: " ", with: "")
  var parts = combo.split(separator: "+", omittingEmptySubsequences: false).map(String.init)
  if combo.hasSuffix("++") { parts = Array(parts.dropLast(2)) + ["="] } // "cmd++" means the plus/equals key
  guard let last = parts.popLast(), let code = keyCodes[last] else { throw HelperError.invalid("Unsupported key \(combo).") }
  var flags: CGEventFlags = []
  for part in parts { flags.insert(try modifier(part)) }
  if [123, 124, 125, 126].contains(code) { flags.insert(.maskNumericPad) }
  if (96...126).contains(code) { flags.insert(.maskSecondaryFn) }
  let repeats = try params.optionalInt("repeat", 1, min: 1, max: 20)
  try requireFrontmost(app)
  for _ in 0..<repeats {
    key(code, true, flags: flags, pid: app.processIdentifier)
    key(code, false, flags: flags, pid: app.processIdentifier)
    pause(0.02)
  }
  return ["key": combo, "repeat": repeats]
}
