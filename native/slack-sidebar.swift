// Reads the conversations of Slack's sidebar, and which are unread, into a JSON file.
//   slack-sidebar <file> [--debug]     runs until stdin closes
// It only reads. Slack must be on screen once; its window stays readable after that.

import AppKit
import ApplicationServices

struct Conversation: Encodable, Equatable {
    let id: String
    let name: String
    let unread: Bool
    let mentions: Int
}

struct Reading: Encodable {
    let readAt: Int
    let team: String
    let conversations: [Conversation]
}

let file = CommandLine.arguments.dropFirst().first ?? ""
let debug = CommandLine.arguments.contains("--debug")

func log(_ message: String) {
    FileHandle.standardError.write("slack-sidebar: \(message)\n".data(using: .utf8)!)
}

umask(0o077)
guard file.hasPrefix("/") else { log("usage: slack-sidebar <file>"); exit(2) }

func attribute<T>(_ element: AXUIElement, _ name: String) -> T? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success else { return nil }
    return value as? T
}

func children(_ element: AXUIElement) -> [AXUIElement] { attribute(element, kAXChildrenAttribute) ?? [] }
func classes(_ element: AXUIElement) -> [String] { attribute(element, "AXDOMClassList") ?? [] }
func role(_ element: AXUIElement) -> String { attribute(element, kAXRoleAttribute) ?? "" }

func first(in root: AXUIElement, limit: Int = 20_000, where matches: (AXUIElement) -> Bool) -> AXUIElement? {
    var stack = [root]
    var visited = 0
    while let element = stack.popLast(), visited < limit {
        visited += 1
        if matches(element) { return element }
        stack += children(element)
    }
    return nil
}

let isConversation = try! Regex("^[CDG][A-Z0-9]{7,}$")

func rowId(_ row: AXUIElement) -> String? {
    guard let id: String = attribute(row, "AXDOMIdentifier"), id.wholeMatch(of: isConversation) != nil else { return nil }
    return id
}

/// The page is https://app.slack.com/client/<team>/<conversation>.
func team(of page: AXUIElement) -> String? {
    guard let url: URL = attribute(page, kAXURLAttribute), url.host == "app.slack.com" else { return nil }
    let parts = url.pathComponents
    return parts.count > 2 && parts[1] == "client" ? parts[2] : nil
}

/// The sidebar has one list per section: channels, direct messages, the user's own sections.
struct Sidebar {
    let page: AXUIElement
    let lists: [AXUIElement]
    let foundAt = Date()
}

func conversationLists(in page: AXUIElement) -> [AXUIElement] {
    var lists: [AXUIElement] = []
    _ = first(in: page) { element in
        if role(element) == kAXRowRole, rowId(element) != nil,
           let list: AXUIElement = attribute(element, kAXParentAttribute),
           !lists.contains(where: { CFEqual($0, list) }) { lists.append(list) }
        return false
    }
    return lists
}

func findSidebar(_ application: AXUIElement) -> Sidebar? {
    let windows: [AXUIElement] = attribute(application, kAXWindowsAttribute) ?? []
    for window in windows {
        guard let page = first(in: window, where: { role($0) == "AXWebArea" && team(of: $0) != nil }) else { continue }
        let lists = conversationLists(in: page)
        if !lists.isEmpty { return Sidebar(page: page, lists: lists) }
    }
    return nil
}

func conversation(_ row: AXUIElement) -> Conversation? {
    guard let id = rowId(row) else { return nil }
    let title: String = attribute(row, kAXTitleAttribute) ?? ""
    var unread = false
    var mentions = 0
    var shown: [String] = []
    var stack = children(row)
    while let element = stack.popLast() {
        let names = classes(element)
        if names.contains(where: { $0.hasSuffix("channel--unread") }) { unread = true }
        if names.contains(where: { $0.contains("sidebar__badge") }) {
            let count = first(in: element, limit: 10) { role($0) == kAXStaticTextRole }
                .flatMap { attribute($0, kAXValueAttribute) as String? }
            mentions = max(mentions, Int(count?.filter(\.isNumber) ?? "") ?? 1)
        }
        if role(element) == kAXStaticTextRole, let text: String = attribute(element, kAXValueAttribute) {
            shown.append(text.trimmingCharacters(in: .whitespaces))
        }
        stack += children(element)
    }
    // The title goes on with details: "(private, is a member)", "(away), status: ...".
    let name = shown.filter { !$0.isEmpty && title.hasPrefix($0) }.max { $0.count < $1.count }
        ?? title.components(separatedBy: " (")[0].trimmingCharacters(in: .whitespaces)
    return Conversation(id: id, name: name, unread: unread || mentions > 0, mentions: mentions)
}

func write(_ reading: Reading) {
    let encoder = JSONEncoder()
    encoder.outputFormatting = .withoutEscapingSlashes
    guard let data = try? encoder.encode(reading) else { return }
    try? data.write(to: URL(fileURLWithPath: file), options: .atomic)
}

// The host holds our stdin: when it goes, so do we.
Thread.detachNewThread {
    while !FileHandle.standardInput.availableData.isEmpty {}
    exit(0)
}

var sidebar: Sidebar?
var process: pid_t = 0

while true {
    autoreleasepool {
        guard AXIsProcessTrusted(),
              let app = NSRunningApplication.runningApplications(withBundleIdentifier: "com.tinyspeck.slackmacgap").first
        else { sidebar = nil; return }
        let application = AXUIElementCreateApplication(app.processIdentifier)
        if app.processIdentifier != process {
            process = app.processIdentifier
            sidebar = nil
            AXUIElementSetAttributeValue(application, "AXManualAccessibility" as CFString, kCFBooleanTrue)
        }
        let start = Date()
        if sidebar == nil { sidebar = findSidebar(application) }
        // Sections open, close and move: look for them again now and then, from the page already held.
        if let known = sidebar, start.timeIntervalSince(known.foundAt) > 30 {
            sidebar = Sidebar(page: known.page, lists: conversationLists(in: known.page))
        }
        guard let current = sidebar else { if debug { log("no sidebar in reach") }; return }
        let rows = current.lists.flatMap(children)
        let found = rows.compactMap(conversation)
        guard !found.isEmpty, let team = team(of: current.page) else {
            if debug { log("sidebar lost") }
            sidebar = nil
            return
        }
        write(Reading(readAt: Int(Date().timeIntervalSince1970 * 1000), team: team, conversations: found))
        if debug {
            let ms = Int(Date().timeIntervalSince(start) * 1000)
            log("front \(app.isActive), \(rows.count) rows, \(found.count) conversations, \(found.filter(\.unread).count) unread, \(found.filter { $0.mentions > 0 }.count) with mentions, \(ms) ms")
        }
    }
    Thread.sleep(forTimeInterval: 3)
}
