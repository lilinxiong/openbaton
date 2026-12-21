import Cocoa
import ArgumentParser

enum LaunchMode {
  case passive(url: URL, size: NSSize)
  case standalone(size: NSSize)
}

struct LaunchArguments: ParsableCommand {
  static let configuration = CommandConfiguration(commandName: "OpenBaton")
  @Option(name: .long, help: "Open an existing UI server URL.")
  var url: String?

  @Option(name: .long, help: "Initial window size as width,height.")
  var windowSize: String?

  @Argument(parsing: .allUnrecognized, help: "Existing UI server URL.")
  var extraArguments: [String] = []

  func launchMode() throws -> LaunchMode {
    var size = NSSize(width: 1240, height: 800)
    if let windowSize {
      let parts = windowSize.split(separator: ",")
      if parts.count == 2, let w = Double(parts[0]), let h = Double(parts[1]), w >= 600, h >= 400 {
        size = NSSize(width: w, height: h)
      }
    }
    guard let raw = url ?? extraArguments.first(where: { !$0.hasPrefix("-") }) else { return .standalone(size: size) }
    guard let parsed = URL(string: raw),
          let scheme = parsed.scheme?.lowercased(),
          scheme == "http" || scheme == "https" else {
      throw ValidationError("invalid --url")
    }
    return .passive(url: parsed, size: size)
  }
}

let launchMode: LaunchMode
do {
  let arguments = CommandLine.arguments.dropFirst().filter { !$0.hasPrefix("-psn_") }
  launchMode = try LaunchArguments.parse(Array(arguments)).launchMode()
} catch {
  if error is ValidationError {
    FileHandle.standardError.write(Data("OpenBaton: invalid --url\n".utf8))
    exit(2)
  }
  LaunchArguments.exit(withError: error)
}

let app = NSApplication.shared
let delegate = AppDelegate(mode: launchMode)
app.delegate = delegate
app.run()
