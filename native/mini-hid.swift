// mini-hid: owns the Stream Deck (Mini or Neo) and supervises the Node host.
//
// Usage: mini-hid <node> <host.mjs>
//
// It opens the deck in exclusive mode (the only mode where macOS delivers key
// presses here), starts the host as a child process and relays JSON lines:
//   to host (child stdin):    {"type":"connected"|"disconnected"|"key"|"touch", ...}
//   from host (child stdout): {"type":"image","key":0,"bmp":"<base64>"} | {"type":"brightness","percent":80}
//     Neo only: "png" instead of "bmp", {"type":"screen","png":"<base64>"}, {"type":"touchColor","index":0,"rgb":[r,g,b]}
// Being the process launchd starts, it is also the "responsible process" for
// macOS permissions: a permission granted to this binary covers the host and
// every action script it runs. That is why this file should rarely change.

import CoreGraphics
import Foundation
import ImageIO
import IOKit.hid

setvbuf(stdout, nil, _IOLBF, 0)

func log(_ message: String) {
    FileHandle.standardError.write("[mini-hid] \(message)\n".data(using: .utf8)!)
}

guard CommandLine.arguments.count >= 3 else {
    log("usage: mini-hid <node> <host.mjs> [args...]")
    exit(2)
}
let childExecutable = CommandLine.arguments[1]
let childArguments = Array(CommandLine.arguments.dropFirst(2))

struct Model {
    let id: String
    let keyCount: Int
    let touchCount: Int
    /// Position of the first key in an input report, report ID included.
    let inputOffset: Int
}
let mini = Model(id: "mini", keyCount: 6, touchCount: 0, inputOffset: 1)
let neo = Model(id: "neo", keyCount: 8, touchCount: 2, inputOffset: 4)
let modelsByProductID: [Int: Model] = [
    0x0063: mini,
    0x0090: mini, // 2022 revision
    0x00b3: mini, // Discord edition
    0x009a: neo,
]

var activeDevice: IOHIDDevice? = nil
var activeModel = mini
/// Keys, then touch keys.
var keyStates: [Bool] = []
var deviceInfo: [String: Any] = [:]

// MARK: - Child process

var child: Process? = nil
var childInput: FileHandle? = nil
var shuttingDown = false

func sendToChild(_ object: [String: Any]) {
    guard let input = childInput,
          let data = try? JSONSerialization.data(withJSONObject: object) else { return }
    var line = data
    line.append(0x0A)
    // A host that just died closes the pipe: ignore the write error, it restarts.
    do { try input.write(contentsOf: line) } catch {}
}

func handleChildLine(_ line: String) {
    guard let data = line.data(using: .utf8),
          let message = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          let type = message["type"] as? String else { return }
    DispatchQueue.main.async {
        guard let device = activeDevice else { return }
        switch type {
        case "image":
            guard let key = message["key"] as? Int, key >= 0, key < activeModel.keyCount else { return }
            if activeModel.id == "neo" {
                if let jpeg = neoJpeg(message) { sendNeoImage(device, command: 0x07, key: key, jpeg: jpeg) }
            } else if let b64 = message["bmp"] as? String, let bmp = Data(base64Encoded: b64) {
                sendMiniKeyImage(device, key: key, bmp: bmp)
            }
        case "screen":
            if activeModel.id == "neo", let jpeg = neoJpeg(message) {
                sendNeoImage(device, command: 0x0b, key: 0, jpeg: jpeg)
            }
        case "touchColor":
            if let index = message["index"] as? Int, index >= 0, index < activeModel.touchCount,
               let rgb = message["rgb"] as? [Int], rgb.count == 3 {
                sendTouchColor(device, index: index, rgb: rgb)
            }
        case "brightness":
            if let percent = message["percent"] as? Int {
                sendBrightness(device, percent: percent)
            }
        default:
            break
        }
    }
}

