import Foundation
import WidgetKit

/// The file the app writes and the widget reads (`src/widget.rs`): Today's tasks in plaintext, in the
/// App Group container the two share. Built into both targets so they agree on where it is.
@objc(RunerWidgetFile) final class RunerWidgetFile: NSObject {
  /// Also in both targets' entitlements.
  static let group = "group.app.runer.list"

  static var url: URL? {
    FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group)?.appendingPathComponent("today.json")
  }

  /// Called from Rust: writes `json`, or deletes the file for `nil`, then has the widget redraw. Readable once the
  /// phone has been unlocked after a restart, so the widget can draw on a locked phone; no keys are ever in it.
  @objc(save:) static func save(_ json: Data?) -> Bool {
    guard let url else { return false }
    do {
      if let json {
        try json.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
      } else if FileManager.default.fileExists(atPath: url.path) {
        try FileManager.default.removeItem(at: url)
      }
    } catch {
      return false
    }
    WidgetCenter.shared.reloadAllTimelines()
    return true
  }
}
