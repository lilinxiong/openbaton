import crypto from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CodedError } from "../types.js";
import { batonHomeDir, hostHome, packageRoot } from "./paths.js";

export const MACOS_APP_SHELL_VERSION = "8";
export const MACOS_APP_NAME = "OpenBaton";
export const MACOS_APP_BUILD_TIMEOUT_MS = 60_000;

export interface MacOsAppBundleResult {
  appDir: string;
  executable: string;
  rebuilt: boolean;
}

export interface EnsureMacOsAppOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  logoPath?: string;
  appDir?: string;
  version?: string;
}

export interface MacOsLauncherMetadata {
  version: number;
  packageRoot: string;
  cliEntry: string;
  runtimePath: string | null;
  nodePath: string | null;
  bunPath: string | null;
  batonPath: string | null;
  installPathEnv: string;
}

export interface InstallMacOsAppOptions {
  dir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  logoPath?: string;
  version?: string;
}

export interface InstallMacOsAppResult {
  appDir: string;
  executable: string;
  launcherPath: string;
  rebuilt: boolean;
}

export interface UninstallMacOsAppOptions {
  dir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

export interface UninstallMacOsAppResult {
  appDir: string;
  removed: boolean;
}

export interface OpenMacOsAppOptions {
  dir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  openImpl?: (appDir: string, env: NodeJS.ProcessEnv) => void;
}

export interface OpenMacOsAppResult {
  appDir: string;
  executable: string;
}

export const SWIFT_APP_SOURCE = String.raw`import Cocoa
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
  private var isTerminating = false
  private var isShowingDiagnosticPage = false
  private var hasLoadedMainPage = false
  private var pendingCheckForUpdates = false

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

    let contentRect = NSRect(origin: .zero, size: initialSize)
    let style: NSWindow.StyleMask = [.titled, .closable, .miniaturizable, .resizable]
    window = BatonWindow(contentRect: contentRect, styleMask: style, backing: .buffered, defer: false)
    window.delegate = self
    window.isReleasedWhenClosed = false
    window.title = "OpenBaton"
    window.titlebarAppearsTransparent = true
    window.collectionBehavior.insert(.fullScreenPrimary)
    window.minSize = NSSize(width: 820, height: 560)
    window.center()
    window.setFrameAutosaveName("OpenBatonMainWindow")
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

  func windowShouldClose(_ sender: NSWindow) -> Bool {
    if isStandalone {
      sender.orderOut(nil)
      return false
    }
    return true
  }

  func applicationWillTerminate(_ notification: Notification) {
    isTerminating = true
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

  private func renderLoadingPage(message: String) {
    isShowingDiagnosticPage = true
    let html = """
    <!doctype html>
    <html>
    <head>
      <meta charset="utf-8" />
      <meta name="color-scheme" content="light dark" />
      <style>
        :root { color-scheme: light dark; }
        body {
          margin: 0; height: 100vh; display: flex; align-items: center; justify-content: center;
          font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", sans-serif;
          background: #f3f5f8; color: #1c2430;
        }
        @media (prefers-color-scheme: dark) {
          body { background: #121418; color: #e6ebf2; }
        }
        .box { text-align: center; padding: 24px; }
        .spinner {
          width: 24px; height: 24px; margin: 0 auto 14px;
          border: 2.5px solid rgba(128,128,128,0.25);
          border-top-color: #d99b26; border-radius: 50%;
          animation: spin 0.8s linear infinite;
        }
        @keyframes spin { to { transform: rotate(360deg); } }
        .msg { font-size: 14px; opacity: 0.82; }
      </style>
    </head>
    <body>
      <div class="box">
        <div class="spinner"></div>
        <div class="msg">\(escapeHtml(message))</div>
      </div>
    </body>
    </html>
    """
    webView.loadHTMLString(html, baseURL: nil)
  }

  private func renderDiagnosticPage(title: String, summary: String, details: String) {
    isShowingDiagnosticPage = true
    hasLoadedMainPage = false
    pendingCheckForUpdates = false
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
          background: #f3f5f8; color: #1c2430; padding: 32px; box-sizing: border-box;
        }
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
        @media (prefers-color-scheme: dark) {
          body { background: #121418; color: #e6ebf2; }
          .card { background: #1a1d24; border-color: #2b313c; box-shadow: 0 14px 36px rgba(0,0,0,0.35); }
          p { color: #a7b1c2; }
          pre { background: #121418; border-color: #2b313c; color: #cfd7e3; }
          .secondary { background: #2b313c; color: #e6ebf2; }
          .secondary:hover { background: #353c4a; }
        }
      </style>
    </head>
    <body>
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
    </body>
    </html>
    """
    webView.loadHTMLString(html, baseURL: nil)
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
        guard let webView = self?.webView else { return }
        if #available(macOS 13.3, *) {
          webView.isInspectable = enabled
        }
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
      withTitle: "Check for Updates${"\u2026"}",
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

private func parseArgs() -> LaunchMode? {
  let args = Array(CommandLine.arguments.dropFirst())
  var urlStr: String?
  var size = NSSize(width: 1040, height: 740)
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
`;

function readAppBundleVersion(): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(packageRoot(), "package.json"), "utf8")) as {
      version?: unknown;
    };
    if (typeof pkg.version === "string" && pkg.version.trim()) return pkg.version.trim();
  } catch {
    // fallback
  }
  return "1.0";
}

