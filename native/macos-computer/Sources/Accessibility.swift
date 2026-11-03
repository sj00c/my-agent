import AppKit
import ApplicationServices

private let summaryAttributes = [
  kAXRoleAttribute, kAXSubroleAttribute, kAXTitleAttribute, kAXDescriptionAttribute, kAXValueAttribute,
  kAXIdentifierAttribute, kAXEnabledAttribute, kAXFocusedAttribute, kAXPositionAttribute, kAXSizeAttribute,
  kAXChildrenAttribute, kAXPlaceholderValueAttribute, kAXSelectedAttribute,
] as [String]

func requireAccessibility() throws {
  guard AXIsProcessTrusted() else { throw HelperError("permission", "Accessibility permission is not granted to My-bot Computer Use.") }
}

private func present(_ value: AnyObject?) -> AnyObject? {
  guard let value else { return nil }
  if CFGetTypeID(value) == AXValueGetTypeID(), AXValueGetType(value as! AXValue) == .axError { return nil }
  return value
}

private func clip(_ value: String, _ max: Int) -> String { value.count > max ? String(value.prefix(max)) + "…" : value }

func elementFrame(_ element: AXUIElement) -> CGRect? {
  var position: AnyObject?, size: AnyObject?
  guard AXUIElementCopyAttributeValue(element, kAXPositionAttribute as CFString, &position) == .success,
        AXUIElementCopyAttributeValue(element, kAXSizeAttribute as CFString, &size) == .success else { return nil }
  return frame(position, size)
}

private func frame(_ position: AnyObject?, _ size: AnyObject?) -> CGRect? {
  guard let position = present(position), let size = present(size), CFGetTypeID(position) == AXValueGetTypeID(), CFGetTypeID(size) == AXValueGetTypeID() else { return nil }
  var point = CGPoint.zero, extent = CGSize.zero
  guard AXValueGetValue(position as! AXValue, .cgPoint, &point), AXValueGetValue(size as! AXValue, .cgSize, &extent) else { return nil }
  return CGRect(origin: point, size: extent)
}

func actionNames(_ element: AXUIElement) -> [String] {
  var names: CFArray?
  guard AXUIElementCopyActionNames(element, &names) == .success, let list = names as? [String] else { return [] }
  return list
}

private func scalar(_ value: AnyObject?) -> Any? {
  guard let value = present(value) else { return nil }
  if let text = value as? String { return clip(text, 300) }
  if let number = value as? NSNumber { return CFGetTypeID(number) == CFBooleanGetTypeID() ? number.boolValue : (number.doubleValue.isFinite ? number.doubleValue : nil) }
  if let url = value as? URL { return clip(url.absoluteString, 300) }
  return nil
}

/// Element references are valid only for the latest snapshot of one process. A new snapshot or a
/// different PID makes old IDs stale, so a model cannot act on an element it has not just seen.
final class ElementCache {
  private(set) var pid: pid_t = 0
  private(set) var generation = 0
  private var elements: [AXUIElement] = []

  func reset(_ pid: pid_t) { self.pid = pid; generation += 1; elements = [] }
  func add(_ element: AXUIElement) -> String { elements.append(element); return "\(generation).\(elements.count - 1)" }
  func lookup(_ id: String, pid: pid_t) throws -> AXUIElement {
    let parts = id.split(separator: ".")
    guard parts.count == 2, let generation = Int(parts[0]), let index = Int(parts[1]) else { throw HelperError.invalid("Malformed element_id.") }
    guard pid == self.pid, generation == self.generation, index >= 0, index < elements.count else {
      throw HelperError("stale", "element_id is stale; call computer_app_state again.")
    }
    return elements[index]
  }
}

let elementCache = ElementCache()

