import Cocoa
import WebKit

extension AppDelegate {
  func updateStatusMenuText(_ text: String) {
    DispatchQueue.main.async { [weak self] in
      self?.statusSummaryItem?.title = text
    }
  }

  func setupStatusBar() {
    let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
    if let button = item.button {
      button.image = makeStatusBarTemplateImage()
      button.toolTip = "OpenBaton"
    }
    let menu = NSMenu(title: "OpenBaton")
    let summary = NSMenuItem(title: "Status: Starting...", action: nil, keyEquivalent: "")
    summary.isEnabled = false
    menu.addItem(summary)
    menu.addItem(NSMenuItem.separator())
    menu.addItem(withTitle: "Open", action: #selector(handleMenuOpen(_:)), keyEquivalent: "")
    menu.addItem(withTitle: "Reload", action: #selector(handleMenuReload(_:)), keyEquivalent: "")
    menu.addItem(withTitle: "Restart Server", action: #selector(handleMenuRestartServer(_:)), keyEquivalent: "")
    menu.addItem(NSMenuItem.separator())
    menu.addItem(withTitle: "Quit", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
    item.menu = menu
    self.statusItem = item
    self.statusSummaryItem = summary
  }

  private func makeStatusBarTemplateImage() -> NSImage {
    let size = NSSize(width: 18, height: 18)
    let image = NSImage(size: size, flipped: false) { _ in
      NSColor.black.setStroke()
      NSColor.black.setFill()

      // Diagonal conductor baton
      let baton = NSBezierPath()
      baton.lineWidth = 1.9
      baton.lineCapStyle = .round
      baton.move(to: NSPoint(x: 3.4, y: 3.4))
      baton.line(to: NSPoint(x: 13.4, y: 13.4))
      baton.stroke()

      // Handle pommel dot
      let pommel = NSBezierPath(ovalIn: NSRect(x: 2.3, y: 2.3, width: 2.6, height: 2.6))
      pommel.fill()

      // 4-point sparkle near tip
      let spark = NSBezierPath()
      let cx: CGFloat = 13.6
      let cy: CGFloat = 6.2
      let rOuter: CGFloat = 3.1
      let rInner: CGFloat = 1.0
      spark.move(to: NSPoint(x: cx, y: cy + rOuter))
      spark.line(to: NSPoint(x: cx + rInner, y: cy + rInner))
      spark.line(to: NSPoint(x: cx + rOuter, y: cy))
      spark.line(to: NSPoint(x: cx + rInner, y: cy - rInner))
      spark.line(to: NSPoint(x: cx, y: cy - rOuter))
      spark.line(to: NSPoint(x: cx - rInner, y: cy - rInner))
      spark.line(to: NSPoint(x: cx - rOuter, y: cy))
      spark.line(to: NSPoint(x: cx - rInner, y: cy + rInner))
      spark.close()
      spark.fill()

      // Small secondary sparkle above baton
      let mini = NSBezierPath()
      let mx: CGFloat = 6.2
      let my: CGFloat = 13.2
      let mOuter: CGFloat = 2.0
      let mInner: CGFloat = 0.65
      mini.move(to: NSPoint(x: mx, y: my + mOuter))
      mini.line(to: NSPoint(x: mx + mInner, y: my + mInner))
      mini.line(to: NSPoint(x: mx + mOuter, y: my))
      mini.line(to: NSPoint(x: mx + mInner, y: my - mInner))
      mini.line(to: NSPoint(x: mx, y: my - mOuter))
      mini.line(to: NSPoint(x: mx - mInner, y: my - mInner))
      mini.line(to: NSPoint(x: mx - mOuter, y: my))
      mini.line(to: NSPoint(x: mx - mInner, y: my + mInner))
      mini.close()
      mini.fill()

      return true
    }
    image.isTemplate = true
    return image
  }

  @objc private func handleMenuOpen(_ sender: Any?) {
    showMainWindow()
  }

  @objc private func handleMenuReload(_ sender: Any?) {
    showMainWindow()
    guard isStandalone else {
      webView.reload()
      return
    }
    if let url = targetURL, serverTask != nil {
      isShowingDiagnosticPage = false
      if webView.url?.host == "127.0.0.1" {
        webView.reload()
      } else {
        webView.load(URLRequest(url: url))
      }
    } else {
      restartServer()
    }
  }

  @objc private func handleMenuRestartServer(_ sender: Any?) {
    showMainWindow()
    restartServer()
  }

  @objc func checkForUpdates(_ sender: Any?) {
    if let win = window {
      if win.isMiniaturized {
        win.deminiaturize(nil)
      }
      win.makeKeyAndOrderFront(nil)
    }
    NSApp.activate(ignoringOtherApps: true)
    if isMainPageLoaded() {
      pendingCheckForUpdates = false
      dispatchCheckForUpdates()
    } else if !isShowingDiagnosticPage {
      pendingCheckForUpdates = true
    }
  }

  private func isMainPageLoaded() -> Bool {
    guard !isShowingDiagnosticPage,
          hasLoadedMainPage,
          let currentURL = webView?.url,
          !(webView?.isLoading ?? true) else {
      return false
    }
    if let expected = targetURL {
      return currentURL.scheme == expected.scheme &&
             currentURL.host == expected.host &&
             currentURL.port == expected.port
    }
    return currentURL.host == "127.0.0.1"
  }

  func dispatchCheckForUpdates() {
    webView?.evaluateJavaScript(
      "window.dispatchEvent(new CustomEvent('openbaton:check-updates'));",
      completionHandler: nil
    )
  }

  func applyAppIcon() {
    if let resURL = Bundle.main.resourceURL {
      for name in ["AppIcon.icns", "logo.png"] {
        let candidate = resURL.appendingPathComponent(name)
        if let image = NSImage(contentsOf: candidate) {
          NSApp.applicationIconImage = image
          return
        }
      }
    }
  }

  func setupMenus() {
    let mainMenu = NSMenu()

    let appMenuItem = NSMenuItem()
    mainMenu.addItem(appMenuItem)
    let appMenu = NSMenu(title: "OpenBaton")
    let checkUpdatesItem = appMenu.addItem(
      withTitle: "Check for Updates…",
      action: #selector(checkForUpdates(_:)),
      keyEquivalent: ""
    )
    checkUpdatesItem.target = self
    appMenu.addItem(NSMenuItem.separator())
    appMenu.addItem(withTitle: "Hide OpenBaton", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
    let hideOthers = appMenu.addItem(withTitle: "Hide Others", action: #selector(NSApplication.hideOtherApplications(_:)), keyEquivalent: "h")
    hideOthers.keyEquivalentModifierMask = [.command, .option]
    appMenu.addItem(withTitle: "Show All", action: #selector(NSApplication.unhideAllApplications(_:)), keyEquivalent: "")
    appMenu.addItem(NSMenuItem.separator())
    appMenu.addItem(withTitle: "Quit OpenBaton", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
    appMenuItem.submenu = appMenu

    let editMenuItem = NSMenuItem()
    mainMenu.addItem(editMenuItem)
    let editMenu = NSMenu(title: "Edit")
    editMenu.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
    let redo = editMenu.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "z")
    redo.keyEquivalentModifierMask = [.command, .shift]
    editMenu.addItem(NSMenuItem.separator())
    editMenu.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
    editMenu.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
    editMenu.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
    editMenu.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
    editMenuItem.submenu = editMenu

    let viewMenuItem = NSMenuItem()
    mainMenu.addItem(viewMenuItem)
    let viewMenu = NSMenu(title: "View")
    viewMenu.addItem(withTitle: "Reload", action: #selector(handleMenuReload(_:)), keyEquivalent: "r")
    if isStandalone {
      viewMenu.addItem(withTitle: "Restart Server", action: #selector(handleMenuRestartServer(_:)), keyEquivalent: "")
    }
    viewMenuItem.submenu = viewMenu

    let windowMenuItem = NSMenuItem()
    mainMenu.addItem(windowMenuItem)
    let windowMenu = NSMenu(title: "Window")
    windowMenu.addItem(withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
    windowMenu.addItem(withTitle: "Zoom", action: #selector(NSWindow.performZoom(_:)), keyEquivalent: "")
    windowMenu.addItem(NSMenuItem.separator())
    let fullScreenItem = windowMenu.addItem(withTitle: "Toggle Full Screen", action: #selector(NSWindow.toggleFullScreen(_:)), keyEquivalent: "f")
    fullScreenItem.keyEquivalentModifierMask = [.command, .control]
    windowMenu.addItem(NSMenuItem.separator())
    windowMenu.addItem(withTitle: "Close", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
    windowMenuItem.submenu = windowMenu
    NSApp.windowsMenu = windowMenu

    NSApp.mainMenu = mainMenu
  }
}
