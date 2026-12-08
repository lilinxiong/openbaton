import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { batonHomeDir, packageRoot } from "./paths.js";

export const MACOS_APP_SHELL_VERSION = "5";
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
}

const SWIFT_APP_SOURCE = String.raw`import Cocoa
import WebKit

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

final class AppDelegate: NSObject, NSApplicationDelegate, WKUIDelegate, WKNavigationDelegate, WKScriptMessageHandler {
  private let targetURL: URL
  private let initialSize: NSSize
  private var window: NSWindow!
  private var webView: WKWebView!
  private var titleObservation: NSKeyValueObservation?

  init(url: URL, size: NSSize) {
    self.targetURL = url
    self.initialSize = size
    super.init()
  }

  func applicationDidFinishLaunching(_ notification: Notification) {
    NSApp.setActivationPolicy(.regular)
    applyAppIcon()
    setupMenus()

    let config = WKWebViewConfiguration()
    config.websiteDataStore = .default()
    config.userContentController.add(self, name: "openbatonTheme")

    let contentRect = NSRect(origin: .zero, size: initialSize)
    let style: NSWindow.StyleMask = [.titled, .closable, .miniaturizable, .resizable]
    window = BatonWindow(contentRect: contentRect, styleMask: style, backing: .buffered, defer: false)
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

    webView.load(URLRequest(url: targetURL))
    window.makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: true)
  }

  func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
    return true
  }

  func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
    guard message.name == "openbatonTheme", let mode = message.body as? String else { return }
    DispatchQueue.main.async { [weak self] in
      self?.applyWindowAppearance(mode)
    }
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

func parseArgs() -> (URL, NSSize)? {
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
    if !arg.hasPrefix("-"), urlStr == nil {
      urlStr = arg
    }
    i += 1
  }
  guard let raw = urlStr, let parsed = URL(string: raw) else { return nil }
  return (parsed, size)
}

guard let (url, size) = parseArgs() else {
  fputs("OpenBaton: missing or invalid --url\n", stderr)
  exit(2)
}

let app = NSApplication.shared
let delegate = AppDelegate(url: url, size: size)
app.delegate = delegate
app.run()
`;

const INFO_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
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
  <string>1.0</string>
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

export function resolveMacOsAppBundleDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(batonHomeDir(env), `${MACOS_APP_NAME}.app`);
}

export function resolveMacOsAppBinary(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveMacOsAppBundleDir(env), "Contents", "MacOS", MACOS_APP_NAME);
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

function computeShellStamp(logoFile: string): string {
  const hash = crypto.createHash("sha256");
  hash.update(MACOS_APP_SHELL_VERSION);
  hash.update("\0");
  hash.update(SWIFT_APP_SOURCE);
  hash.update("\0");
  hash.update(INFO_PLIST);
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

/**
 * Ensure ~/.baton/OpenBaton.app is built and up-to-date on macOS.
 * Returns null if not on macOS or if swiftc is unavailable (caller falls back to Chromium --app).
 */
export function ensureMacOsAppBundle(options: EnsureMacOsAppOptions = {}): MacOsAppBundleResult | null {
  const platform = options.platform || process.platform;
  if (platform !== "darwin") return null;

  const env = options.env || process.env;
  const appDir = resolveMacOsAppBundleDir(env);
  const executable = resolveMacOsAppBinary(env);
  const stampFile = path.join(appDir, "Contents", "Resources", "shell-stamp.txt");
  const logoFile = options.logoPath || path.join(packageRoot(), "assets", "logo.png");
  const expectedStamp = computeShellStamp(logoFile);

  if (fs.existsSync(executable) && fs.existsSync(stampFile)) {
    try {
      if (fs.readFileSync(stampFile, "utf8").trim() === expectedStamp) {
        return { appDir, executable, rebuilt: false };
      }
    } catch {
      // Rebuild below
    }
  }

  const swiftc = findExecutable(["/usr/bin/swiftc", "swiftc"], env);
  if (!swiftc) return null;

  const parentDir = path.dirname(appDir);
  fs.mkdirSync(parentDir, { recursive: true });
  const stageDir = `${appDir}.tmp-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
  const srcFile = path.join(os.tmpdir(), `openbaton-ui-${process.pid}-${crypto.randomUUID().slice(0, 8)}.swift`);

  try {
    const contentsDir = path.join(stageDir, "Contents");
    const macOsDir = path.join(contentsDir, "MacOS");
    const resourcesDir = path.join(contentsDir, "Resources");
    fs.mkdirSync(macOsDir, { recursive: true });
    fs.mkdirSync(resourcesDir, { recursive: true });

    fs.writeFileSync(path.join(contentsDir, "Info.plist"), INFO_PLIST, "utf8");
    if (fs.existsSync(logoFile)) {
      fs.copyFileSync(logoFile, path.join(resourcesDir, "logo.png"));
      buildIcnsIcon(logoFile, path.join(resourcesDir, "AppIcon.icns"), env);
    }

    fs.writeFileSync(srcFile, SWIFT_APP_SOURCE, "utf8");
    const stageExecutable = path.join(macOsDir, MACOS_APP_NAME);
    execFileSync(
      swiftc,
      ["-O", "-framework", "Cocoa", "-framework", "WebKit", srcFile, "-o", stageExecutable],
      { stdio: "pipe", timeout: MACOS_APP_BUILD_TIMEOUT_MS, env },
    );
    fs.chmodSync(stageExecutable, 0o755);
    fs.writeFileSync(path.join(resourcesDir, "shell-stamp.txt"), `${expectedStamp}\n`, "utf8");

    if (fs.existsSync(appDir)) {
      fs.rmSync(appDir, { recursive: true, force: true });
    }
    fs.renameSync(stageDir, appDir);
    return { appDir, executable, rebuilt: true };
  } catch {
    return null;
  } finally {
    fs.rmSync(srcFile, { force: true });
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
}
