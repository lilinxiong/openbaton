import Cocoa
import WebKit

final class AuthLoginWindowController: NSObject, NSWindowDelegate, WKUIDelegate, WKNavigationDelegate {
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
