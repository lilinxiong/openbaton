import Cocoa
import WebKit

extension AppDelegate {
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

  func applyWindowAppearance(_ mode: String) {
    guard let win = window else { return }
    let darkBg = NSColor(srgbRed: 0.071, green: 0.078, blue: 0.094, alpha: 1.0) // #121418 (--bg-app dark)
    let lightBg = NSColor(srgbRed: 0.953, green: 0.961, blue: 0.973, alpha: 1.0) // #f3f5f8 (--bg-app light)
    switch mode {
    case "dark":
      win.appearance = NSAppearance(named: .darkAqua)
      contentBackgroundView.layer?.backgroundColor = darkBg.cgColor
    case "light":
      win.appearance = NSAppearance(named: .aqua)
      contentBackgroundView.layer?.backgroundColor = lightBg.cgColor
    default:
      win.appearance = nil
      let isDark = NSApp.effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
      contentBackgroundView.layer?.backgroundColor = (isDark ? darkBg : lightBg).cgColor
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
}
