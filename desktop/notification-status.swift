// Prints the macOS notification authorization state of the enclosing app bundle.
// Installed by desktop/package.mjs as My-bot.app/Contents/MacOS/notification-status so that
// Bundle.main (and therefore UNUserNotificationCenter) resolves to My-bot's bundle identifier.
// Output: granted | denied | not-determined | provisional | unknown
import Foundation
import UserNotifications

guard Bundle.main.bundleIdentifier != nil else {
  print("unknown")
  exit(0)
}

let done = DispatchSemaphore(value: 0)
var status = "unknown"
UNUserNotificationCenter.current().getNotificationSettings { settings in
  switch settings.authorizationStatus {
  case .authorized, .ephemeral: status = "granted"
  case .denied: status = "denied"
  case .notDetermined: status = "not-determined"
  case .provisional: status = "provisional"
  @unknown default: status = "unknown"
  }
  done.signal()
}
if done.wait(timeout: .now() + 5) == .timedOut { status = "unknown" }
print(status)