func startChild() {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: childExecutable)
    process.arguments = childArguments
    let inPipe = Pipe()
    let outPipe = Pipe()
    process.standardInput = inPipe
    process.standardOutput = outPipe
    process.standardError = FileHandle.standardError

    var buffer = Data()
    outPipe.fileHandleForReading.readabilityHandler = { handle in
        let chunk = handle.availableData
        if chunk.isEmpty {
            handle.readabilityHandler = nil
            return
        }
        buffer.append(chunk)
        while let newline = buffer.firstIndex(of: 0x0A) {
            let lineData = buffer[buffer.startIndex..<newline]
            buffer.removeSubrange(buffer.startIndex...newline)
            if let line = String(data: lineData, encoding: .utf8) { handleChildLine(line) }
        }
    }

    process.terminationHandler = { proc in
        DispatchQueue.main.async {
            childInput = nil
            log("host exited (status \(proc.terminationStatus))")
            if !shuttingDown {
                DispatchQueue.main.asyncAfter(deadline: .now() + 2) { startChild() }
            }
        }
    }

    do {
        try process.run()
    } catch {
        log("cannot start host: \(error)")
        DispatchQueue.main.asyncAfter(deadline: .now() + 5) { startChild() }
        return
    }
    child = process
    childInput = inPipe.fileHandleForWriting
    log("host started (pid \(process.processIdentifier))")
    if activeDevice != nil { sendToChild(deviceInfo) }
}

// MARK: - Device protocol (Stream Deck Mini, 80x80 BMP keys)

func sendMiniKeyImage(_ device: IOHIDDevice, key: Int, bmp: Data) {
    let reportLength = 1024
    let headerLength = 16
    let payloadLength = reportLength - headerLength
    var remaining = bmp.count
    var page = 0
    var offset = 0
    var packet = [UInt8](repeating: 0, count: reportLength)
    while remaining > 0 {
        let chunk = min(remaining, payloadLength)
        for i in 0..<reportLength { packet[i] = 0 }
        packet[0] = 0x02
        packet[1] = 0x01
        packet[2] = UInt8(page & 0xff)
        packet[4] = chunk == remaining ? 1 : 0
        packet[5] = UInt8(key + 1)
        bmp.copyBytes(to: &packet[headerLength], from: offset..<(offset + chunk))
        let result = IOHIDDeviceSetReport(device, kIOHIDReportTypeOutput, 0x02, packet, reportLength)
        if result != kIOReturnSuccess {
            log(String(format: "setImage key %d failed: 0x%08x", key, result))
            return
        }
        offset += chunk
        remaining -= chunk
        page += 1
    }
}

func sendBrightness(_ device: IOHIDDevice, percent: Int) {
    if activeModel.id == "neo" {
        sendNeoFeature(device, [0x03, 0x08, UInt8(max(0, min(100, percent)))])
        return
    }
    var report = [UInt8](repeating: 0, count: 17)
    report[0] = 0x05
    report[1] = 0x55
    report[2] = 0xAA
    report[3] = 0xD1
    report[4] = 0x01
    report[5] = UInt8(max(0, min(100, percent)))
    _ = IOHIDDeviceSetReport(device, kIOHIDReportTypeFeature, 0x05, report, report.count)
}

/// The Neo expects its images rotated by 180 degrees.
func neoJpeg(_ message: [String: Any]) -> Data? {
    guard let b64 = message["png"] as? String, let png = Data(base64Encoded: b64),
          let source = CGImageSourceCreateWithData(png as CFData, nil),
          let image = CGImageSourceCreateImageAtIndex(source, 0, nil),
          let context = CGContext(
              data: nil, width: image.width, height: image.height, bitsPerComponent: 8, bytesPerRow: 0,
              space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)
    else { return nil }
    context.translateBy(x: CGFloat(image.width), y: CGFloat(image.height))
    context.rotate(by: .pi)
    context.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
    let out = NSMutableData()
    guard let rotated = context.makeImage(),
          let destination = CGImageDestinationCreateWithData(out, "public.jpeg" as CFString, 1, nil) else { return nil }
    CGImageDestinationAddImage(destination, rotated, [kCGImageDestinationLossyCompressionQuality: 0.92] as CFDictionary)
    return CGImageDestinationFinalize(destination) ? out as Data : nil
}

/// command: 0x07 for a key, 0x0b for the info screen.
func sendNeoImage(_ device: IOHIDDevice, command: UInt8, key: Int, jpeg: Data) {
    let reportLength = 1024
    let headerLength = 8
    let bytes = [UInt8](jpeg)
    var offset = 0
    var page = 0
    while offset < bytes.count {
        let chunk = min(bytes.count - offset, reportLength - headerLength)
        var packet: [UInt8] = [
            0x02, command, UInt8(key), offset + chunk == bytes.count ? 1 : 0,
            UInt8(chunk & 0xff), UInt8(chunk >> 8), UInt8(page & 0xff), UInt8(page >> 8),
        ]
        packet += bytes[offset..<(offset + chunk)]
        packet += [UInt8](repeating: 0, count: reportLength - packet.count)
        let result = IOHIDDeviceSetReport(device, kIOHIDReportTypeOutput, 0x02, packet, reportLength)
        if result != kIOReturnSuccess {
            log(String(format: "neo image command 0x%02x key %d failed: 0x%08x", Int(command), key, result))
            return
        }
        offset += chunk
        page += 1
    }
}

