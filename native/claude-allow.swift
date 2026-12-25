// Presses "Allow once" on the permission prompt of a thread, if the Claude app shows that thread.
// Exit codes: 0 done, 1 not possible right now, 3 Accessibility not granted.

import AppKit
import ApplicationServices

// The app's cmd+enter is no substitute: on some prompts it grants a lasting permission.
let allowOnceLabels = [
    "Allow once", "Autoriser une fois", "Einmal erlauben", "Permitir una vez", "Permitir uma vez",
    "Consenti una volta", "Izinkan sekali", "今回のみ許可", "한 번 허용", "एक बार अनुमति दें",
]

func fail(_ message: String, _ code: Int32 = 1) -> Never {
    FileHandle.standardError.write("claude-allow: \(message)\n".data(using: .utf8)!)
    exit(code)
}

func attribute<T>(_ element: AXUIElement, _ name: String) -> T? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success else { return nil }
    return value as? T
}

func isAllowOnce(_ element: AXUIElement) -> Bool {
    guard attribute(element, kAXRoleAttribute) == kAXButtonRole else { return false }
    let names: [String?] = [attribute(element, kAXTitleAttribute), attribute(element, kAXDescriptionAttribute)]
    return names.compactMap { $0 }.contains { name in
        allowOnceLabels.contains { name == $0 || name.hasPrefix($0 + " ") }
    }
}

func descendants(of root: AXUIElement, where matches: (AXUIElement) -> Bool) -> [AXUIElement] {
    var found: [AXUIElement] = []
    var stack = [root]
    var visited = 0
    while let element = stack.popLast(), visited < 30_000 {
        visited += 1
        if matches(element) { found.append(element) }
        stack += attribute(element, kAXChildrenAttribute) ?? [AXUIElement]()
    }
    return found
}

guard CommandLine.arguments.count == 2, CommandLine.arguments[1].hasPrefix("local_") else {
    fail("usage: claude-allow local_<thread id>", 2)
}
let thread = CommandLine.arguments[1]

/// The page of a thread is https://claude.ai/epitaxy/local_<thread id>.
func showsThread(_ element: AXUIElement) -> Bool {
    guard attribute(element, kAXRoleAttribute) == "AXWebArea",
          let url: URL = attribute(element, kAXURLAttribute) else { return false }
    return url.host == "claude.ai" && url.lastPathComponent == thread
}

let prompt = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
guard AXIsProcessTrustedWithOptions(prompt) else { fail("Accessibility is not granted to mini-hid", 3) }

guard let app = NSWorkspace.shared.frontmostApplication,
      app.bundleIdentifier == "com.anthropic.claudefordesktop" else { fail("the Claude app is not in front") }
let application = AXUIElementCreateApplication(app.processIdentifier)

// Electron builds its accessibility tree only once asked, and takes a moment to do it.
AXUIElementSetAttributeValue(application, "AXManualAccessibility" as CFString, kCFBooleanTrue)

let deadline = Date().addingTimeInterval(3)
var buttons: [AXUIElement] = []
repeat {
    if let window: AXUIElement = attribute(application, kAXFocusedWindowAttribute),
       let page = descendants(of: window, where: showsThread).first {
        buttons = descendants(of: page, where: isAllowOnce)
    }
    if buttons.isEmpty { usleep(200_000) }
} while buttons.isEmpty && Date() < deadline

guard buttons.count == 1 else { fail("\(buttons.count) \"Allow once\" buttons on the page of \(thread)") }
guard attribute(buttons[0], kAXEnabledAttribute) != false else { fail("\"Allow once\" is disabled") }

let result = AXUIElementPerformAction(buttons[0], kAXPressAction as CFString)
guard result == .success else { fail("press failed (\(result.rawValue))") }
