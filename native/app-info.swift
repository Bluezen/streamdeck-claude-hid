// Finds installed applications and exports their icons as PNG files.
//   app-info list <icon dir>              every application, as a JSON array of {name, path, icon}
//   app-info icon <name or path> <dir>    one application, as a JSON object

import AppKit
import CryptoKit

let iconPixels = 128
let files = FileManager.default

struct App: Encodable {
    let name: String
    let path: String
    var icon: String?
}

func fail(_ message: String, _ code: Int32 = 1) -> Never {
    FileHandle.standardError.write("app-info: \(message)\n".data(using: .utf8)!)
    exit(code)
}

func fileName(_ path: String) -> String {
    ((path as NSString).lastPathComponent as NSString).deletingPathExtension
}

/// The name Finder shows, in the user's language.
func describe(_ path: String) -> App {
    let shown = files.displayName(atPath: path)
    return App(name: shown.hasSuffix(".app") ? String(shown.dropLast(4)) : shown, path: path)
}

func applications(in folder: String, depth: Int = 2) -> [String] {
    let entries = (try? files.contentsOfDirectory(atPath: folder)) ?? []
    return entries.filter { !$0.hasPrefix(".") }.flatMap { entry -> [String] in
        let path = (folder as NSString).appendingPathComponent(entry)
        if entry.hasSuffix(".app") { return [path] }
        return depth > 1 ? applications(in: path, depth: depth - 1) : []
    }
}

func installed() -> [App] {
    let folders = ["/Applications", "/System/Applications", NSHomeDirectory() + "/Applications"]
    let paths = folders.flatMap { applications(in: $0) } + ["/System/Library/CoreServices/Finder.app"]
    return paths.map(describe).sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
}

func find(_ query: String) -> App? {
    if query.hasPrefix("/") { return files.fileExists(atPath: query) ? describe(query) : nil }
    let wanted = query.hasSuffix(".app") ? String(query.dropLast(4)) : query
    let apps = installed()
    return apps.first { fileName($0.path).caseInsensitiveCompare(wanted) == .orderedSame }
        ?? apps.first { $0.name.localizedCaseInsensitiveCompare(wanted) == .orderedSame }
}

func modified(_ path: String) -> Date? {
    (try? files.attributesOfItem(atPath: path))?[.modificationDate] as? Date
}

/// Writes the icon in `folder`, unless it is already there and newer than the application.
func exportIcon(_ app: App, to folder: String) -> String? {
    let id = SHA256.hash(data: Data(app.path.utf8)).prefix(8).map { String(format: "%02x", $0) }.joined()
    let file = (folder as NSString).appendingPathComponent("\(id).png")
    if let icon = modified(file), let bundle = modified(app.path), icon >= bundle { return file }
    guard let bitmap = NSBitmapImageRep(
        bitmapDataPlanes: nil, pixelsWide: iconPixels, pixelsHigh: iconPixels, bitsPerSample: 8,
        samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB,
        bytesPerRow: 0, bitsPerPixel: 0) else { return nil }
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: bitmap)
    NSGraphicsContext.current?.imageInterpolation = .high
    // Safari is a link in /Applications: without this its icon carries an alias arrow.
    NSWorkspace.shared.icon(forFile: (app.path as NSString).resolvingSymlinksInPath)
        .draw(in: NSRect(x: 0, y: 0, width: iconPixels, height: iconPixels))
    NSGraphicsContext.restoreGraphicsState()
    guard let png = bitmap.representation(using: .png, properties: [:]),
          (try? png.write(to: URL(fileURLWithPath: file), options: .atomic)) != nil else { return nil }
    return file
}

func withIcon(_ app: App, in folder: String) -> App {
    var app = app
    app.icon = autoreleasepool { exportIcon(app, to: folder) }
    return app
}

func printJSON<T: Encodable>(_ value: T) {
    let encoder = JSONEncoder()
    encoder.outputFormatting = .withoutEscapingSlashes
    guard let data = try? encoder.encode(value) else { fail("cannot encode the result") }
    FileHandle.standardOutput.write(data + Data("\n".utf8))
}

let arguments = Array(CommandLine.arguments.dropFirst())
guard let folder = arguments.last, arguments.count > 1 else {
    fail("usage: app-info list <icon dir> | icon <name or path> <icon dir>", 2)
}
try? files.createDirectory(atPath: folder, withIntermediateDirectories: true)

switch (arguments[0], arguments.count) {
case ("list", 2):
    printJSON(installed().map { withIcon($0, in: folder) })
case ("icon", 3):
    guard let app = find(arguments[1]) else { fail("no application named \(arguments[1])") }
    printJSON(withIcon(app, in: folder))
default:
    fail("usage: app-info list <icon dir> | icon <name or path> <icon dir>", 2)
}