func appState(_ app: NSRunningApplication, _ params: Params) throws -> JSON {
  try requireAccessibility()
  let maxNodes = try params.optionalInt("maxNodes", 250, min: 10, max: 800)
  let maxDepth = try params.optionalInt("maxDepth", 14, min: 1, max: 40)
  let includeMenuBar = params.bool("includeMenuBar", false)
  let pid = app.processIdentifier
  let root = AXUIElementCreateApplication(pid)
  AXUIElementSetMessagingTimeout(root, 1.5)
  elementCache.reset(pid)
  var nodes: [JSON] = []
  var truncated = false
  var focused: AnyObject?
  AXUIElementCopyAttributeValue(root, kAXFocusedUIElementAttribute as CFString, &focused)
  let focusedElement = present(focused).map { $0 as! AXUIElement }
  var focusedId: String?

  var tops: [AXUIElement] = []
  var windows: AnyObject?
  if AXUIElementCopyAttributeValue(root, kAXWindowsAttribute as CFString, &windows) == .success, let list = windows as? [AXUIElement] { tops += list.prefix(20) }
  if includeMenuBar {
    var bar: AnyObject?
    if AXUIElementCopyAttributeValue(root, kAXMenuBarAttribute as CFString, &bar) == .success, let element = present(bar) { tops.append(element as! AXUIElement) }
  }
  if tops.isEmpty, focusedElement == nil { throw HelperError("no_window", "The app exposes no accessible windows.") }

  var stack: [(AXUIElement, Int, String?)] = tops.reversed().map { ($0, 0, nil) }
  while let (element, depth, parent) = stack.popLast() {
    if nodes.count >= maxNodes { truncated = true; break }
    var values: CFArray?
    guard AXUIElementCopyMultipleAttributeValues(element, summaryAttributes as CFArray, AXCopyMultipleAttributeOptions(rawValue: 0), &values) == .success,
          let list = values as [AnyObject]?, list.count == summaryAttributes.count else { continue }
    let role = present(list[0]) as? String ?? "AXUnknown"
    let subrole = present(list[1]) as? String
    let id = elementCache.add(element)
    if let focusedElement, CFEqual(focusedElement, element) { focusedId = id }
    var node: JSON = ["id": id, "role": role, "depth": depth]
    if let parent { node["parent"] = parent }
    if let subrole { node["subrole"] = subrole }
    if let title = scalar(list[2]) as? String, !title.isEmpty { node["title"] = title }
    if let description = scalar(list[3]) as? String, !description.isEmpty { node["description"] = description }
    // Secure text never leaves the helper, even as a length hint.
    let secure = role == "AXSecureTextField" || subrole == "AXSecureTextField"
    if secure { node["secure"] = true } else if let value = scalar(list[4]) { node["value"] = value }
    if let identifier = scalar(list[5]) as? String, !identifier.isEmpty { node["identifier"] = clip(identifier, 120) }
    if let enabled = scalar(list[6]) as? Bool, !enabled { node["enabled"] = false }
    if let isFocused = scalar(list[7]) as? Bool, isFocused { node["focused"] = true }
    if let rect = frame(list[8], list[9]) { node["frame"] = frameJSON(rect) }
    if let placeholder = scalar(list[11]) as? String, !placeholder.isEmpty { node["placeholder"] = placeholder }
    if let selected = scalar(list[12]) as? Bool, selected { node["selected"] = true }
    let actions = actionNames(element).filter { !$0.hasPrefix("AXShowAlternateUI") && !$0.hasPrefix("AXShowDefaultUI") }
    if !actions.isEmpty { node["actions"] = Array(actions.prefix(8)) }
    var settable = DarwinBoolean(false)
    if !secure, AXUIElementIsAttributeSettable(element, kAXValueAttribute as CFString, &settable) == .success, settable.boolValue { node["settable"] = true }
    if depth + 1 < maxDepth, let children = present(list[10]) as? [AXUIElement] {
      if children.count > 150 { node["childrenTruncated"] = children.count; truncated = true }
      for child in children.prefix(150).reversed() { stack.append((child, depth + 1, id)) }
    }
    nodes.append(node)
  }
  var result: JSON = ["nodes": nodes, "truncated": truncated, "windows": appWindows(pid).map(windowJSON)]
  if let focusedId { result["focusedId"] = focusedId }
  return result
}

func setValue(_ app: NSRunningApplication, _ params: Params) throws -> JSON {
  try requireAccessibility()
  let element = try elementCache.lookup(try params.string("elementId", max: 40), pid: app.processIdentifier)
  let text = params["value"] as? String ?? ""
  guard text.utf16.count <= 20000, !text.contains("\0") else { throw HelperError.invalid("value must be a string up to 20000 characters.") }
  var settable = DarwinBoolean(false)
  guard AXUIElementIsAttributeSettable(element, kAXValueAttribute as CFString, &settable) == .success, settable.boolValue else {
    throw HelperError("unsupported", "This element's value is not settable.")
  }
  var current: AnyObject?
  AXUIElementCopyAttributeValue(element, kAXValueAttribute as CFString, &current)
  let value: CFTypeRef
  if let number = present(current) as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() {
    guard let parsed = Double(text.trimmingCharacters(in: .whitespaces)), parsed.isFinite else { throw HelperError.invalid("This element expects a numeric value.") }
    value = NSNumber(value: parsed)
  } else { value = text as CFString }
  let status = AXUIElementSetAttributeValue(element, kAXValueAttribute as CFString, value)
  guard status == .success else { throw HelperError("failed", "Setting the value failed (AX error \(status.rawValue)).") }
  return ["elementId": params["elementId"] as Any]
}

func performAction(_ app: NSRunningApplication, _ params: Params) throws -> JSON {
  try requireAccessibility()
  let element = try elementCache.lookup(try params.string("elementId", max: 40), pid: app.processIdentifier)
  let action = try params.string("action", max: 80)
  guard actionNames(element).contains(action) else { throw HelperError("unsupported", "The element does not support \(action).") }
  let status = AXUIElementPerformAction(element, action as CFString)
  guard status == .success else { throw HelperError("failed", "\(action) failed (AX error \(status.rawValue)).") }
  return ["elementId": params["elementId"] as Any, "action": action]
}
