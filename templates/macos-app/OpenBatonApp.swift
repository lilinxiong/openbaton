import Cocoa
import WebKit

enum LaunchMode {
  case passive(url: URL, size: NSSize)
  case standalone(size: NSSize)
}

private struct LauncherMetadata: Decodable {
  let version: Int?
  let packageRoot: String?
  let cliEntry: String?
  let runtimePath: String?
  let nodePath: String?
  let bunPath: String?
  let batonPath: String?
  let installPathEnv: String?
}

private struct ResolvedBackendCommand {
  let executable: String
  let arguments: [String]
  let environment: [String: String]
  let source: String
}

private enum BackendResolutionResult {
  case resolved(ResolvedBackendCommand)
  case failed(reason: String, diagnostics: String)
}

private final class RingLogBuffer {
  private let lock = NSLock()
  private var lines: [String] = []
  private var remainder = ""
  private let maxLines: Int

  init(maxLines: Int = 80) {
    self.maxLines = maxLines
  }

  func append(data: Data) {
    guard let text = String(data: data, encoding: .utf8), !text.isEmpty else { return }
    lock.lock()
    defer { lock.unlock() }
    let combined = remainder + text
    var parts = combined.components(separatedBy: "\n")
    remainder = parts.popLast() ?? ""
    for line in parts {
      let trimmed = line.trimmingCharacters(in: .newlines)
      if !trimmed.isEmpty {
        lines.append(trimmed)
      }
    }
    if lines.count > maxLines {
      lines.removeFirst(lines.count - maxLines)
    }
  }

  func snapshot() -> String {
    lock.lock()
    defer { lock.unlock() }
    var all = lines
    let tail = remainder.trimmingCharacters(in: .whitespacesAndNewlines)
    if !tail.isEmpty {
      all.append(tail)
    }
    return all.joined(separator: "\n")
  }

  func clear() {
    lock.lock()
    defer { lock.unlock() }
    lines.removeAll()
    remainder = ""
  }
}

private enum ShellEnvironmentResolver {
  static func loadLauncherMetadata() -> LauncherMetadata? {
    guard let url = Bundle.main.resourceURL?.appendingPathComponent("launcher.json"),
          let data = try? Data(contentsOf: url) else {
      return nil
    }
    return try? JSONDecoder().decode(LauncherMetadata.self, from: data)
  }

  private static func isExecutableFile(_ path: String?) -> Bool {
    guard let path, !path.isEmpty else { return false }
    var isDir: ObjCBool = false
    guard FileManager.default.fileExists(atPath: path, isDirectory: &isDir), !isDir.boolValue else {
      return false
    }
    return FileManager.default.isExecutableFile(atPath: path)
  }

  private static func isRegularFile(_ path: String?) -> Bool {
    guard let path, !path.isEmpty else { return false }
    var isDir: ObjCBool = false
    return FileManager.default.fileExists(atPath: path, isDirectory: &isDir) && !isDir.boolValue
  }

  private static func probeShellEnv(shell: String, args: [String], timeoutSec: TimeInterval) -> [String: String]? {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: shell)
    process.arguments = args
    process.standardInput = FileHandle.nullDevice

    let outPipe = Pipe()
    let errPipe = Pipe()
    process.standardOutput = outPipe
    process.standardError = errPipe

    let outLock = NSLock()
    var outData = Data()
    let readGroup = DispatchGroup()

    readGroup.enter()
    DispatchQueue.global(qos: .utility).async {
      let data = outPipe.fileHandleForReading.readDataToEndOfFile()
      outLock.lock()
      outData.append(data)
      outLock.unlock()
      readGroup.leave()
    }

    readGroup.enter()
    DispatchQueue.global(qos: .utility).async {
      _ = errPipe.fileHandleForReading.readDataToEndOfFile()
      readGroup.leave()
    }

    let exitSem = DispatchSemaphore(value: 0)
    process.terminationHandler = { _ in
      exitSem.signal()
    }

    do {
      try process.run()
    } catch {
      return nil
    }

