import Foundation

final class RingLogBuffer: @unchecked Sendable {
  private let lock = NSLock()
  private var lines: [String] = []
  private let maxLines: Int

  init(maxLines: Int = 80) {
    self.maxLines = maxLines
  }

  func append(line: String) {
    let trimmed = line.trimmingCharacters(in: .newlines)
    guard !trimmed.isEmpty else { return }
    lock.lock()
    defer { lock.unlock() }
    lines.append(trimmed)
    if lines.count > maxLines {
      lines.removeFirst(lines.count - maxLines)
    }
  }

  func snapshot() -> String {
    lock.lock()
    defer { lock.unlock() }
    return lines.joined(separator: "\n")
  }
}