func sendTouchColor(_ device: IOHIDDevice, index: Int, rgb: [Int]) {
    let color = rgb.map { UInt8(max(0, min(255, $0))) }
    sendNeoFeature(device, [0x03, 0x06, UInt8(activeModel.keyCount + index)] + color)
}

func sendNeoFeature(_ device: IOHIDDevice, _ bytes: [UInt8]) {
    let report = bytes + [UInt8](repeating: 0, count: 32 - bytes.count)
    let result = IOHIDDeviceSetReport(device, kIOHIDReportTypeFeature, CFIndex(report[0]), report, report.count)
    if result != kIOReturnSuccess {
        log(String(format: "neo feature 0x%02x failed: 0x%08x", Int(bytes[1]), result))
    }
}

// MARK: - HID manager

let manager = IOHIDManagerCreate(kCFAllocatorDefault, IOOptionBits(kIOHIDOptionsTypeNone))
let matches: [[String: Any]] = modelsByProductID.keys.map {
    [kIOHIDVendorIDKey as String: 0x0fd9, kIOHIDProductIDKey as String: $0]
}
IOHIDManagerSetDeviceMatchingMultiple(manager, matches as CFArray)
IOHIDManagerScheduleWithRunLoop(manager, CFRunLoopGetMain(), CFRunLoopMode.defaultMode.rawValue)

IOHIDManagerRegisterDeviceMatchingCallback(manager, { _, _, _, device in
    let productID = IOHIDDeviceGetProperty(device, kIOHIDProductIDKey as CFString) as? Int ?? 0
    activeDevice = device
    activeModel = modelsByProductID[productID] ?? mini
    keyStates = [Bool](repeating: false, count: activeModel.keyCount + activeModel.touchCount)
    let serial = IOHIDDeviceGetProperty(device, kIOHIDSerialNumberKey as CFString) as? String ?? ""
    let product = IOHIDDeviceGetProperty(device, kIOHIDProductKey as CFString) as? String ?? "Stream Deck Mini"
    deviceInfo = ["type": "connected", "model": activeModel.id, "product": product, "serial": serial]
    log("device connected: \(product) \(serial)")
    sendToChild(deviceInfo)
}, nil)

IOHIDManagerRegisterDeviceRemovalCallback(manager, { _, _, _, device in
    if activeDevice === device { activeDevice = nil }
    log("device disconnected")
    sendToChild(["type": "disconnected"])
}, nil)

IOHIDManagerRegisterInputReportCallback(manager, { _, result, _, _, reportID, report, length in
    guard result == kIOReturnSuccess, reportID == 1, length >= activeModel.inputOffset + keyStates.count else { return }
    let bytes = UnsafeBufferPointer(start: report, count: length)
    for k in 0..<keyStates.count {
        let down = bytes[activeModel.inputOffset + k] != 0
        if down != keyStates[k] {
            keyStates[k] = down
            if k < activeModel.keyCount {
                sendToChild(["type": "key", "key": k, "pressed": down])
            } else {
                sendToChild(["type": "touch", "index": k - activeModel.keyCount, "pressed": down])
            }
        }
    }
}, nil)

// Exclusive mode fails while another app (the Stream Deck app) holds the device.
var openResult = IOHIDManagerOpen(manager, IOOptionBits(kIOHIDOptionsTypeSeizeDevice))
if openResult != kIOReturnSuccess {
    log(String(format: "exclusive open failed (0x%08x): is the Stream Deck app running? Falling back to shared mode, key presses may not arrive.", openResult))
    openResult = IOHIDManagerOpen(manager, IOOptionBits(kIOHIDOptionsTypeNone))
}

// MARK: - Signals and run loop

signal(SIGTERM, SIG_IGN)
signal(SIGINT, SIG_IGN)
signal(SIGPIPE, SIG_IGN)
var signalSources: [DispatchSourceSignal] = []
for sig in [SIGTERM, SIGINT] {
    let source = DispatchSource.makeSignalSource(signal: sig, queue: .main)
    source.setEventHandler {
        shuttingDown = true
        child?.terminate()
        IOHIDManagerClose(manager, IOOptionBits(kIOHIDOptionsTypeNone))
        exit(0)
    }
    source.resume()
    signalSources.append(source)
}

startChild()
CFRunLoopRun()
