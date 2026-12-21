import Cocoa

final class BatonWindow: NSWindow {
  override func sendEvent(_ event: NSEvent) {
    if event.type == .leftMouseUp, event.clickCount == 2 {
      let loc = event.locationInWindow
      let inTitlebar = loc.y > contentLayoutRect.maxY && loc.y <= frame.height
      let pastTrafficLights = loc.x > 78
      if inTitlebar && pastTrafficLights {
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