function renderInfoPlist(shortVersion: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleDisplayName</key>
  <string>${MACOS_APP_NAME}</string>
  <key>CFBundleExecutable</key>
  <string>${MACOS_APP_NAME}</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundleIdentifier</key>
  <string>dev.openbaton.ui</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>${MACOS_APP_NAME}</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${shortVersion}</string>
  <key>CFBundleVersion</key>
  <string>${MACOS_APP_SHELL_VERSION}</string>
  <key>LSMinimumSystemVersion</key>
  <string>12.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsLocalNetworking</key>
    <true/>
  </dict>
</dict>
</plist>
`;
}

function codedError(code: string, message: string): CodedError {
  const err = new Error(`${code}: ${message}`) as CodedError;
  err.code = code;
  return err;
}

export function resolveMacOsAppBundleDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(batonHomeDir(env), `${MACOS_APP_NAME}.app`);
}

export function resolveMacOsAppBinary(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveMacOsAppBundleDir(env), "Contents", "MacOS", MACOS_APP_NAME);
}

export function defaultMacOsApplicationsDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(hostHome(env), "Applications");
}

export function resolveInstalledMacOsAppBundleDir(
  env: NodeJS.ProcessEnv = process.env,
  dir?: string,
): string {
  const baseDir = dir ? path.resolve(dir) : defaultMacOsApplicationsDir(env);
  return path.join(baseDir, `${MACOS_APP_NAME}.app`);
}

export function resolveInstalledMacOsAppBinary(
  env: NodeJS.ProcessEnv = process.env,
  dir?: string,
): string {
  return path.join(resolveInstalledMacOsAppBundleDir(env, dir), "Contents", "MacOS", MACOS_APP_NAME);
}

function findExecutable(names: readonly string[], env: NodeJS.ProcessEnv): string | null {
  for (const name of names) {
    if (name.startsWith("/")) {
      try {
        if (fs.statSync(name).isFile()) return name;
      } catch {
        // continue
      }
      continue;
    }
    const rawPath = env.PATH || "/usr/bin:/bin:/usr/local/bin";
    for (const dir of rawPath.split(":").filter(Boolean)) {
      const candidate = path.join(dir, name);
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {
        // continue
      }
    }
  }
  return null;
}

export function isMacOsNativeShellAvailable(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform !== "darwin") return false;
  if (fs.existsSync(resolveMacOsAppBinary(env))) return true;
  return findExecutable(["/usr/bin/swiftc", "swiftc"], env) !== null;
}

export function buildMacOsLauncherMetadata(env: NodeJS.ProcessEnv = process.env): MacOsLauncherMetadata {
  const root = packageRoot();
  const distEntry = path.join(root, "dist", "bin", "baton.js");
  const srcEntry = path.join(root, "bin", "baton.ts");
  const cliEntry = fs.existsSync(distEntry)
    ? distEntry
    : fs.existsSync(srcEntry)
      ? srcEntry
      : distEntry;

  let runtimePath: string | null = null;
  try {
    if (process.execPath && fs.statSync(process.execPath).isFile()) {
      runtimePath = process.execPath;
    }
  } catch {
    runtimePath = null;
  }

  return {
    version: 1,
    packageRoot: root,
    cliEntry,
    runtimePath,
    nodePath: findExecutable(["node", "/opt/homebrew/bin/node", "/usr/local/bin/node"], env),
    bunPath: findExecutable(
      ["bun", path.join(hostHome(env), ".bun", "bin", "bun"), "/opt/homebrew/bin/bun", "/usr/local/bin/bun"],
      env,
    ),
    batonPath: findExecutable(["baton"], env),
    installPathEnv: env.PATH || "",
  };
}

function writeLauncherMetadataIfChanged(resourcesDir: string, metadata: MacOsLauncherMetadata): string {
  const launcherPath = path.join(resourcesDir, "launcher.json");
  const nextJson = `${JSON.stringify(metadata, null, 2)}\n`;
  try {
    if (fs.existsSync(launcherPath) && fs.readFileSync(launcherPath, "utf8") === nextJson) {
      return launcherPath;
    }
  } catch {
    // rewrite below
  }
  fs.mkdirSync(resourcesDir, { recursive: true });
  const tmpFile = `${launcherPath}.tmp-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
  fs.writeFileSync(tmpFile, nextJson, "utf8");
  fs.renameSync(tmpFile, launcherPath);
  return launcherPath;
}

