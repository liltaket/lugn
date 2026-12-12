import Foundation

/// One dispatched server-sent event.
public struct SSEMessage: Sendable, Equatable {
    public var event: String
    public var data: String
    /// The last event id seen on the stream (persists across events, per spec).
    public var lastEventID: String?
    public var retry: Int?
}

/// Incremental parser for `text/event-stream` (WHATWG HTML §9.2), fed one
/// line at a time without its terminator.
public struct SSEParser: Sendable {
    private var event = ""
    private var dataLines: [String] = []
    private var retry: Int?
    public private(set) var lastEventID: String?
    /// The server's reconnection time in milliseconds. Set as soon as a
    /// `retry:` line is parsed, also in a block without data (the spec's
    /// "reconnection time"; a server usually sends it alone, first).
    public private(set) var reconnectionTime: Int?

    public init(lastEventID: String? = nil) {
        self.lastEventID = lastEventID
    }

    /// Returns a message when `line` is the blank line that ends one.
    public mutating func feed(_ line: String) -> SSEMessage? {
        if line.isEmpty { return dispatch() }
        if line.hasPrefix(":") { return nil }
        let field: Substring
        var value: Substring
        if let colon = line.firstIndex(of: ":") {
            field = line[..<colon]
            value = line[line.index(after: colon)...]
            if value.hasPrefix(" ") { value = value.dropFirst() }
        } else {
            field = Substring(line)
            value = ""
        }
        switch field {
        case "event": event = String(value)
        case "data": dataLines.append(String(value))
        case "id": if !value.contains("\0") { lastEventID = String(value) }
        case "retry":
            // Only ASCII digits count; anything else is ignored (spec).
            if !value.isEmpty, value.allSatisfy({ $0.isASCII && $0.isNumber }), let milliseconds = Int(value) {
                retry = milliseconds
                reconnectionTime = milliseconds
            }
        default: break
        }
        return nil
    }

    private mutating func dispatch() -> SSEMessage? {
        defer {
            event = ""
            dataLines = []
            retry = nil
        }
        guard !dataLines.isEmpty else { return nil }
        return SSEMessage(
            event: event.isEmpty ? "message" : event,
            data: dataLines.joined(separator: "\n"),
            lastEventID: lastEventID,
            retry: retry
        )
    }
}

/// Splits a byte stream into lines on LF, CRLF or CR.
public struct SSELineSplitter: Sendable {
    private var buffer: [UInt8] = []
    private var lastWasCR = false

    public init() {}

    /// Feeds one byte; returns a completed line, if any.
    public mutating func feed(_ byte: UInt8) -> String? {
        switch byte {
        case 0x0A:
            if lastWasCR {
                lastWasCR = false
                return nil
            }
            return flush()
        case 0x0D:
            lastWasCR = true
            return flush()
        default:
            lastWasCR = false
            buffer.append(byte)
            return nil
        }
    }

    private mutating func flush() -> String {
        defer { buffer.removeAll(keepingCapacity: true) }
        return String(decoding: buffer, as: UTF8.self)
    }

    /// Splits a complete text into lines (tests, fixtures).
    public static func lines(of text: String) -> [String] {
        var splitter = SSELineSplitter()
        var lines: [String] = []
        for byte in text.utf8 {
            if let line = splitter.feed(byte) { lines.append(line) }
        }
        return lines
    }
}

extension RoomEvent {
    /// Decodes a contract event. Unknown event names return `nil` (ignored).
    public static func decode(_ message: SSEMessage) throws -> RoomEvent? {
        let data = Data(message.data.utf8)
        let decoder = JSONDecoder.lugn()
        switch message.event {
        case "snapshot": return .snapshot(try decoder.decode(StateView.self, from: data))
        case "patch": return .patch(try decoder.decode(StatePatch.self, from: data))
        case "heartbeat": return .heartbeat(try decoder.decode(Heartbeat.self, from: data))
        default: return nil
        }
    }
}
