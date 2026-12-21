import Foundation
import DequeModule
import Synchronization

final class RingLogBuffer: Sendable {
  private let lines = Mutex(Deque<String>())
  private let maxLines: Int

  init(maxLines: Int = 80) {
    self.maxLines = max(0, maxLines)
  }

  func append(line: String) {
    let trimmed = line.trimmingCharacters(in: .newlines)
    guard !trimmed.isEmpty else { return }
    lines.withLock { buffer in
      buffer.append(trimmed)
      if buffer.count > maxLines {
        buffer.removeFirst(buffer.count - maxLines)
      }
    }
  }

  func snapshot() -> String {
    lines.withLock { $0.joined(separator: "\n") }
  }
}