    if exitSem.wait(timeout: .now() + timeoutSec) == .timedOut {
      if process.isRunning {
        process.terminate()
        let pid = process.processIdentifier
        if pid > 0 {
          DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + 0.25) {
            if process.isRunning {
              kill(pid, SIGKILL)
            }
          }
        }
      }
      return nil
    }

    _ = readGroup.wait(timeout: .now() + 0.5)
    outLock.lock()
    let captured = outData
    outLock.unlock()

    guard let beginMarker = "__BATON_ENV_BEGIN__".data(using: .utf8),
          let endMarker = "__BATON_ENV_END__".data(using: .utf8),
          let beginRange = captured.range(of: beginMarker),
          let endRange = captured.range(of: endMarker, options: [], in: beginRange.upperBound..<captured.endIndex) else {
      return nil
    }

    let payload = captured.subdata(in: beginRange.upperBound..<endRange.lowerBound)
    var parsed: [String: String] = [:]
    for chunk in payload.split(separator: 0) {
      guard let entry = String(data: Data(chunk), encoding: .utf8),
            let eq = entry.firstIndex(of: "=") else {
        continue
      }
      let key = String(entry[..<eq])
      let value = String(entry[entry.index(after: eq)...])
      if !key.isEmpty {
        parsed[key] = value
      }
    }
    return parsed.isEmpty ? nil : parsed
  }

  private static func mergedPath(
    shellPath: String?,
    installPath: String?,
    processPath: String?,
    homeDir: String
  ) -> String {
    let fallbackDirs = [
      "\(homeDir)/.bun/bin",
      "\(homeDir)/.local/bin",
      "\(homeDir)/.npm-global/bin",
      "\(homeDir)/.volta/bin",
      "\(homeDir)/.local/share/mise/shims",
      "\(homeDir)/.asdf/shims",
      "\(homeDir)/bin",
      "/opt/homebrew/bin",
      "/opt/homebrew/sbin",
      "/usr/local/bin",
      "/usr/local/sbin",
      "/usr/bin",
      "/bin",
      "/usr/sbin",
      "/sbin",
    ]

    var seen = Set<String>()
    var ordered: [String] = []
    let sources: [String] = [
      shellPath ?? "",
      installPath ?? "",
      processPath ?? "",
      fallbackDirs.joined(separator: ":"),
    ]
    for raw in sources {
      for dir in raw.split(separator: ":").map(String.init) where !dir.isEmpty {
        if seen.insert(dir).inserted {
          ordered.append(dir)
        }
      }
    }
    return ordered.joined(separator: ":")
  }

  private static func findExecutable(_ name: String, inPath rawPath: String) -> String? {
    for dir in rawPath.split(separator: ":").map(String.init) where !dir.isEmpty {
      let candidate = URL(fileURLWithPath: dir).appendingPathComponent(name).path
      if isExecutableFile(candidate) {
        return candidate
      }
    }
    return nil
  }

  static func resolveBackendCommand() -> BackendResolutionResult {
    let baseEnv = ProcessInfo.processInfo.environment
    let homeDir = baseEnv["HOME"] ?? FileManager.default.homeDirectoryForCurrentUser.path
    let launcher = loadLauncherMetadata()

    let candidateShell = baseEnv["SHELL"].flatMap { isExecutableFile($0) ? $0 : nil }
      ?? (isExecutableFile("/bin/zsh") ? "/bin/zsh" : "/bin/bash")
    let envCommand = "printf '__BATON_ENV_BEGIN__'; /usr/bin/env -0; printf '__BATON_ENV_END__'"

    var probedEnv: [String: String]? = nil
    var shellNote = "interactive login shell (\(candidateShell) -l -i -c)"
    if isExecutableFile(candidateShell) {
      probedEnv = probeShellEnv(shell: candidateShell, args: ["-l", "-i", "-c", envCommand], timeoutSec: 2.5)
      if probedEnv == nil {
        shellNote = "login shell fallback (\(candidateShell) -l -c)"
        probedEnv = probeShellEnv(shell: candidateShell, args: ["-l", "-c", envCommand], timeoutSec: 1.0)
      }
      if probedEnv == nil {
        shellNote = "fallback PATH only (shell probe timed out or returned no env)"
      }
    } else {
      shellNote = "fallback PATH only (shell unavailable)"
    }

    var mergedEnv = baseEnv
    let ignoredKeys: Set<String> = ["PWD", "OLDPWD", "SHLVL", "_", "TERM_SESSION_ID"]
    if let probed = probedEnv {
      for (key, value) in probed where !ignoredKeys.contains(key) {
        mergedEnv[key] = value
      }
    }
    mergedEnv["HOME"] = mergedEnv["HOME"] ?? homeDir

    let finalPath = mergedPath(
      shellPath: probedEnv?["PATH"],
      installPath: launcher?.installPathEnv,
      processPath: baseEnv["PATH"],
      homeDir: homeDir
    )
    mergedEnv["PATH"] = finalPath

    if let cliEntry = launcher?.cliEntry, isRegularFile(cliEntry) {
      let needsBun = cliEntry.hasSuffix(".ts")
      var runtimeCandidates: [String] = []
      if needsBun {
        if let bun = launcher?.bunPath { runtimeCandidates.append(bun) }
        if let rt = launcher?.runtimePath, URL(fileURLWithPath: rt).lastPathComponent.contains("bun") {
          runtimeCandidates.append(rt)
        }
        if let onPath = findExecutable("bun", inPath: finalPath) {
          runtimeCandidates.append(onPath)
        }
      } else {
        if let rt = launcher?.runtimePath { runtimeCandidates.append(rt) }
        if let node = launcher?.nodePath { runtimeCandidates.append(node) }
        if let bun = launcher?.bunPath { runtimeCandidates.append(bun) }
        if let nodeOnPath = findExecutable("node", inPath: finalPath) {
          runtimeCandidates.append(nodeOnPath)
        }
        if let bunOnPath = findExecutable("bun", inPath: finalPath) {
          runtimeCandidates.append(bunOnPath)
        }
      }

      for runtime in runtimeCandidates where isExecutableFile(runtime) {
        return .resolved(ResolvedBackendCommand(
          executable: runtime,
          arguments: [cliEntry, "ui", "--server-only"],
          environment: mergedEnv,
          source: "launcher.json cliEntry (\(shellNote))"
        ))
      }
    }

    var batonCandidates: [String] = []
    if let onPath = findExecutable("baton", inPath: finalPath) {
      batonCandidates.append(onPath)
    }
    if let savedBaton = launcher?.batonPath {
      batonCandidates.append(savedBaton)
    }
    for batonBin in batonCandidates where isExecutableFile(batonBin) {
      return .resolved(ResolvedBackendCommand(
        executable: batonBin,
        arguments: ["ui", "--server-only"],
        environment: mergedEnv,
        source: "baton binary (\(shellNote))"
      ))
    }

    let launcherPath = Bundle.main.resourceURL?.appendingPathComponent("launcher.json").path ?? "(none)"
    let diagnostics = [
      "Shell probe: \(shellNote)",
      "launcher.json: \(launcherPath)",
      "cliEntry: \(launcher?.cliEntry ?? "(none)")",
      "runtimePath: \(launcher?.runtimePath ?? "(none)")",
      "nodePath: \(launcher?.nodePath ?? "(none)")",
      "bunPath: \(launcher?.bunPath ?? "(none)")",
      "batonPath: \(launcher?.batonPath ?? "(none)")",
      "PATH: \(finalPath)",
    ].joined(separator: "\n")

    return .failed(
      reason: "Unable to locate OpenBaton CLI or Node/Bun runtime. Run 'baton app install' from a terminal to refresh launcher.json.",
      diagnostics: diagnostics
    )
  }
}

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

