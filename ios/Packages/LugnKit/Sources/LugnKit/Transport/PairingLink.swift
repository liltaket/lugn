import Foundation

/// A pairing offer from the control panel: `lugn://pair?server=<origin>&code=XXXX-XXXX`
/// (also the QR code payload). **Untrusted input**: anyone can make a link.
///
/// Parsing only validates. The app must show `host` and ask "Para ihop med
/// <host>?" before calling `/api/v1/pair`, and must never send an existing
/// token to `server`; pairing is unauthenticated and the new token is bound to
/// the server that issued it.
public struct PairingLink: Sendable, Equatable {
    public enum Problem: Error, Sendable, Equatable {
        /// Not a `lugn://pair` link.
        case notAPairingLink
        /// Missing, repeated or unexpected query items.
        case malformedQuery
        case server(ServerAddress.Problem)
        case code
    }

    /// Validated origin (`scheme://host[:port]`).
    public var server: URL
    /// Validated code, as written (case and dash kept; the server normalises).
    public var code: String

    public var host: String { ServerAddress.displayHost(server) }

    public init(server: URL, code: String) {
        self.server = server
        self.code = code
    }

    public static func parse(_ url: URL) -> Result<PairingLink, Problem> {
        guard url.scheme?.lowercased() == "lugn", url.host()?.lowercased() == "pair",
              url.path().isEmpty || url.path() == "/",
              url.user == nil, url.password == nil, url.fragment == nil
        else { return .failure(.notAPairingLink) }
        guard let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems,
              items.count == 2,
              Set(items.map(\.name)) == ["server", "code"],
              let serverText = items.first(where: { $0.name == "server" })?.value,
              let code = items.first(where: { $0.name == "code" })?.value
        else { return .failure(.malformedQuery) }
        guard isValidCode(code) else { return .failure(.code) }
        switch ServerAddress.parse(serverText) {
        case let .success(server): return .success(PairingLink(server: server, code: code))
        case let .failure(problem): return .failure(.server(problem))
        }
    }

    /// Scanned QR text or a pasted link.
    public static func parse(_ text: String) -> Result<PairingLink, Problem> {
        guard let url = URL(string: text.trimmingCharacters(in: .whitespacesAndNewlines)) else { return .failure(.notAPairingLink) }
        return parse(url)
    }

    /// `PairRequest.code` in openapi.v1.yaml: Crockford base32 without I, L, O,
    /// U; two groups of four; dash optional; case-insensitive.
    public static func isValidCode(_ code: String) -> Bool {
        code.wholeMatch(of: /[0-9A-HJKMNP-TV-Za-hjkmnp-tv-z]{4}-?[0-9A-HJKMNP-TV-Za-hjkmnp-tv-z]{4}/) != nil
    }
}

/// The device name sent to `/api/v1/pair` (`PairRequest.name`).
public enum DeviceName {
    /// 1–64 characters, no control or format characters, not just spaces.
    public static func normalized(_ name: String) -> String? {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.count <= 64 else { return nil }
        let forbidden = CharacterSet.controlCharacters.union(CharacterSet(charactersIn: "\u{200B}\u{200C}\u{200D}\u{2060}\u{FEFF}\u{00AD}"))
        let hasFormat = trimmed.unicodeScalars.contains { $0.properties.generalCategory == .format || forbidden.contains($0) }
        return hasFormat ? nil : trimmed
    }

    /// "Lisa" → "Lisas iPhone", "Lars" → "Lars iPhone" (Swedish genitive:
    /// no extra s after s, x or z). Empty owner → "Min iPhone".
    public static func owned(by owner: String, model: String = "iPhone") -> String {
        let name = owner.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty else { return "Min \(model)" }
        let genitive = ["s", "x", "z"].contains(name.suffix(1).lowercased()) ? name : name + "s"
        return String("\(genitive) \(model)".prefix(64))
    }

    /// The name to prefill. iOS 16+ reports a generic "iPhone" without a
    /// special entitlement, so a generic device name is replaced by the
    /// owner-based pattern.
    public static func suggestion(deviceName: String, model: String, remembered: String?, owner: String?) -> String {
        if let remembered, let name = normalized(remembered) { return name }
        let generic = ["iphone", "ipad", "ipod touch", model.lowercased()]
        if let name = normalized(deviceName), !generic.contains(name.lowercased()) { return name }
        return owned(by: owner ?? "", model: model)
    }
}
