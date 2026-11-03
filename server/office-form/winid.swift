// Prints the CoreGraphics window number of the first large on-screen document window owned by an app whose name
// contains any of the arguments (the owner name is localized: Hancom Office HWP shows as "한글" on a Korean Mac), so
// `screencapture -l <id>` can capture it without bringing the app to the front.
import CoreGraphics

let owners = CommandLine.arguments.count > 1 ? Array(CommandLine.arguments.dropFirst()) : ["Hancom"]
let list = CGWindowListCopyWindowInfo([.optionAll], kCGNullWindowID) as? [[String: Any]] ?? []
for window in list {
  let name = window[kCGWindowOwnerName as String] as? String ?? ""
  let layer = window[kCGWindowLayer as String] as? Int ?? 1
  let bounds = window[kCGWindowBounds as String] as? [String: Any] ?? [:]
  let height = bounds["Height"] as? Double ?? 0
  if layer == 0 && height > 500 && owners.contains(where: { name.contains($0) }) {
    print(window[kCGWindowNumber as String] as? Int ?? 0)
    break
  }
}
