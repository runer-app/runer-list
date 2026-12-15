import SwiftUI
import WidgetKit

/// The app's Today on the home screen: overdue and today's tasks in the user's order, or only how many with
/// the widget's privacy setting on (no titles in the file then). Read-only; a tap opens Today.
@main
struct TodayWidget: Widget {
  var body: some WidgetConfiguration {
    StaticConfiguration(kind: "today", provider: Provider()) { entry in
      TodayView(entry: entry)
        .tint(accent(entry.theme))
        .widgetURL(URL(string: "runer://today"))
        .containerBackground(.background, for: .widget)
    }
    .configurationDisplayName("Today")
    .description("What's due today.")
    .supportedFamilies([.systemSmall, .systemMedium])
  }
}

/// The file's shape (`Snapshot` in `src/widget.rs`).
struct Snapshot: Decodable {
  struct Task: Decodable {
    let due: String
    let title: String?
    /// The task's time, Unix milliseconds.
    let at: Double?
    let list: String?
  }
  let tasks: [Task]
  /// "12h" or "24h"; unset follows the device.
  let clock: String?
  /// The app's theme on this device.
  let theme: String?
}

/// Each theme's `--accent` (`packages/ui/src/theme.css`), dark and light: change both together.
private func accent(_ theme: String?) -> Color {
  let (dark, light): (UInt32, UInt32) =
    switch theme {
    case "harbor": (0x7fb0ff, 0x2563c9)
    case "ember": (0xf0b264, 0xb45a1c)
    default: (0xb39df5, 0x6e4fc2)
    }
  func color(_ hex: UInt32) -> UIColor {
    UIColor(red: CGFloat(hex >> 16 & 0xff) / 255, green: CGFloat(hex >> 8 & 0xff) / 255, blue: CGFloat(hex & 0xff) / 255, alpha: 1)
  }
  return Color(UIColor { $0.userInterfaceStyle == .dark ? color(dark) : color(light) })
}

struct Entry: TimelineEntry {
  let date: Date
  /// `nil` when there is no file: signed out, or the app hasn't run since it was installed.
  let tasks: [Snapshot.Task]?
  let today: String
  var clock: String? = nil
  var theme: String? = nil
}

struct Provider: TimelineProvider {
  func placeholder(in context: Context) -> Entry {
    Entry(date: .now, tasks: [], today: "")
  }

  func getSnapshot(in context: Context, completion: @escaping (Entry) -> Void) {
    completion(entry(at: .now))
  }

  /// The file holds today and tomorrow, so at midnight tomorrow's tasks move up without the app.
  func getTimeline(in context: Context, completion: @escaping (Timeline<Entry>) -> Void) {
    let calendar = Calendar.current
    let midnight = calendar.date(byAdding: .day, value: 1, to: calendar.startOfDay(for: .now))!
    completion(Timeline(entries: [entry(at: .now), entry(at: midnight)], policy: .after(midnight)))
  }

  private func entry(at date: Date) -> Entry {
    let c = Calendar.current.dateComponents([.year, .month, .day], from: date)
    let today = String(format: "%04d-%02d-%02d", c.year!, c.month!, c.day!)
    let snapshot = RunerWidgetFile.url
      .flatMap { try? Data(contentsOf: $0) }
      .flatMap { try? JSONDecoder().decode(Snapshot.self, from: $0) }
    return Entry(date: date, tasks: snapshot?.tasks.filter { $0.due <= today }, today: today, clock: snapshot?.clock, theme: snapshot?.theme)
  }
}

struct TodayView: View {
  let entry: Entry
  @Environment(\.widgetFamily) private var family

  var body: some View {
    if let tasks = entry.tasks {
      let titled = tasks.filter { $0.title != nil }
      Group {
        if family == .systemSmall {
          VStack(alignment: .leading, spacing: 0) {
            header(tasks)
            Spacer(minLength: 4)
            if !titled.isEmpty { list(titled, rows: 2, more: false) }
          }
        } else {
          HStack(alignment: .top, spacing: 16) {
            header(tasks)
            if !titled.isEmpty { list(titled, rows: 4, more: true) }
          }
        }
      }
      .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    } else {
      VStack(alignment: .leading, spacing: 4) {
        Text("Today").font(.caption).bold().foregroundStyle(.tint)
        Text("Open Runer to see your tasks here.").font(.footnote).foregroundStyle(.secondary)
      }
      .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }
  }

  private func header(_ tasks: [Snapshot.Task]) -> some View {
    let overdue = tasks.filter { $0.due < entry.today }.count
    return VStack(alignment: .leading, spacing: 0) {
      Text("Today").font(.caption).bold().foregroundStyle(.tint)
      Text("\(tasks.count)").font(.system(size: 34, weight: .semibold, design: .rounded))
      if overdue > 0 { Text("\(overdue) overdue").font(.caption).foregroundStyle(.red) }
      if tasks.isEmpty { Text("Nothing due").font(.caption).foregroundStyle(.secondary) }
    }
  }

  private func list(_ tasks: [Snapshot.Task], rows: Int, more: Bool) -> some View {
    VStack(alignment: .leading, spacing: 4) {
      ForEach(Array(tasks.prefix(rows).enumerated()), id: \.offset) { _, task in
        HStack(spacing: 6) {
          Circle().strokeBorder(task.due < entry.today ? Color.red : Color.secondary, lineWidth: 1.5).frame(width: 10, height: 10)
          Text(task.title ?? "").font(.footnote).lineLimit(1).layoutPriority(1)
          Spacer(minLength: 4)
          if let detail = detail(task) {
            Text(detail).font(.caption2).foregroundStyle(.secondary).lineLimit(1)
          }
        }
      }
      if more && tasks.count > rows {
        Text("+\(tasks.count - rows) more").font(.caption2).foregroundStyle(.secondary)
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
  }

  /// The time (for today's tasks; an overdue one's was on another day) and, on the medium widget, the list.
  private func detail(_ task: Snapshot.Task) -> String? {
    var parts: [String] = []
    if let at = task.at, task.due == entry.today { parts.append(time(Date(timeIntervalSince1970: at / 1000))) }
    if family == .systemMedium, let list = task.list, !list.isEmpty { parts.append(list) }
    return parts.isEmpty ? nil : parts.joined(separator: " · ")
  }

  /// On the app's clock: "21:30" or "9:30 PM"; the device's when unset.
  private func time(_ date: Date) -> String {
    guard let clock = entry.clock else { return date.formatted(date: .omitted, time: .shortened) }
    let f = DateFormatter()
    f.locale = Locale(identifier: "en_US_POSIX")
    f.dateFormat = clock == "12h" ? "h:mm a" : "HH:mm"
    return f.string(from: date)
  }
}
