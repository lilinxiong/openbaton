import Cocoa
import WebKit

final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, WKUIDelegate, WKNavigationDelegate, WKScriptMessageHandler {
  private let mode: LaunchMode
  private(set) var window: NSWindow!
  private(set) var webView: WKWebView!
  private(set) var contentBackgroundView: NSView!
  private var titleObservation: NSKeyValueObservation?

  var statusItem: NSStatusItem?
  var statusSummaryItem: NSMenuItem?

  var targetURL: URL?
  var serverTask: Task<Void, Never>?
  var serverFinished: DispatchSemaphore?
  var stderrBuffer = RingLogBuffer(maxLines: 80)
  var serverGeneration: UInt64 = 0
  private static let mainWindowFrameAutosaveName: NSWindow.FrameAutosaveName = "OpenBatonMainWindow"
  private(set) var isTerminating = false
  var isShowingDiagnosticPage = false
  var hasLoadedMainPage = false
  var pendingCheckForUpdates = false
  var authWindowController: AuthLoginWindowController?
  var isWebInspectorEnabled = false
  private var frameSaveWorkItem: DispatchWorkItem?
  private var hasPendingFrameSave = false

  init(mode: LaunchMode) {
    self.mode = mode
    switch mode {
    case .passive(let url, _):
      self.targetURL = url
    case .standalone:
      self.targetURL = nil
    }
    super.init()
  }

  var isStandalone: Bool {
    if case .standalone = mode { return true }
    return false
  }

  private var initialSize: NSSize {
    switch mode {
    case .passive(_, let size), .standalone(let size):
      return size
    }
  }

  func applicationDidFinishLaunching(_ notification: Notification) {
    NSApp.setActivationPolicy(.regular)
    applyAppIcon()
    setupMenus()
    if isStandalone {
      setupStatusBar()
    }

    let config = WKWebViewConfiguration()
    config.websiteDataStore = .default()
    config.userContentController.add(self, name: "openbatonTheme")
    if isStandalone {
      config.userContentController.add(self, name: "openbatonHost")
    }
    config.userContentController.add(self, name: "openbatonInspector")
    config.userContentController.add(self, name: "openbatonAuth")

    let launchSize = NSSize(
      width: max(initialSize.width, 1240),
      height: max(initialSize.height, 800)
    )
    let contentRect = NSRect(origin: .zero, size: launchSize)
    let style: NSWindow.StyleMask = [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView]
    window = BatonWindow(contentRect: contentRect, styleMask: style, backing: .buffered, defer: false)
    window.delegate = self
    window.isReleasedWhenClosed = false
    window.title = "OpenBaton"
    window.titlebarAppearsTransparent = true
    window.titlebarSeparatorStyle = .none
    window.isOpaque = false
    window.backgroundColor = .clear
    window.collectionBehavior.insert(.fullScreenPrimary)
    window.minSize = NSSize(width: 900, height: 620)
    if !window.setFrameUsingName(Self.mainWindowFrameAutosaveName) {
      window.center()
    }

    let rootView = NSView(frame: window.contentView?.bounds ?? contentRect)
    window.contentView = rootView
    let contentLayoutGuide = window.contentLayoutGuide as! NSLayoutGuide
    webView = WKWebView(frame: .zero, configuration: config)
    webView.translatesAutoresizingMaskIntoConstraints = false
    webView.uiDelegate = self
    webView.navigationDelegate = self
    contentBackgroundView = NSView()
    contentBackgroundView.wantsLayer = true
    contentBackgroundView.translatesAutoresizingMaskIntoConstraints = false
    rootView.addSubview(contentBackgroundView)
    rootView.addSubview(webView)
    let titlebarBackdrop = NSVisualEffectView()
    titlebarBackdrop.blendingMode = .behindWindow
    titlebarBackdrop.material = .headerView
    titlebarBackdrop.translatesAutoresizingMaskIntoConstraints = false
    rootView.addSubview(titlebarBackdrop)
    let titlebar = NSGlassEffectView()
    titlebar.style = .clear
    titlebar.cornerRadius = 0
    titlebar.translatesAutoresizingMaskIntoConstraints = false
    rootView.addSubview(titlebar)
    NSLayoutConstraint.activate([
      webView.topAnchor.constraint(equalTo: contentLayoutGuide.topAnchor),
      webView.bottomAnchor.constraint(equalTo: rootView.bottomAnchor),
      webView.leadingAnchor.constraint(equalTo: rootView.leadingAnchor),
      webView.trailingAnchor.constraint(equalTo: rootView.trailingAnchor),
      contentBackgroundView.topAnchor.constraint(equalTo: webView.topAnchor),
      contentBackgroundView.bottomAnchor.constraint(equalTo: webView.bottomAnchor),
      contentBackgroundView.leadingAnchor.constraint(equalTo: webView.leadingAnchor),
      contentBackgroundView.trailingAnchor.constraint(equalTo: webView.trailingAnchor),
      titlebarBackdrop.topAnchor.constraint(equalTo: rootView.topAnchor),
      titlebarBackdrop.bottomAnchor.constraint(equalTo: contentLayoutGuide.topAnchor),
      titlebarBackdrop.leadingAnchor.constraint(equalTo: rootView.leadingAnchor),
      titlebarBackdrop.trailingAnchor.constraint(equalTo: rootView.trailingAnchor),
      titlebar.topAnchor.constraint(equalTo: rootView.topAnchor),
      titlebar.bottomAnchor.constraint(equalTo: contentLayoutGuide.topAnchor),
      titlebar.leadingAnchor.constraint(equalTo: rootView.leadingAnchor),
      titlebar.trailingAnchor.constraint(equalTo: rootView.trailingAnchor),
    ])

    applyWindowAppearance("system")

    titleObservation = webView.observe(\.title, options: [.new]) { [weak self] view, _ in
      if let title = view.title, !title.isEmpty {
        DispatchQueue.main.async {
          self?.window.title = title
        }
      }
    }

    showMainWindow()

    switch mode {
    case .passive(let url, _):
      webView.load(URLRequest(url: url))
    case .standalone:
      startManagedServer()
    }
  }

  func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
    return !isStandalone
  }

  func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
    showMainWindow()
    return true
  }

  func windowDidMove(_ notification: Notification) {
    guard notification.object as? NSWindow === window else { return }
    scheduleFrameSave()
  }

  func windowDidResize(_ notification: Notification) {
    guard notification.object as? NSWindow === window else { return }
    scheduleFrameSave()
  }

  func windowDidEndLiveResize(_ notification: Notification) {
    guard notification.object as? NSWindow === window else { return }
    flushFrameSave()
  }

  private func scheduleFrameSave() {
    guard let win = window, win.isVisible else { return }
    hasPendingFrameSave = true
    frameSaveWorkItem?.cancel()
    let workItem = DispatchWorkItem { [weak self] in
      self?.flushFrameSave()
    }
    frameSaveWorkItem = workItem
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.35, execute: workItem)
  }

  private func flushFrameSave() {
    frameSaveWorkItem?.cancel()
    frameSaveWorkItem = nil
    guard hasPendingFrameSave, let win = window else { return }
    hasPendingFrameSave = false
    win.saveFrame(usingName: Self.mainWindowFrameAutosaveName)
  }

  func windowShouldClose(_ sender: NSWindow) -> Bool {
    flushFrameSave()
    if isStandalone {
      sender.orderOut(nil)
      return false
    }
    return true
  }

  func applicationWillTerminate(_ notification: Notification) {
    isTerminating = true
    flushFrameSave()
    authWindowController?.cancelAndClose()
    authWindowController = nil
    stopServerSync()
  }

  func showMainWindow() {
    guard let win = window else { return }
    if win.isMiniaturized {
      win.deminiaturize(nil)
    }
    win.makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: true)
    if !isShowingDiagnosticPage, webView?.url?.host == "127.0.0.1" {
      webView?.evaluateJavaScript(
        "window.dispatchEvent(new Event('openbaton:window-shown'))",
        completionHandler: nil
      )
    }
  }
}