function computeShellStamp(logoFile: string, infoPlist: string): string {
  const hash = crypto.createHash("sha256");
  hash.update(MACOS_APP_SHELL_VERSION);
  hash.update("\0");
  hash.update(SWIFT_APP_SOURCE);
  hash.update("\0");
  hash.update(infoPlist);
  try {
    const stat = fs.statSync(logoFile);
    hash.update(`\0logo:${stat.size}:${Math.trunc(stat.mtimeMs)}`);
  } catch {
    hash.update("\0logo:none");
  }
  return hash.digest("hex");
}

function buildIcnsIcon(logoFile: string, outputIcns: string, env: NodeJS.ProcessEnv): boolean {
  const sips = findExecutable(["/usr/bin/sips", "sips"], env);
  const iconutil = findExecutable(["/usr/bin/iconutil", "iconutil"], env);
  if (!sips || !iconutil || !fs.existsSync(logoFile)) return false;

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "openbaton-icon-"));
  const iconsetDir = path.join(tempDir, "AppIcon.iconset");
  fs.mkdirSync(iconsetDir, { recursive: true });
  try {
    const sizes: Array<[number, string]> = [
      [16, "icon_16x16.png"],
      [32, "icon_16x16@2x.png"],
      [32, "icon_32x32.png"],
      [64, "icon_32x32@2x.png"],
      [128, "icon_128x128.png"],
      [256, "icon_128x128@2x.png"],
      [256, "icon_256x256.png"],
      [512, "icon_256x256@2x.png"],
      [512, "icon_512x512.png"],
      [1024, "icon_512x512@2x.png"],
    ];
    for (const [size, filename] of sizes) {
      execFileSync(sips, ["-z", String(size), String(size), logoFile, "--out", path.join(iconsetDir, filename)], {
        stdio: "ignore",
        timeout: 15_000,
      });
    }
    execFileSync(iconutil, ["-c", "icns", iconsetDir, "-o", outputIcns], {
      stdio: "ignore",
      timeout: 15_000,
    });
    return fs.existsSync(outputIcns);
  } catch {
    return false;
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

function buildMacOsAppBundleStrict(options: EnsureMacOsAppOptions = {}): InstallMacOsAppResult {
  const platform = options.platform || process.platform;
  if (platform !== "darwin") {
    throw codedError("MACOS_APP_UNSUPPORTED_PLATFORM", `macOS app bundle is only supported on darwin (got ${platform})`);
  }

  const env = options.env || process.env;
  const appDir = options.appDir || resolveMacOsAppBundleDir(env);
  const executable = path.join(appDir, "Contents", "MacOS", MACOS_APP_NAME);
  const resourcesDir = path.join(appDir, "Contents", "Resources");
  const stampFile = path.join(resourcesDir, "shell-stamp.txt");
  const logoFile = options.logoPath || path.join(packageRoot(), "assets", "logo.png");
  const shortVersion = options.version || readAppBundleVersion();
  const infoPlist = renderInfoPlist(shortVersion);
  const expectedStamp = computeShellStamp(logoFile, infoPlist);
  const launcherMetadata = buildMacOsLauncherMetadata(env);

  if (fs.existsSync(executable) && fs.existsSync(stampFile)) {
    try {
      if (fs.readFileSync(stampFile, "utf8").trim() === expectedStamp) {
        const launcherPath = writeLauncherMetadataIfChanged(resourcesDir, launcherMetadata);
        return { appDir, executable, launcherPath, rebuilt: false };
      }
    } catch {
      // Rebuild below
    }
  }

  const swiftc = findExecutable(["/usr/bin/swiftc", "swiftc"], env);
  if (!swiftc) {
    throw codedError("MACOS_APP_SWIFTC_MISSING", "swiftc was not found (install Xcode Command Line Tools via 'xcode-select --install')");
  }

  const parentDir = path.dirname(appDir);
  fs.mkdirSync(parentDir, { recursive: true });
  const stageDir = `${appDir}.tmp-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
  const srcFile = path.join(os.tmpdir(), `openbaton-ui-${process.pid}-${crypto.randomUUID().slice(0, 8)}.swift`);

  try {
    const contentsDir = path.join(stageDir, "Contents");
    const macOsDir = path.join(contentsDir, "MacOS");
    const stageResourcesDir = path.join(contentsDir, "Resources");
    fs.mkdirSync(macOsDir, { recursive: true });
    fs.mkdirSync(stageResourcesDir, { recursive: true });

    fs.writeFileSync(path.join(contentsDir, "Info.plist"), infoPlist, "utf8");
    if (fs.existsSync(logoFile)) {
      fs.copyFileSync(logoFile, path.join(stageResourcesDir, "logo.png"));
      buildIcnsIcon(logoFile, path.join(stageResourcesDir, "AppIcon.icns"), env);
    }
    writeLauncherMetadataIfChanged(stageResourcesDir, launcherMetadata);

    fs.writeFileSync(srcFile, SWIFT_APP_SOURCE, "utf8");
    const stageExecutable = path.join(macOsDir, MACOS_APP_NAME);
    const compileResult = spawnSync(
      swiftc,
      ["-O", "-framework", "Cocoa", "-framework", "WebKit", srcFile, "-o", stageExecutable],
      { encoding: "utf8", timeout: MACOS_APP_BUILD_TIMEOUT_MS, env },
    );
    if (compileResult.error) {
      throw codedError("MACOS_APP_BUILD_FAILED", `swiftc execution failed: ${compileResult.error.message}`);
    }
    if (compileResult.status !== 0) {
      const detail = (compileResult.stderr || compileResult.stdout || "").trim();
      throw codedError(
        "MACOS_APP_BUILD_FAILED",
        `swiftc failed (exit ${compileResult.status ?? "null"})${detail ? `: ${detail}` : ""}`,
      );
    }

    fs.chmodSync(stageExecutable, 0o755);
    fs.writeFileSync(path.join(stageResourcesDir, "shell-stamp.txt"), `${expectedStamp}\n`, "utf8");

    if (fs.existsSync(appDir)) {
      fs.rmSync(appDir, { recursive: true, force: true });
    }
    fs.renameSync(stageDir, appDir);
    return {
      appDir,
      executable,
      launcherPath: path.join(resourcesDir, "launcher.json"),
      rebuilt: true,
    };
  } finally {
    fs.rmSync(srcFile, { force: true });
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
}

/**
 * Ensure ~/.baton/OpenBaton.app is built and up-to-date on macOS.
 * Returns null if not on macOS or if swiftc is unavailable (caller falls back to Chromium --app).
 */
export function ensureMacOsAppBundle(options: EnsureMacOsAppOptions = {}): MacOsAppBundleResult | null {
  try {
    const result = buildMacOsAppBundleStrict(options);
    return {
      appDir: result.appDir,
      executable: result.executable,
      rebuilt: result.rebuilt,
    };
  } catch {
    return null;
  }
}

/**
 * Build and install OpenBaton.app into ~/Applications (or an explicit --dir).
 * Throws a coded error on non-darwin platforms or when swiftc compilation fails.
 */
export function installMacOsAppBundle(options: InstallMacOsAppOptions = {}): InstallMacOsAppResult {
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const appDir = resolveInstalledMacOsAppBundleDir(env, options.dir);
  return buildMacOsAppBundleStrict({
    env,
    platform,
    logoPath: options.logoPath,
    version: options.version,
    appDir,
  });
}

/** Uninstall OpenBaton.app from ~/Applications (or an explicit --dir). */
export function uninstallMacOsAppBundle(options: UninstallMacOsAppOptions = {}): UninstallMacOsAppResult {
  const platform = options.platform || process.platform;
  if (platform !== "darwin") {
    throw codedError("MACOS_APP_UNSUPPORTED_PLATFORM", `macOS app uninstall is only supported on darwin (got ${platform})`);
  }
  const env = options.env || process.env;
  const appDir = resolveInstalledMacOsAppBundleDir(env, options.dir);
  if (!fs.existsSync(appDir)) {
    return { appDir, removed: false };
  }
  fs.rmSync(appDir, { recursive: true, force: true });
  return { appDir, removed: true };
}

/** Open an installed OpenBaton.app via macOS LaunchServices (`open`). */
export function openMacOsAppBundle(options: OpenMacOsAppOptions = {}): OpenMacOsAppResult {
  const platform = options.platform || process.platform;
  if (platform !== "darwin") {
    throw codedError("MACOS_APP_UNSUPPORTED_PLATFORM", `macOS app open is only supported on darwin (got ${platform})`);
  }
  const env = options.env || process.env;
  const candidates = options.dir
    ? [resolveInstalledMacOsAppBundleDir(env, options.dir)]
    : [
        resolveInstalledMacOsAppBundleDir(env),
        path.join("/Applications", `${MACOS_APP_NAME}.app`),
      ];

  let matchedAppDir: string | null = null;
  let matchedExecutable: string | null = null;
  for (const candidate of candidates) {
    const bin = path.join(candidate, "Contents", "MacOS", MACOS_APP_NAME);
    if (fs.existsSync(candidate) && fs.existsSync(bin)) {
      matchedAppDir = candidate;
      matchedExecutable = bin;
      break;
    }
  }

  if (!matchedAppDir || !matchedExecutable) {
    const primary = candidates[0];
    throw codedError(
      "MACOS_APP_NOT_INSTALLED",
      `${MACOS_APP_NAME}.app is not installed at ${primary}. Run 'baton app install' first.`,
    );
  }

  if (options.openImpl) {
    options.openImpl(matchedAppDir, env);
  } else {
    const openBin = findExecutable(["/usr/bin/open", "open"], env) || "open";
    execFileSync(openBin, [matchedAppDir], { stdio: "ignore", env, timeout: 15_000 });
  }

  return { appDir: matchedAppDir, executable: matchedExecutable };
}