final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, WKUIDelegate, WKNavigationDelegate, WKScriptMessageHandler {
  private let mode: LaunchMode
  private var window: NSWindow!
  private var webView: WKWebView!
  private var titleObservation: NSKeyValueObservation?

  private var statusItem: NSStatusItem?
  private var statusSummaryItem: NSMenuItem?

  private var targetURL: URL?
  private var serverProcess: Process?
  private var serverStdinPipe: Pipe?
  private var serverStdoutPipe: Pipe?
  private var serverStderrPipe: Pipe?
  private let stderrBuffer = RingLogBuffer(maxLines: 80)
  private let serverQueue = DispatchQueue(label: "dev.openbaton.ui.server")
  private var serverGeneration: UInt64 = 0
  private static let mainWindowFrameAutosaveName: NSWindow.FrameAutosaveName = "OpenBatonMainWindow"
  private var isTerminating = false
  private var isShowingDiagnosticPage = false
  private var hasLoadedMainPage = false
  private var pendingCheckForUpdates = false
  private var authWindowController: AuthLoginWindowController?
  private var isWebInspectorEnabled = false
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

  private var isStandalone: Bool {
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
    let style: NSWindow.StyleMask = [.titled, .closable, .miniaturizable, .resizable]
    window = BatonWindow(contentRect: contentRect, styleMask: style, backing: .buffered, defer: false)
    window.delegate = self
    window.isReleasedWhenClosed = false
    window.title = "OpenBaton"
    window.titlebarAppearsTransparent = true
    window.collectionBehavior.insert(.fullScreenPrimary)
    window.minSize = NSSize(width: 900, height: 620)
    if !window.setFrameUsingName(Self.mainWindowFrameAutosaveName) {
      window.center()
    }
    applyWindowAppearance("system")

    webView = WKWebView(frame: window.contentView?.bounds ?? contentRect, configuration: config)
    webView.autoresizingMask = [.width, .height]
    webView.uiDelegate = self
    webView.navigationDelegate = self
    window.contentView = webView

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

  private func showMainWindow() {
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

  private func updateStatusMenuText(_ text: String) {
    DispatchQueue.main.async { [weak self] in
      self?.statusSummaryItem?.title = text
    }
  }

  private func setupStatusBar() {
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
    if let url = targetURL, serverProcess?.isRunning == true {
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

  private func dispatchCheckForUpdates() {
    webView?.evaluateJavaScript(
      "window.dispatchEvent(new CustomEvent('openbaton:check-updates'));",
      completionHandler: nil
    )
  }

  private func restartServer() {
    guard isStandalone else { return }
    hasLoadedMainPage = false
    serverGeneration &+= 1
    let generation = serverGeneration
    serverQueue.async { [weak self] in
      self?.stopServerSync(bumpGeneration: false)
      DispatchQueue.main.async {
        guard let self, self.serverGeneration == generation, !self.isTerminating else { return }
        self.startManagedServer()
      }
    }
  }

  private func stopServerSync(bumpGeneration: Bool = true) {
    if bumpGeneration {
      serverGeneration &+= 1
    }
    let proc = serverProcess
    let stdinPipe = serverStdinPipe
    let stdoutPipe = serverStdoutPipe
    let stderrPipe = serverStderrPipe

    serverProcess = nil
    serverStdinPipe = nil
    serverStdoutPipe = nil
    serverStderrPipe = nil

    stdoutPipe?.fileHandleForReading.readabilityHandler = nil
    stderrPipe?.fileHandleForReading.readabilityHandler = nil
    try? stdinPipe?.fileHandleForWriting.close()

    guard let proc else { return }
    if proc.isRunning {
      proc.terminate()
      let deadline = Date().addingTimeInterval(1.5)
      while proc.isRunning && Date() < deadline {
        Thread.sleep(forTimeInterval: 0.05)
      }
      if proc.isRunning {
        let pid = proc.processIdentifier
        if pid > 0 {
          kill(pid, SIGKILL)
        }
      }
    }
  }

  private func startManagedServer() {
    guard isStandalone && !isTerminating else { return }
    serverGeneration &+= 1
    let generation = serverGeneration
    targetURL = nil
    stderrBuffer.clear()
    updateStatusMenuText("Status: Starting...")
    renderLoadingPage(message: "Starting OpenBaton server...")

    serverQueue.async { [weak self] in
      guard let self else { return }
      let resolution = ShellEnvironmentResolver.resolveBackendCommand()
      switch resolution {
      case .failed(let reason, let diagnostics):
        DispatchQueue.main.async {
          guard self.serverGeneration == generation, !self.isTerminating else { return }
          self.updateStatusMenuText("Status: Failed")
          self.renderDiagnosticPage(
            title: "OpenBaton Failed to Start",
            summary: reason,
            details: diagnostics
          )
        }
      case .resolved(let cmd):
        DispatchQueue.main.async {
          guard self.serverGeneration == generation, !self.isTerminating else { return }
          self.launchBackendProcess(cmd, generation: generation)
        }
      }
    }
  }

  private func launchBackendProcess(_ cmd: ResolvedBackendCommand, generation: UInt64) {
    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: cmd.executable)
    proc.arguments = cmd.arguments
    proc.environment = cmd.environment
    proc.currentDirectoryURL = FileManager.default.homeDirectoryForCurrentUser

    let stdinPipe = Pipe()
    let stdoutPipe = Pipe()
    let stderrPipe = Pipe()
    proc.standardInput = stdinPipe
    proc.standardOutput = stdoutPipe
    proc.standardError = stderrPipe

    self.serverProcess = proc
    self.serverStdinPipe = stdinPipe
    self.serverStdoutPipe = stdoutPipe
    self.serverStderrPipe = stderrPipe

    let stdoutLock = NSLock()
    var stdoutBuffer = Data()
    var readyHandled = false

    let handleReadyTimeout = DispatchWorkItem { [weak self, weak proc] in
      guard let self, let proc else { return }
      guard self.serverGeneration == generation, !self.isTerminating, !readyHandled else { return }
      readyHandled = true
      if proc.isRunning {
        proc.terminate()
      }
      let details = self.formatFailureDetails(
        command: cmd,
        exitStatus: nil,
        extra: "Timed out waiting for baton_ui_ready handshake from backend."
      )
      self.updateStatusMenuText("Status: Timed Out")
      self.renderDiagnosticPage(
        title: "OpenBaton Timed Out",
        summary: "The OpenBaton backend did not become ready within 15 seconds.",
        details: details
      )
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + 15.0, execute: handleReadyTimeout)

    stderrPipe.fileHandleForReading.readabilityHandler = { [weak self] handle in
      let data = handle.availableData
      if data.isEmpty {
        handle.readabilityHandler = nil
        return
      }
      self?.stderrBuffer.append(data: data)
    }

    stdoutPipe.fileHandleForReading.readabilityHandler = { [weak self] handle in
      let data = handle.availableData
      if data.isEmpty {
        handle.readabilityHandler = nil
        return
      }
      stdoutLock.lock()
      stdoutBuffer.append(data)
      var lines: [String] = []
      while let nl = stdoutBuffer.firstIndex(of: 0x0A) {
        let lineData = stdoutBuffer.subdata(in: stdoutBuffer.startIndex..<nl)
        stdoutBuffer.removeSubrange(stdoutBuffer.startIndex...nl)
        if let line = String(data: lineData, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines),
           !line.isEmpty {
          lines.append(line)
        }
      }
      stdoutLock.unlock()

      for line in lines {
        guard let lineData = line.data(using: .utf8),
              let json = try? JSONSerialization.jsonObject(with: lineData) as? [String: Any],
              (json["type"] as? String) == "baton_ui_ready",
              let urlString = json["url"] as? String,
              let parsedURL = URL(string: urlString) else {
          continue
        }
        let port = (json["port"] as? NSNumber)?.intValue
        DispatchQueue.main.async {
          guard let self, self.serverGeneration == generation, !self.isTerminating, !readyHandled else { return }
          readyHandled = true
          handleReadyTimeout.cancel()
          self.targetURL = parsedURL
          self.isShowingDiagnosticPage = false
          self.updateStatusMenuText(port.map { "Status: Running (port \($0))" } ?? "Status: Running")
          self.webView.load(URLRequest(url: parsedURL))
        }
        break
      }
    }

    proc.terminationHandler = { [weak self] finished in
      stdoutPipe.fileHandleForReading.readabilityHandler = nil
      stderrPipe.fileHandleForReading.readabilityHandler = nil
      let fd = stderrPipe.fileHandleForReading.fileDescriptor
      let flags = fcntl(fd, F_GETFL)
      if flags >= 0 {
        _ = fcntl(fd, F_SETFL, flags | O_NONBLOCK)
        var buf = [UInt8](repeating: 0, count: 4096)
        var drained = Data()
        while true {
          let n = Darwin.read(fd, &buf, buf.count)
          if n > 0 {
            drained.append(contentsOf: buf[0..<n])
          } else {
            break
          }
        }
        if !drained.isEmpty {
          self?.stderrBuffer.append(data: drained)
        }
      }
      DispatchQueue.main.async {
        guard let self else { return }
        guard self.serverGeneration == generation, !self.isTerminating else { return }
        handleReadyTimeout.cancel()
        if self.serverProcess === finished {
          self.serverProcess = nil
          self.targetURL = nil
        }
        let statusText = finished.terminationReason == .uncaughtSignal
          ? "signal \(finished.terminationStatus)"
          : "exit code \(finished.terminationStatus)"
        self.updateStatusMenuText("Status: Stopped (\(statusText))")
        let details = self.formatFailureDetails(
          command: cmd,
          exitStatus: statusText,
          extra: readyHandled ? "Backend process exited unexpectedly." : "Backend process exited before reporting ready."
        )
        self.renderDiagnosticPage(
          title: "OpenBaton Server Stopped",
          summary: "The local OpenBaton server stopped (\(statusText)).",
          details: details
        )
      }
    }

    do {
      try proc.run()
    } catch {
      handleReadyTimeout.cancel()
      stdoutPipe.fileHandleForReading.readabilityHandler = nil
      stderrPipe.fileHandleForReading.readabilityHandler = nil
      self.serverProcess = nil
      self.updateStatusMenuText("Status: Launch Error")
      let details = formatFailureDetails(
        command: cmd,
        exitStatus: nil,
        extra: "Spawn error: \(error.localizedDescription)"
      )
      renderDiagnosticPage(
        title: "OpenBaton Failed to Launch",
        summary: error.localizedDescription,
        details: details
      )
    }
  }

  private func formatFailureDetails(command: ResolvedBackendCommand, exitStatus: String?, extra: String) -> String {
    var parts: [String] = [
      "Resolution: \(command.source)",
      "Executable: \(command.executable)",
      "Arguments: \(command.arguments.joined(separator: " "))",
    ]
    if let exitStatus {
      parts.append("Termination: \(exitStatus)")
    }
    if !extra.isEmpty {
      parts.append("Note: \(extra)")
    }
    let stderrTail = stderrBuffer.snapshot()
    if !stderrTail.isEmpty {
      parts.append("\n--- stderr ---\n\(stderrTail)")
    }
    if let path = command.environment["PATH"] {
      parts.append("\n--- PATH ---\n\(path)")
    }
    return parts.joined(separator: "\n")
  }

  private func escapeHtml(_ text: String) -> String {
    return text
      .replacingOccurrences(of: "&", with: "&amp;")
      .replacingOccurrences(of: "<", with: "&lt;")
      .replacingOccurrences(of: ">", with: "&gt;")
      .replacingOccurrences(of: "\"", with: "&quot;")
      .replacingOccurrences(of: "'", with: "&#39;")
  }

  private func renderHtmlShell(extraStyles: String, darkStyles: String = "", body: String) {
    let html = """
    <!doctype html>
    <html>
    <head>
      <meta charset="utf-8" />
      <meta name="color-scheme" content="light dark" />
      <style>
        :root { color-scheme: light dark; }
        body {
          margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
          font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", sans-serif;
          background: #f3f5f8; color: #1c2430;
        }
        @media (prefers-color-scheme: dark) {
          body { background: #121418; color: #e6ebf2; }
          \(darkStyles)
        }
        \(extraStyles)
      </style>
    </head>
    <body>
      \(body)
    </body>
    </html>
    """
    webView.loadHTMLString(html, baseURL: nil)
  }

  private func renderLoadingPage(message: String) {
    isShowingDiagnosticPage = true
    renderHtmlShell(
      extraStyles: """
        body { height: 100vh; }
        .box { text-align: center; padding: 24px; }
        .spinner {
          width: 24px; height: 24px; margin: 0 auto 14px;
          border: 2.5px solid rgba(128,128,128,0.25);
          border-top-color: #d99b26; border-radius: 50%;
          animation: spin 0.8s linear infinite;
        }
        @keyframes spin { to { transform: rotate(360deg); } }
        .msg { font-size: 14px; opacity: 0.82; }
      """,
      body: """
      <div class="box">
        <div class="spinner"></div>
        <div class="msg">\(escapeHtml(message))</div>
      </div>
      """
    )
  }

  private func renderDiagnosticPage(title: String, summary: String, details: String) {
    isShowingDiagnosticPage = true
    hasLoadedMainPage = false
    pendingCheckForUpdates = false
    renderHtmlShell(
      extraStyles: """
        body { padding: 32px; box-sizing: border-box; }
        .card {
          max-width: 720px; width: 100%; background: #ffffff; border: 1px solid #dde3ec;
          border-radius: 14px; padding: 24px 28px; box-shadow: 0 12px 30px rgba(0,0,0,0.06);
        }
        h1 { margin: 0 0 8px; font-size: 19px; font-weight: 600; }
        p { margin: 0 0 16px; font-size: 14px; line-height: 1.5; color: #4b5565; }
        pre {
          margin: 0 0 18px; padding: 14px; border-radius: 10px;
          background: #f6f8fb; border: 1px solid #e4e9f0;
          font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
          font-size: 12px; line-height: 1.45; max-height: 280px; overflow: auto;
          white-space: pre-wrap; word-break: break-word;
        }
        .actions { display: flex; gap: 10px; align-items: center; }
        button {
          appearance: none; border: 0; border-radius: 8px; padding: 9px 16px;
          font-size: 13px; font-weight: 600; cursor: pointer;
        }
        .primary { background: #1f6feb; color: #ffffff; }
        .primary:hover { background: #1a5fd0; }
        .secondary { background: #e8edf4; color: #1c2430; }
        .secondary:hover { background: #dce3ed; }
      """,
      darkStyles: """
          .card { background: #1a1d24; border-color: #2b313c; box-shadow: 0 14px 36px rgba(0,0,0,0.35); }
          p { color: #a7b1c2; }
          pre { background: #121418; border-color: #2b313c; color: #cfd7e3; }
          .secondary { background: #2b313c; color: #e6ebf2; }
          .secondary:hover { background: #353c4a; }
      """,
      body: """
      <div class="card">
        <h1>\(escapeHtml(title))</h1>
        <p>\(escapeHtml(summary))</p>
        <pre id="diag">\(escapeHtml(details))</pre>
        <div class="actions">
          <button class="primary" onclick="window.webkit.messageHandlers.openbatonHost.postMessage({action:'retry'})">Retry</button>
          <button class="secondary" onclick="copyDiag(this)">Copy Diagnostics</button>
        </div>
      </div>
      <script>
        function copyDiag(btn) {
          const text = document.getElementById('diag').innerText;
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(() => {
              btn.textContent = 'Copied';
              setTimeout(() => { btn.textContent = 'Copy Diagnostics'; }, 1500);
            }).catch(() => {});
          }
        }
      </script>
      """
    )
  }

  func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
    if message.name == "openbatonTheme", let mode = message.body as? String {
      DispatchQueue.main.async { [weak self] in
        self?.applyWindowAppearance(mode)
      }
      return
    }
    if message.name == "openbatonInspector",
       message.frameInfo.isMainFrame,
       let enabled = message.body as? Bool {
      DispatchQueue.main.async { [weak self] in
        guard let self, let webView = self.webView else { return }
        self.isWebInspectorEnabled = enabled
        if #available(macOS 13.3, *) {
          webView.isInspectable = enabled
        }
      }
      return
    }
    if message.name == "openbatonAuth",
       message.frameInfo.isMainFrame,
       message.frameInfo.securityOrigin.host == "127.0.0.1",
       !isShowingDiagnosticPage,
       webView?.url?.host == "127.0.0.1",
       let body = message.body as? [String: Any],
       let action = body["action"] as? String {
      DispatchQueue.main.async { [weak self] in
        self?.handleAuthBridgeMessage(action: action, body: body)
      }
      return
    }
    if message.name == "openbatonHost",
       isStandalone,
       message.frameInfo.isMainFrame,
       let body = message.body as? [String: Any],
       let action = body["action"] as? String {
      if action == "retry", isShowingDiagnosticPage {
        DispatchQueue.main.async { [weak self] in
          self?.restartServer()
        }
      } else if action == "restartServer",
                !isShowingDiagnosticPage,
                message.frameInfo.securityOrigin.host == "127.0.0.1",
                webView?.url?.host == "127.0.0.1" {
        DispatchQueue.main.async { [weak self] in
          self?.restartServer()
        }
      }
    }
  }

  private func handleAuthBridgeMessage(action: String, body: [String: Any]) {
    if action == "login" {
      guard let requestId = body["requestId"] as? String, !requestId.isEmpty,
            let urlString = body["url"] as? String,
            let loginURL = URL(string: urlString),
            let scheme = loginURL.scheme?.lowercased(),
            scheme == "http" || scheme == "https",
            let host = body["host"] as? String, !host.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
        let reqId = body["requestId"] as? String ?? ""
        let host = body["host"] as? String ?? ""
        dispatchAuthResult([
          "requestId": reqId,
          "host": host,
          "cancelled": true,
          "error": "Invalid login bridge parameters",
        ])
        return
      }
      let platform = body["platform"] as? String
      authWindowController?.cancelAndClose()
      authWindowController = nil

      let controller = AuthLoginWindowController(
        requestId: requestId,
        loginURL: loginURL,
        host: host.trimmingCharacters(in: .whitespacesAndNewlines),
        platform: platform,
        isInspectable: isWebInspectorEnabled
      ) { [weak self] detail in
        self?.authWindowController = nil
        self?.showMainWindow()
        self?.dispatchAuthResult(detail)
      }
      authWindowController = controller
      controller.show()
      return
    }

    if action == "clearCookies" {
      let requestId = body["requestId"] as? String
      guard let host = body["host"] as? String, !host.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
        var detail: [String: Any] = [
          "action": "clearCookies",
          "host": "",
          "cleared": 0,
          "ok": false,
          "error": "Invalid host",
        ]
        if let requestId, !requestId.isEmpty {
          detail["requestId"] = requestId
        }
        dispatchAuthResult(detail)
        return
      }
      handleClearCookies(requestId: requestId, host: host.trimmingCharacters(in: .whitespacesAndNewlines))
    }
  }

  private func handleClearCookies(requestId: String?, host: String) {
    let store = WKWebsiteDataStore.default().httpCookieStore
    store.getAllCookies { [weak self] cookies in
      let matching = cookies.filter { AuthLoginWindowController.cookieMatchesHost($0, host: host) }
      let group = DispatchGroup()
      for cookie in matching {
        group.enter()
        store.delete(cookie) {
          group.leave()
        }
      }
      group.notify(queue: .main) {
        var detail: [String: Any] = [
          "action": "clearCookies",
          "host": host,
          "cleared": matching.count,
          "ok": true,
        ]
        if let requestId, !requestId.isEmpty {
          detail["requestId"] = requestId
        }
        self?.dispatchAuthResult(detail)
      }
    }
  }

  private func dispatchAuthResult(_ detail: [String: Any]) {
    guard !isShowingDiagnosticPage,
          webView?.url?.host == "127.0.0.1",
          let data = try? JSONSerialization.data(withJSONObject: detail, options: []),
          let rawJson = String(data: data, encoding: .utf8) else {
      return
    }
    let escapedJson = rawJson
      .replacingOccurrences(of: "\u{2028}", with: "\\u2028")
      .replacingOccurrences(of: "\u{2029}", with: "\\u2029")
    let js = "window.dispatchEvent(new CustomEvent('openbaton:auth-result', { detail: \(escapedJson) }));"
    webView?.evaluateJavaScript(js, completionHandler: nil)
  }

  func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
    hasLoadedMainPage = false
  }

  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    guard !isShowingDiagnosticPage,
          let currentURL = webView.url,
          let expected = targetURL,
          currentURL.scheme == expected.scheme,
          currentURL.host == expected.host,
          currentURL.port == expected.port else {
      hasLoadedMainPage = false
      return
    }
    hasLoadedMainPage = true
    if pendingCheckForUpdates {
      pendingCheckForUpdates = false
      dispatchCheckForUpdates()
    }
  }

  func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
    handleNavigationError(error)
  }

  func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
    handleNavigationError(error)
  }

  private func handleNavigationError(_ error: Error) {
    let nsErr = error as NSError
    if nsErr.domain == NSURLErrorDomain && nsErr.code == NSURLErrorCancelled {
      return
    }
    guard isStandalone && !isTerminating && !isShowingDiagnosticPage else { return }
    let stderrTail = stderrBuffer.snapshot()
    let details = stderrTail.isEmpty
      ? "Error: \(error.localizedDescription)"
      : "Error: \(error.localizedDescription)\n\n--- stderr ---\n\(stderrTail)"
    renderDiagnosticPage(
      title: "Unable to Load OpenBaton UI",
      summary: error.localizedDescription,
      details: details
    )
  }

  private func applyWindowAppearance(_ mode: String) {
    guard let win = window else { return }
    let darkBg = NSColor(srgbRed: 0.071, green: 0.078, blue: 0.094, alpha: 1.0) // #121418 (--bg-app dark)
    let lightBg = NSColor(srgbRed: 0.953, green: 0.961, blue: 0.973, alpha: 1.0) // #f3f5f8 (--bg-app light)
    win.titlebarAppearsTransparent = true
    switch mode {
    case "dark":
      win.appearance = NSAppearance(named: .darkAqua)
      win.backgroundColor = darkBg
    case "light":
      win.appearance = NSAppearance(named: .aqua)
      win.backgroundColor = lightBg
    default:
      win.appearance = nil
      let isDark = NSApp.effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
      win.backgroundColor = isDark ? darkBg : lightBg
    }
  }

  func webView(
    _ webView: WKWebView,
    createWebViewWith configuration: WKWebViewConfiguration,
    for navigationAction: WKNavigationAction,
    windowFeatures: WKWindowFeatures
  ) -> WKWebView? {
    if let targetURL = navigationAction.request.url,
       let scheme = targetURL.scheme?.lowercased(),
       scheme == "https" || scheme == "http" {
      NSWorkspace.shared.open(targetURL)
    }
    return nil
  }

  func webView(
    _ webView: WKWebView,
    runJavaScriptAlertPanelWithMessage message: String,
    initiatedByFrame frame: WKFrameInfo,
    completionHandler: @escaping () -> Void
  ) {
    let alert = NSAlert()
    alert.messageText = "OpenBaton"
    alert.informativeText = message
    alert.addButton(withTitle: "OK")
    alert.runModal()
    completionHandler()
  }

  func webView(
    _ webView: WKWebView,
    runJavaScriptConfirmPanelWithMessage message: String,
    initiatedByFrame frame: WKFrameInfo,
    completionHandler: @escaping (Bool) -> Void
  ) {
    let alert = NSAlert()
    alert.messageText = "OpenBaton"
    alert.informativeText = message
    alert.addButton(withTitle: "OK")
    alert.addButton(withTitle: "Cancel")
    completionHandler(alert.runModal() == .alertFirstButtonReturn)
  }

  private func applyAppIcon() {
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

  private func setupMenus() {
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

private final class AuthLoginWindowController: NSObject, NSWindowDelegate, WKUIDelegate, WKNavigationDelegate {
  private let requestId: String
  private let loginURL: URL
  private let targetHost: String
  private let platform: String?
  private let window: NSWindow
  private let webView: WKWebView
  private let statusLabel: NSTextField
  private let doneButton: NSButton
  private let cancelButton: NSButton
  private var popupWindows: [(window: NSWindow, webView: WKWebView)] = []
  private var finished = false
  private let onComplete: ([String: Any]) -> Void

  init(
    requestId: String,
    loginURL: URL,
    host: String,
    platform: String?,
    isInspectable: Bool,
    onComplete: @escaping ([String: Any]) -> Void
  ) {
    self.requestId = requestId
    self.loginURL = loginURL
    self.targetHost = host
    self.platform = platform
    self.onComplete = onComplete

    let rect = NSRect(x: 0, y: 0, width: 980, height: 720)
    self.window = NSWindow(
      contentRect: rect,
      styleMask: [.titled, .closable, .miniaturizable, .resizable],
      backing: .buffered,
      defer: false
    )
    self.window.isReleasedWhenClosed = false
    self.window.minSize = NSSize(width: 720, height: 520)
    self.window.title = "Sign in — \(host)"
    self.window.center()

    self.statusLabel = NSTextField(
      labelWithString: "请在下方完成 \(host) 登录，完成后点击「完成并同步登录态」 / Sign in to \(host), then click Done & Sync Login."
    )
    self.statusLabel.lineBreakMode = .byTruncatingMiddle
    self.statusLabel.font = NSFont.systemFont(ofSize: 12.5)
    self.statusLabel.textColor = .secondaryLabelColor
    self.statusLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

    self.doneButton = NSButton(title: "完成并同步登录态 / Done & Sync Login", target: nil, action: nil)
    self.doneButton.bezelStyle = .rounded
    self.doneButton.bezelColor = .controlAccentColor
    self.doneButton.setContentHuggingPriority(.required, for: .horizontal)

    self.cancelButton = NSButton(title: "取消 / Cancel", target: nil, action: nil)
    self.cancelButton.bezelStyle = .rounded
    self.cancelButton.setContentHuggingPriority(.required, for: .horizontal)

    let wkConfig = WKWebViewConfiguration()
    wkConfig.websiteDataStore = .default()
    self.webView = WKWebView(frame: .zero, configuration: wkConfig)
    if #available(macOS 13.3, *) {
      self.webView.isInspectable = isInspectable
    }

    super.init()

    self.window.delegate = self
    self.webView.uiDelegate = self
    self.webView.navigationDelegate = self
    self.doneButton.target = self
    self.doneButton.action = #selector(handleDone(_:))
    self.cancelButton.target = self
    self.cancelButton.action = #selector(handleCancel(_:))

    let rootView = NSView(frame: rect)
    let toolbar = NSView()
    let separator = NSBox()
    separator.boxType = .separator

    toolbar.translatesAutoresizingMaskIntoConstraints = false
    separator.translatesAutoresizingMaskIntoConstraints = false
    self.webView.translatesAutoresizingMaskIntoConstraints = false
    self.statusLabel.translatesAutoresizingMaskIntoConstraints = false
    self.doneButton.translatesAutoresizingMaskIntoConstraints = false
    self.cancelButton.translatesAutoresizingMaskIntoConstraints = false

    toolbar.addSubview(self.statusLabel)
    toolbar.addSubview(self.cancelButton)
    toolbar.addSubview(self.doneButton)
    rootView.addSubview(toolbar)
    rootView.addSubview(separator)
    rootView.addSubview(self.webView)

    NSLayoutConstraint.activate([
      toolbar.topAnchor.constraint(equalTo: rootView.topAnchor),
      toolbar.leadingAnchor.constraint(equalTo: rootView.leadingAnchor),
      toolbar.trailingAnchor.constraint(equalTo: rootView.trailingAnchor),
      toolbar.heightAnchor.constraint(equalToConstant: 48),

      self.statusLabel.leadingAnchor.constraint(equalTo: toolbar.leadingAnchor, constant: 14),
      self.statusLabel.centerYAnchor.constraint(equalTo: toolbar.centerYAnchor),
      self.statusLabel.trailingAnchor.constraint(lessThanOrEqualTo: self.cancelButton.leadingAnchor, constant: -12),

      self.cancelButton.centerYAnchor.constraint(equalTo: toolbar.centerYAnchor),
      self.cancelButton.trailingAnchor.constraint(equalTo: self.doneButton.leadingAnchor, constant: -8),

      self.doneButton.centerYAnchor.constraint(equalTo: toolbar.centerYAnchor),
      self.doneButton.trailingAnchor.constraint(equalTo: toolbar.trailingAnchor, constant: -14),

      separator.topAnchor.constraint(equalTo: toolbar.bottomAnchor),
      separator.leadingAnchor.constraint(equalTo: rootView.leadingAnchor),
      separator.trailingAnchor.constraint(equalTo: rootView.trailingAnchor),

      self.webView.topAnchor.constraint(equalTo: separator.bottomAnchor),
      self.webView.leadingAnchor.constraint(equalTo: rootView.leadingAnchor),
      self.webView.trailingAnchor.constraint(equalTo: rootView.trailingAnchor),
      self.webView.bottomAnchor.constraint(equalTo: rootView.bottomAnchor),
    ])

    self.window.contentView = rootView
  }

  func show() {
    window.makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: true)
    webView.load(URLRequest(url: loginURL))
  }

  func cancelAndClose() {
    guard !finished else { return }
    closePopups()
    finishCancelled(closeWindow: true)
  }

  @objc private func handleCancel(_ sender: Any?) {
    cancelAndClose()
  }

  @objc private func handleDone(_ sender: Any?) {
    guard !finished else { return }
    doneButton.isEnabled = false
    statusLabel.stringValue = "正在读取登录 Cookie... / Syncing login cookies..."
    let cookieStore = WKWebsiteDataStore.default().httpCookieStore
    cookieStore.getAllCookies { [weak self] allCookies in
      DispatchQueue.main.async {
        guard let self, !self.finished else { return }
        self.finished = true
        let now = Date()
        var serialized: [[String: Any]] = []
        for cookie in allCookies {
          guard Self.cookieMatchesHost(cookie, host: self.targetHost) else { continue }
          if let expires = cookie.expiresDate, expires <= now { continue }
          var entry: [String: Any] = [
            "name": cookie.name,
            "value": cookie.value,
            "domain": cookie.domain,
            "path": cookie.path.isEmpty ? "/" : cookie.path,
            "httpOnly": cookie.isHTTPOnly,
            "secure": cookie.isSecure,
          ]
          if let expires = cookie.expiresDate {
            entry["expires"] = expires.timeIntervalSince1970 * 1000.0
          }
          serialized.append(entry)
        }
        var detail: [String: Any] = [
          "requestId": self.requestId,
          "host": self.targetHost,
          "cookies": serialized,
        ]
        if let platform = self.platform {
          detail["platform"] = platform
        }
        self.closePopups()
        self.window.delegate = nil
        self.window.close()
        self.onComplete(detail)
      }
    }
  }

  private func closePopups() {
    let currentPopups = popupWindows
    popupWindows.removeAll()
    for entry in currentPopups {
      entry.window.delegate = nil
      entry.window.close()
    }
  }

  private func finishCancelled(closeWindow: Bool) {
    guard !finished else { return }
    finished = true
    if closeWindow {
      window.delegate = nil
      window.close()
    }
    var detail: [String: Any] = [
      "requestId": requestId,
      "host": targetHost,
      "cancelled": true,
    ]
    if let platform {
      detail["platform"] = platform
    }
    onComplete(detail)
  }

  func windowWillClose(_ notification: Notification) {
    guard let closed = notification.object as? NSWindow else { return }
    if closed === window {
      closePopups()
      finishCancelled(closeWindow: false)
      return
    }
    popupWindows.removeAll { $0.window === closed }
  }

  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    guard webView === self.webView, let currentURL = webView.url else { return }
    let currentHost = (currentURL.host ?? targetHost).lowercased()
    let targetHostname = Self.stripHostPort(targetHost)
    let onTargetHost = currentHost == targetHostname || currentHost.hasSuffix("." + targetHostname)
    if onTargetHost && !Self.isLoginPath(currentURL.path) {
      statusLabel.stringValue = "✓ 已到达 \(currentHost)，请点击「完成并同步登录态」 / Loaded \(currentHost) — click Done & Sync Login"
    } else {
      statusLabel.stringValue = "正在登录 \(currentHost) — 完成后点击「完成并同步登录态」 / Signing in on \(currentHost)..."
    }
  }

  func webView(
    _ webView: WKWebView,
    createWebViewWith configuration: WKWebViewConfiguration,
    for navigationAction: WKNavigationAction,
    windowFeatures: WKWindowFeatures
  ) -> WKWebView? {
    if let url = navigationAction.request.url,
       let scheme = url.scheme?.lowercased(),
       scheme != "http" && scheme != "https" && scheme != "about" {
      return nil
    }
    let popupSize = NSSize(width: 820, height: 640)
    let popupWindow = NSWindow(
      contentRect: NSRect(origin: .zero, size: popupSize),
      styleMask: [.titled, .closable, .miniaturizable, .resizable],
      backing: .buffered,
      defer: false
    )
    popupWindow.isReleasedWhenClosed = false
    popupWindow.title = "SSO Sign in — \(targetHost)"
    popupWindow.center()
    popupWindow.delegate = self

    let popupWebView = WKWebView(frame: popupWindow.contentView?.bounds ?? NSRect(origin: .zero, size: popupSize), configuration: configuration)
    popupWebView.autoresizingMask = [.width, .height]
    popupWebView.uiDelegate = self
    popupWebView.navigationDelegate = self
    popupWindow.contentView = popupWebView
    popupWindows.append((window: popupWindow, webView: popupWebView))
    popupWindow.makeKeyAndOrderFront(nil)
    return popupWebView
  }

  func webViewDidClose(_ webView: WKWebView) {
    if let idx = popupWindows.firstIndex(where: { $0.webView === webView }) {
      let entry = popupWindows.remove(at: idx)
      entry.window.delegate = nil
      entry.window.close()
      window.makeKeyAndOrderFront(nil)
    }
  }

  static func stripHostPort(_ host: String) -> String {
    let trimmed = host.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if trimmed.hasPrefix("["), let end = trimmed.firstIndex(of: "]") {
      return String(trimmed[...end])
    }
    if let colon = trimmed.firstIndex(of: ":") {
      return String(trimmed[..<colon])
    }
    return trimmed
  }

  static func cookieMatchesHost(_ cookie: HTTPCookie, host: String) -> Bool {
    let targetHostname = stripHostPort(host)
    let cookieDomain = cookie.domain
      .trimmingCharacters(in: .whitespacesAndNewlines)
      .lowercased()
      .trimmingCharacters(in: CharacterSet(charactersIn: "."))
    guard !targetHostname.isEmpty, !cookieDomain.isEmpty else { return false }
    return targetHostname == cookieDomain || targetHostname.hasSuffix("." + cookieDomain)
  }

  private static func isLoginPath(_ path: String) -> Bool {
    let lower = path.lowercased()
    return lower.contains("/users/sign_in")
      || lower == "/login"
      || lower.hasPrefix("/login/")
      || lower == "/sign_in"
      || lower.hasPrefix("/sign_in/")
      || lower.contains("/session/new")
      || lower.contains("/sessions/new")
      || lower.contains("/oauth/authorize")
  }
}

