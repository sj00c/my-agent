import AppKit
import ApplicationServices
import CoreGraphics

let attribution = establishOwnResponsibility()

func permissions() -> JSON {
  [
    "accessibility": AXIsProcessTrusted(), "screenRecording": CGPreflightScreenCaptureAccess(),
    "attribution": attribution == .helper ? "helper" : "inherited",
    "bundleId": Bundle.main.bundleIdentifier ?? "", "executable": Bundle.main.executablePath ?? "", "pid": Int(getpid()), "version": 1,
  ]
}

@MainActor
func handle(_ method: String, _ params: Params) async throws -> JSON {
  switch method {
  case "ping": return ["pong": true]
  case "permissions": return permissions()
  case "requestPermission":
    switch try params.string("kind", max: 40) {
    case "accessibility": _ = AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary)
    case "screenRecording": _ = CGRequestScreenCaptureAccess()
    default: throw HelperError.invalid("kind must be accessibility or screenRecording.")
    }
    return permissions()
  case "apps":
    return ["running": runningApps(), "launchable": params.bool("launchable", true) ? launchableApps() : []]
  case "processInfo":
    let pid = try params.int("pid")
    guard let app = NSRunningApplication(processIdentifier: pid_t(pid)) else { return ["pid": pid, "running": false] }
    return describe(app)
  case "launch":
    let bundleId = try params.string("bundleId", max: 300)
    return try await withCheckedThrowingContinuation { continuation in launchApp(bundleId) { continuation.resume(with: $0) } }
  case "windows":
    let app = try targetApp(params)
    return ["windows": appWindows(app.processIdentifier).map(windowJSON)]
  case "state": return try appState(try targetApp(params), params)
  case "screenshot": return try await screenshot(try targetApp(params), params)
  case "click": return try click(try targetApp(params), params)
  case "move": return try move(try targetApp(params), params)
  case "drag": return try drag(try targetApp(params), params)
  case "scroll": return try scroll(try targetApp(params), params)
  case "type": return try typeText(try targetApp(params), params)
  case "key": return try pressKey(try targetApp(params), params)
  case "setValue": return try setValue(try targetApp(params), params)
  case "action": return try performAction(try targetApp(params), params)
  default: throw HelperError.invalid("Unknown method \(method).")
  }
}

/// Requests run strictly one at a time, in arrival order, on the main actor.
let queue = AsyncStream<String>.makeStream()
Task { @MainActor in
  for await line in queue.stream {
    guard let data = line.data(using: .utf8), let object = try? JSONSerialization.jsonObject(with: data) as? JSON,
          let id = object["id"] as? String, !id.isEmpty, id.count <= 100, let method = object["method"] as? String else {
      Output.send(["id": "", "ok": false, "error": ["code": "invalid", "message": "Malformed request."]]); continue
    }
    do { Output.reply(id, try await handle(method, object["params"] as? Params ?? [:])) }
    catch { Output.fail(id, error) }
  }
  exit(0)
}

Thread.detachNewThread {
  while let line = readLine(strippingNewline: true) {
    if line.utf8.count > 1_048_576 { Output.send(["id": "", "ok": false, "error": ["code": "invalid", "message": "Request too large."]]); continue }
    if !line.isEmpty { queue.continuation.yield(line) }
  }
  queue.continuation.finish()
}

let application = NSApplication.shared
application.setActivationPolicy(.prohibited)
application.run()
