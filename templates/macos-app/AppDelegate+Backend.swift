import Cocoa
import WebKit

import Subprocess

extension AppDelegate {
  func restartServer() {
    guard isStandalone else { return }
    hasLoadedMainPage = false
    cancelServer()
    let previousTask = serverTask
    let generation = serverGeneration
    Task { [weak self] in
      await previousTask?.value
      guard let self, self.serverGeneration == generation, !self.isTerminating else { return }
      self.startManagedServer()
    }
  }

  private func cancelServer() {
    serverGeneration &+= 1
    targetURL = nil
    serverTask?.cancel()
  }

  func startManagedServer() {
    guard isStandalone && !isTerminating else { return }
    serverGeneration &+= 1
    let generation = serverGeneration
    targetURL = nil
    let stderrBuffer = RingLogBuffer(maxLines: 80)
    self.stderrBuffer = stderrBuffer
    updateStatusMenuText("Status: Starting...")
    renderLoadingPage(message: "Starting OpenBaton server...")

    serverTask = Task.detached { [weak self] in
      let resolution = await ShellEnvironmentResolver.resolveBackendCommand()
      guard !Task.isCancelled, let self else { return }
      switch resolution {
      case .failed(let reason, let diagnostics):
        await MainActor.run {
          guard self.serverGeneration == generation, !self.isTerminating else { return }
          self.serverTask = nil
          self.updateStatusMenuText("Status: Failed")
          self.renderDiagnosticPage(
            title: "OpenBaton Failed to Start",
            summary: reason,
            details: diagnostics
          )
        }
      case .resolved(let cmd):
        await self.launchBackendProcess(cmd, generation: generation, stderrBuffer: stderrBuffer)
      }
    }
  }

  private nonisolated func launchBackendProcess(_ cmd: ResolvedBackendCommand, generation: UInt64, stderrBuffer: RingLogBuffer) async {
    let status = BackendReadyStatus()
    let timeoutTask = Task { @MainActor [weak self] in
      do { try await Task.sleep(for: .seconds(15)) } catch { return }
      guard let self, self.serverGeneration == generation, !self.isTerminating, status.markHandled() else { return }
      self.serverTask?.cancel()
      self.updateStatusMenuText("Status: Timed Out")
      self.renderDiagnosticPage(
        title: "OpenBaton Timed Out",
        summary: "The OpenBaton backend did not become ready within 15 seconds.",
        details: self.formatFailureDetails(command: cmd, exitStatus: nil,
          extra: "Timed out waiting for baton_ui_ready handshake from backend.")
      )
    }

    defer { timeoutTask.cancel() }

    var options = PlatformOptions()
    options.teardownSequence = [.gracefulShutDown(allowedDurationToNextStep: .milliseconds(1500))]
    let environment = Dictionary(uniqueKeysWithValues: cmd.environment.map {
      (Subprocess.Environment.Key(stringLiteral: $0.key), $0.value)
    })
    do {
      let result = try await Subprocess.run(
        .path(.init(cmd.executable)),
        arguments: Arguments(cmd.arguments),
        environment: .custom(environment),
        workingDirectory: .init(FileManager.default.homeDirectoryForCurrentUser.path),
        platformOptions: options,
        input: .inputWriter,
        output: .sequence,
        error: .sequence
      ) { execution in
        // Keep the input writer open for the lifetime of the backend.
        async let readError: Void = {
          // Drain raw buffers so an oversized log line cannot fail the reader.
          // Preserve complete lines where possible and bound unterminated lines.
          let maxLineBytes = 16 * 1024
          var pending: [UInt8] = []
          pending.reserveCapacity(maxLineBytes + 3)
          for try await buffer in execution.standardError {
            buffer.withUnsafeBytes { bytes in
              for byte in bytes {
                if byte == 0x0A || byte == 0x0D {
                  stderrBuffer.append(line: String(decoding: pending, as: UTF8.self))
                  pending.removeAll(keepingCapacity: true)
                  continue
                }
                // Do not split a valid UTF-8 scalar at the size boundary.
                if pending.count >= maxLineBytes && (byte & 0xC0 != 0x80 || pending.count >= maxLineBytes + 3) {
                  stderrBuffer.append(line: String(decoding: pending, as: UTF8.self))
                  pending.removeAll(keepingCapacity: true)
                }
                pending.append(byte)
              }
            }
          }
          stderrBuffer.append(line: String(decoding: pending, as: UTF8.self))
        }()
        for try await line in execution.standardOutput.strings() {
          guard let json = try? JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any],
                json["type"] as? String == "baton_ui_ready",
                let urlString = json["url"] as? String,
                let parsedURL = URL(string: urlString) else { continue }
          let port = (json["port"] as? NSNumber)?.intValue
          guard !Task.isCancelled else { return }
          await MainActor.run {
            guard self.serverGeneration == generation, !self.isTerminating, status.markHandled() else { return }
            timeoutTask.cancel()
            self.targetURL = parsedURL
            self.isShowingDiagnosticPage = false
            self.updateStatusMenuText(port.map { "Status: Running (port \($0))" } ?? "Status: Running")
            self.webView.load(URLRequest(url: parsedURL))
          }
        }
        try await readError
      }
      guard !Task.isCancelled else { return }
      let statusText: String
      switch result.terminationStatus {
      case .exited(let code): statusText = "exit code \(code)"
      case .signaled(let signal): statusText = "signal \(signal)"
      }
      await MainActor.run {
        guard self.serverGeneration == generation, !self.isTerminating else { return }
        self.serverTask = nil
        self.targetURL = nil
        self.updateStatusMenuText("Status: Stopped (\(statusText))")
        let details = self.formatFailureDetails(
          command: cmd,
          exitStatus: statusText,
          extra: status.markHandled() ? "Backend process exited before reporting ready." : "Backend process exited unexpectedly."
        )
        self.renderDiagnosticPage(
          title: "OpenBaton Server Stopped",
          summary: "The local OpenBaton server stopped (\(statusText)).",
          details: details
        )
      }
    } catch {
      guard !Task.isCancelled else { return }
      await MainActor.run {
        guard self.serverGeneration == generation, !self.isTerminating else { return }
        self.serverTask = nil
        self.targetURL = nil
        _ = status.markHandled()
        self.updateStatusMenuText("Status: Launch Error")
        let details = self.formatFailureDetails(command: cmd, exitStatus: nil,
          extra: "Spawn error: \(error.localizedDescription)")
        self.renderDiagnosticPage(
          title: "OpenBaton Failed to Launch",
          summary: error.localizedDescription,
          details: details
        )
      }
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

  func renderDiagnosticPage(title: String, summary: String, details: String) {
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
}

// Accessed only by callbacks dispatched to the main queue.
@MainActor
private final class BackendReadyStatus {
  private var handled = false

  nonisolated init() {}

  func markHandled() -> Bool {
    guard !handled else { return false }
    handled = true
    return true
  }
}