private func parseArgs() -> LaunchMode? {
  let args = Array(CommandLine.arguments.dropFirst())
  var urlStr: String?
  var size = NSSize(width: 1240, height: 800)
  var i = 0
  while i < args.count {
    let arg = args[i]
    if arg == "--url", i + 1 < args.count {
      urlStr = args[i + 1]
      i += 2
      continue
    }
    if arg.hasPrefix("--url=") {
      urlStr = String(arg.dropFirst("--url=".count))
      i += 1
      continue
    }
    if arg == "--window-size", i + 1 < args.count {
      let parts = args[i + 1].split(separator: ",")
      if parts.count == 2, let w = Double(parts[0]), let h = Double(parts[1]), w >= 600, h >= 400 {
        size = NSSize(width: w, height: h)
      }
      i += 2
      continue
    }
    if arg.hasPrefix("-psn_") {
      i += 1
      continue
    }
    if !arg.hasPrefix("-"), urlStr == nil {
      urlStr = arg
    }
    i += 1
  }
  if let raw = urlStr {
    guard let parsed = URL(string: raw),
          let scheme = parsed.scheme?.lowercased(),
          scheme == "http" || scheme == "https" else {
      return nil
    }
    return .passive(url: parsed, size: size)
  }
  return .standalone(size: size)
}

guard let launchMode = parseArgs() else {
  fputs("OpenBaton: invalid --url\n", stderr)
  exit(2)
}

let app = NSApplication.shared
let delegate = AppDelegate(mode: launchMode)
app.delegate = delegate
app.run()