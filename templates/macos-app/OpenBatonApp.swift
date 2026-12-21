import Cocoa
import WebKit
import AsyncAlgorithms

@MainActor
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
  var stderrBuffer = RingLogBuffer(maxLines: 80)
  var serverGeneration: UInt64 = 0
  private static let mainWindowFrameAutosaveName: NSWindow.FrameAutosaveName = "OpenBatonMainWindow"
  private(set) var isTerminating = false
  private var isTerminationReplySent = false
  private var terminationTimer: Timer?
  var isShowingDiagnosticPage = false
  var hasLoadedMainPage = false
  var pendingCheckForUpdates = false
  var authWindowController: AuthLoginWindowController?
  var isWebInspectorEnabled = false
  private var frameSaveTask: Task<Void, Never>?
  private var frameSaveEvents: AsyncStream<UInt64>.Continuation?
  private var frameSaveGeneration: UInt64 = 0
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

    titleObservation = webView.observe(\.title, options: [.new]) { [weak self] _, change in
      if let title = change.newValue ?? nil, !title.isEmpty {
        Task { @MainActor in
          self?.window.title = title
        }
      }
    }

    let (events, continuation) = AsyncStream.makeStream(of: UInt64.self, bufferingPolicy: .bufferingNewest(1))
    frameSaveEvents = continuation
    frameSaveTask = Task { [weak self] in
      for await generation in events.debounce(for: .milliseconds(350)) {
        guard let self, !Task.isCancelled else { return }
        if generation == self.frameSaveGeneration {
          self.flushFrameSave()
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
    frameSaveGeneration &+= 1
    frameSaveEvents?.yield(frameSaveGeneration)
  }

  private func flushFrameSave() {
    frameSaveGeneration &+= 1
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

  func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
    guard !isTerminating else { return .terminateLater }
    isTerminating = true
    flushFrameSave()
    frameSaveEvents?.finish()
    frameSaveTask?.cancel()
    authWindowController?.cancelAndClose()
    authWindowController = nil
    guard let task = serverTask else { return .terminateNow }
    task.cancel()
    // AppKit can enter a modal run loop while waiting for the termination reply.
    // A main-actor Task alone cannot reliably resume in that mode.
    let modes: [RunLoop.Mode] = [.common, .modalPanel]
    let timer = Timer(timeInterval: 2, repeats: false) { [weak self] _ in
      MainActor.assumeIsolated {
        self?.replyToTermination()
      }
    }
    terminationTimer = timer
    for mode in modes {
      RunLoop.main.add(timer, forMode: mode)
    }
    Task.detached { [weak self] in
      await task.value
      RunLoop.main.perform(inModes: modes) {
        MainActor.assumeIsolated {
          self?.replyToTermination()
        }
      }
    }
    return .terminateLater
  }

  private func replyToTermination() {
    guard !isTerminationReplySent else { return }
    isTerminationReplySent = true
    terminationTimer?.invalidate()
    terminationTimer = nil
    NSApp.reply(toApplicationShouldTerminate: true)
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
