import Foundation

/// Validates a server base URL, typed by the user or taken from a pairing link.
///
/// Policy (LAN prototype, same in Debug and Release):
/// - `https://` to any host.
/// - `http://` only to loopback and local-network hosts: `localhost`,
///   127.0.0.0/8, ::1, RFC 1918 (10/8, 172.16/12, 192.168/16), link-local
///   (169.254/16, fe80::/10), `*.local` and single-label names. This matches
///   what `NSAllowsLocalNetworking` lets through ATS.
/// - Anything else is rejected before a request is made.
///
/// The base URL is an origin: scheme, host and optional port. The API lives
/// at `/api/v1` under it, so a path, query, fragment or user info is refused.
public enum ServerAddress {
    public enum Problem: Error, Sendable, Equatable {
        case empty
        case malformed
        /// Not http(s).
        case unsupportedScheme
        /// `http://` to a host outside the local network.
        case insecureHTTP
        /// Path, query, fragment or user info present.
        case unexpectedComponents
    }

    public static let placeholder = "http://lugn.local:8789"

    /// Parses and normalises a base URL to `scheme://host[:port]`.
    public static func parse(_ text: String) -> Result<URL, Problem> {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return .failure(.empty) }
        guard var components = URLComponents(string: trimmed), let scheme = components.scheme?.lowercased(),
              let host = components.host, !host.isEmpty
        else { return .failure(.malformed) }
        guard components.user == nil, components.password == nil, components.query == nil, components.fragment == nil,
              components.path.isEmpty || components.path == "/"
        else { return .failure(.unexpectedComponents) }
        switch scheme {
        case "https":
            break
        case "http":
            guard isLocalNetwork(host) else { return .failure(.insecureHTTP) }
        default:
            return .failure(.unsupportedScheme)
        }
        components.scheme = scheme
        components.host = host.lowercased()
        components.path = ""
        guard let url = components.url else { return .failure(.malformed) }
        return .success(url)
    }

    /// Host shown to the user ("192.168.1.20:8789", "lugn.local").
    public static func displayHost(_ url: URL) -> String {
        guard let host = url.host() else { return url.absoluteString }
        let shown = host.contains(":") ? "[\(host)]" : host
        return url.port.map { "\(shown):\($0)" } ?? shown
    }

    /// Loopback or local network, as described above.
    public static func isLocalNetwork(_ rawHost: String) -> Bool {
        let host = rawHost.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
        if host == "localhost" || host.hasSuffix(".local") { return true }
        if let octets = ipv4(host) {
            switch (octets[0], octets[1]) {
            case (127, _), (10, _), (192, 168), (169, 254): return true
            case (172, 16...31): return true
            default: return false
            }
        }
        if host.contains(":") {
            // IPv6 literal: loopback or link-local only.
            return host == "::1" || host.hasPrefix("fe8") || host.hasPrefix("fe9") || host.hasPrefix("fea") || host.hasPrefix("feb")
        }
        // A single-label name ("roomhost"). Anything with a dot that is not an
        // IPv4 literal or `.local` is a public-looking name.
        return !host.contains(".") && host.allSatisfy { $0.isLetter || $0.isNumber || $0 == "-" }
    }

    /// A Tailscale MagicDNS name.
    public static func isTailscale(_ host: String?) -> Bool {
        host?.lowercased().hasSuffix(".ts.net") ?? false
    }

    private static func ipv4(_ host: String) -> [Int]? {
        let parts = host.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 4 else { return nil }
        let octets = parts.compactMap { part -> Int? in
            guard !part.isEmpty, part.count <= 3, part.allSatisfy(\.isASCII), let value = Int(part), value <= 255 else { return nil }
            return value
        }
        return octets.count == 4 ? octets : nil
    }
}
