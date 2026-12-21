import Foundation
import Subprocess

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

struct ResolvedBackendCommand {
  let executable: String
  let arguments: [String]
  let environment: [String: String]
  let source: String
}

enum BackendResolutionResult {
  case resolved(ResolvedBackendCommand)
  case failed(reason: String, diagnostics: String)
}

enum ShellEnvironmentResolver {
  private static func loadLauncherMetadata() -> LauncherMetadata? {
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

  private static func probeShellEnv(shell: String, args: [String], timeoutSec: TimeInterval) async -> [String: String]? {
    let captured = await withTaskGroup(of: Data?.self) { group in
      group.addTask {
        var options = PlatformOptions()
        options.teardownSequence = [.gracefulShutDown(allowedDurationToNextStep: .milliseconds(250))]
        let result = try? await Subprocess.run(
          .path(.init(shell)),
          arguments: Arguments(args),
          platformOptions: options,
          output: .data(limit: 4 * 1024 * 1024),
          error: .discarded
        )
        return result?.standardOutput
      }
      group.addTask {
        try? await Task.sleep(for: .seconds(timeoutSec))
        return nil
      }
      let result = await group.next() ?? nil
      group.cancelAll()
      return result
    }
    guard let captured else { return nil }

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

  static func resolveBackendCommand() async -> BackendResolutionResult {
    let baseEnv = ProcessInfo.processInfo.environment
    let homeDir = baseEnv["HOME"] ?? FileManager.default.homeDirectoryForCurrentUser.path
    let launcher = loadLauncherMetadata()

    let candidateShell = baseEnv["SHELL"].flatMap { isExecutableFile($0) ? $0 : nil }
      ?? (isExecutableFile("/bin/zsh") ? "/bin/zsh" : "/bin/bash")
    let envCommand = "printf '__BATON_ENV_BEGIN__'; /usr/bin/env -0; printf '__BATON_ENV_END__'"

    var probedEnv: [String: String]? = nil
    var shellNote = "interactive login shell (\(candidateShell) -l -i -c)"
    if isExecutableFile(candidateShell) {
      probedEnv = await probeShellEnv(shell: candidateShell, args: ["-l", "-i", "-c", envCommand], timeoutSec: 2.5)
      if probedEnv == nil, !Task.isCancelled {
        shellNote = "login shell fallback (\(candidateShell) -l -c)"
        probedEnv = await probeShellEnv(shell: candidateShell, args: ["-l", "-c", envCommand], timeoutSec: 1.0)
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
