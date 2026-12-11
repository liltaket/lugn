import Foundation
import Security
import Synchronization

/// A paired device's credentials. The token is shown once by the server and
/// lives only in the Keychain.
public struct DeviceCredentials: Codable, Sendable, Equatable {
    public var baseURL: URL
    public var deviceId: DeviceID
    public var token: String

    public init(baseURL: URL, deviceId: DeviceID, token: String) {
        self.baseURL = baseURL
        self.deviceId = deviceId
        self.token = token
    }
}

public protocol CredentialStore: Sendable {
    func load() -> DeviceCredentials?
    func save(_ credentials: DeviceCredentials) throws
    func delete()
}

public struct KeychainError: Error, Sendable, Equatable {
    public var status: OSStatus
}

/// Generic-password Keychain item, this device only, readable after first unlock
/// (so a background wake can still send observations later).
public struct KeychainCredentialStore: CredentialStore {
    public let service: String
    public let account: String

    public init(service: String = "se.lugn.app.device", account: String = "paired-server") {
        self.service = service
        self.account = account
    }

    private var query: [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
    }

    public func load() -> DeviceCredentials? {
        var query = self.query
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess, let data = item as? Data else { return nil }
        return try? JSONDecoder().decode(DeviceCredentials.self, from: data)
    }

    public func save(_ credentials: DeviceCredentials) throws {
        let data = try JSONEncoder().encode(credentials)
        delete()
        var attributes = query
        attributes[kSecValueData as String] = data
        attributes[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let status = SecItemAdd(attributes as CFDictionary, nil)
        guard status == errSecSuccess else { throw KeychainError(status: status) }
    }

    public func delete() {
        SecItemDelete(query as CFDictionary)
    }
}

/// For tests and previews.
public final class InMemoryCredentialStore: CredentialStore {
    private let storage: Mutex<DeviceCredentials?>

    public init(_ credentials: DeviceCredentials? = nil) {
        storage = Mutex(credentials)
    }

    public func load() -> DeviceCredentials? { storage.withLock { $0 } }
    public func save(_ credentials: DeviceCredentials) throws { storage.withLock { $0 = credentials } }
    public func delete() { storage.withLock { $0 = nil } }
}
