import AppKit
import CoreGraphics
import ScreenCaptureKit

/// Captures exactly one window of the target app with ScreenCaptureKit's single-window filter.
/// Occluding windows and the rest of the display are never included.
@MainActor
func screenshot(_ app: NSRunningApplication, _ params: Params) async throws -> JSON {
  guard CGPreflightScreenCaptureAccess() else { throw HelperError("permission", "Screen Recording permission is not granted to My-bot Computer Use.") }
  let window = try targetWindow(app, params)
  let maxDimension = try params.optionalInt("maxDimension", 1440, min: 320, max: 2560)
  let content: SCShareableContent
  do { content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true) }
  catch { throw HelperError("permission", "Screen capture is unavailable: \(error.localizedDescription)") }
  guard let captured = content.windows.first(where: { $0.windowID == window.id && $0.owningApplication?.processID == app.processIdentifier }) else {
    throw HelperError("stale", "Window \(window.id) is no longer capturable.")
  }
  let filter = SCContentFilter(desktopIndependentWindow: captured)
  let pixelScale = CGFloat(filter.pointPixelScale)
  var width = window.frame.width * pixelScale, height = window.frame.height * pixelScale
  let shrink = min(1, CGFloat(maxDimension) / max(width, height))
  width = (width * shrink).rounded(); height = (height * shrink).rounded()
  let configuration = SCStreamConfiguration()
  configuration.width = max(1, Int(width))
  configuration.height = max(1, Int(height))
  configuration.showsCursor = false
  configuration.ignoreShadowsSingleWindow = true
  let image: CGImage
  do { image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: configuration) }
  catch { throw HelperError("failed", "Window capture failed: \(error.localizedDescription)") }
  let format = (params["format"] as? String) == "png" ? "png" : "jpeg"
  let representation = NSBitmapImageRep(cgImage: image)
  guard let data = format == "png" ? representation.representation(using: .png, properties: [:])
          : representation.representation(using: .jpeg, properties: [.compressionFactor: 0.8]) else { throw HelperError("failed", "Could not encode the screenshot.") }
  let scale = CGFloat(image.width) / window.frame.width
  screenshotScale[window.id] = scale
  return [
    "data": data.base64EncodedString(), "mimeType": format == "png" ? "image/png" : "image/jpeg",
    "width": image.width, "height": image.height, "scale": Double(scale), "window": windowJSON(window),
  ]
}
