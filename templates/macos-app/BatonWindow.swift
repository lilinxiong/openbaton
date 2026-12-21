import Cocoa

final class BatonWindow: NSWindow {
  override func sendEvent(_ event: NSEvent) {
    guard event.type == .leftMouseDown
      || (event.type == .leftMouseUp && event.clickCount == 2) else {
      super.sendEvent(event)
      return
    }
    let loc = event.locationInWindow
    let inTitlebar = !styleMask.contains(.fullScreen)
      && loc.y > contentLayoutRect.maxY && loc.y <= frame.height
    let pastTrafficLights = loc.x > 78
    if inTitlebar && pastTrafficLights {
      if event.type == .leftMouseDown, titlebarAppearsTransparent {
        // AppKit's transparent-titlebar drag can jump between displays.
        // Dispatch the initial mouse event using the standard titlebar.
        titlebarAppearsTransparent = false
        defer { titlebarAppearsTransparent = true }
        super.sendEvent(event)
        return
      }
      if event.type == .leftMouseUp, event.clickCount == 2 {
        let action = UserDefaults.standard.string(forKey: "AppleActionOnDoubleClick") ?? "Maximize"
        if action == "Minimize" {
          performMiniaturize(nil)
        } else if action != "None" {
          performZoom(nil)
        }
        return
      }
    }
    super.sendEvent(event)
  }
}
