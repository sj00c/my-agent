import AppKit
import ApplicationServices
import CoreGraphics

func launchMillis(_ app: NSRunningApplication) -> Double { (app.launchDate?.timeIntervalSince1970 ?? 0) * 1000 }

func describe(_ app: NSRunningApplication) -> JSON {
  [
    "bundleId": app.bundleIdentifier ?? "", "name": app.localizedName ?? app.bundleIdentifier ?? "",
    "pid": Int(app.processIdentifier), "active": app.isActive, "hidden": app.isHidden,
    "launchedAt": launchMillis(app), "running": !app.isTerminated, "path": app.bundleURL?.path ?? "",
    "fileName": app.bundleURL?.deletingPathExtension().lastPathComponent ?? "",
  ]
}

func runningApps() -> [JSON] {
  NSWorkspace.shared.runningApplications
    .filter { $0.activationPolicy == .regular && $0.bundleIdentifier != nil && !$0.isTerminated }
    .map(describe)
}

func launchableApps(limit: Int = 1500) -> [JSON] {
  let manager = FileManager.default
  var roots = ["/Applications", "/Applications/Utilities", "/System/Applications", "/System/Applications/Utilities"]
  roots.append(manager.homeDirectoryForCurrentUser.appendingPathComponent("Applications").path)
  var seen = Set<String>()
  var result: [JSON] = []
  for root in roots {
    guard let names = try? manager.contentsOfDirectory(atPath: root) else { continue }
    for name in names.sorted() where name.hasSuffix(".app") {
      if result.count >= limit { return result }
      let url = URL(fileURLWithPath: root).appendingPathComponent(name)
      guard let bundle = Bundle(url: url), let id = bundle.bundleIdentifier, !seen.contains(id.lowercased()) else { continue }
      seen.insert(id.lowercased())
      let display = bundle.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String
        ?? bundle.object(forInfoDictionaryKey: "CFBundleName") as? String
        ?? String(name.dropLast(4))
      result.append(["bundleId": id, "name": display, "path": url.path, "fileName": String(name.dropLast(4))])
    }
  }
  return result
}

/// Binds a request to the exact live process the server targeted. A relaunched app gets a new
/// PID or launch date and is rejected as stale instead of silently retargeted.
func targetApp(_ params: Params) throws -> NSRunningApplication {
  let pid = try params.int("pid")
  let bundleId = try params.string("bundleId", max: 300)
  guard let app = NSRunningApplication(processIdentifier: pid_t(pid)), !app.isTerminated else {
    throw HelperError("target_stale", "The target app is no longer running.")
  }
  guard app.bundleIdentifier?.lowercased() == bundleId.lowercased() else { throw HelperError("target_stale", "The target PID now belongs to a different app.") }
  if let expected = params["launchedAt"] as? NSNumber, expected.doubleValue > 0, abs(expected.doubleValue - launchMillis(app)) > 1 {
    throw HelperError("target_stale", "The target app was relaunched.")
  }
  return app
}

func launchApp(_ bundleId: String, completion: @escaping (Result<JSON, Error>) -> Void) {
  guard let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleId) else {
    completion(.failure(HelperError("not_found", "No installed app has bundle ID \(bundleId)."))); return
  }
  let configuration = NSWorkspace.OpenConfiguration()
  configuration.activates = true
  configuration.addsToRecentItems = false
  NSWorkspace.shared.openApplication(at: url, configuration: configuration) { app, error in
    DispatchQueue.main.async {
      guard let app else { completion(.failure(HelperError("failed", error?.localizedDescription ?? "The app did not launch."))); return }
      let deadline = Date().addingTimeInterval(15)
      func poll() {
        if app.isFinishedLaunching || Date() > deadline { completion(.success(describe(app))); return }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.1, execute: poll)
      }
      poll()
    }
  }
}

struct WindowInfo {
  let id: CGWindowID
  let pid: pid_t
  let owner: String
  let title: String
  let layer: Int
  let alpha: Double
  let frame: CGRect
}

/// On-screen windows, front to back, in global top-left-origin points (same space as CGEvent).
func onScreenWindows() -> [WindowInfo] {
  guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { return [] }
  return list.compactMap { item in
    guard let id = item[kCGWindowNumber as String] as? NSNumber, let pid = item[kCGWindowOwnerPID as String] as? NSNumber,
          let bounds = item[kCGWindowBounds as String] as? NSDictionary, let frame = CGRect(dictionaryRepresentation: bounds) else { return nil }
    return WindowInfo(id: CGWindowID(id.uint32Value), pid: pid_t(pid.int32Value), owner: item[kCGWindowOwnerName as String] as? String ?? "",
                      title: item[kCGWindowName as String] as? String ?? "", layer: (item[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0,
                      alpha: (item[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1, frame: frame)
  }
}

func appWindows(_ pid: pid_t) -> [WindowInfo] {
  onScreenWindows().filter { $0.pid == pid && $0.layer == 0 && $0.alpha > 0 && $0.frame.width >= 2 && $0.frame.height >= 2 }
}

func frameJSON(_ rect: CGRect) -> JSON {
  ["x": Double(rect.origin.x), "y": Double(rect.origin.y), "width": Double(rect.width), "height": Double(rect.height)]
}

func windowJSON(_ window: WindowInfo) -> JSON { ["windowId": Int(window.id), "title": window.title, "frame": frameJSON(window.frame)] }

/// Never falls back to another app's window or the whole display.
func targetWindow(_ app: NSRunningApplication, _ params: Params) throws -> WindowInfo {
  let windows = appWindows(app.processIdentifier)
  if params["windowId"] != nil, !(params["windowId"] is NSNull) {
    let id = try params.int("windowId")
    guard let window = windows.first(where: { Int($0.id) == id }) else { throw HelperError("stale", "Window \(id) is not an on-screen window of the target app.") }
    return window
  }
  guard let first = windows.first else { throw HelperError("no_window", "The target app has no visible on-screen window (it may be minimized, hidden, or on another Space).") }
  return first
}

/// The frontmost visible window under a global point must belong to the target process.
func requireHit(_ point: CGPoint, pid: pid_t) throws {
  let own = getpid()
  for window in onScreenWindows() where window.pid != own && window.alpha > 0 && window.frame.contains(point) {
    if window.pid == pid { return }
    throw HelperError("covered", "Point (\(Int(point.x)), \(Int(point.y))) is covered by \(window.owner.isEmpty ? "another window" : window.owner); refusing to act outside the target app.")
  }
  throw HelperError("outside", "Point (\(Int(point.x)), \(Int(point.y))) is not over a window of the target app.")
}

func activate(_ app: NSRunningApplication) {
  if app.isActive { return }
  let element = AXUIElementCreateApplication(app.processIdentifier)
  AXUIElementSetAttributeValue(element, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
  app.activate(options: [.activateAllWindows])
  let deadline = Date().addingTimeInterval(1.5)
  while !app.isActive && Date() < deadline { RunLoop.current.run(until: Date().addingTimeInterval(0.05)) }
}
