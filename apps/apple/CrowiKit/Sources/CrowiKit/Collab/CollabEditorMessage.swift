import Foundation

/// The types of a value that came over the web view bridge. `NSNumber` casts freely between numbers and booleans, so
/// each is told apart by its Core Foundation type.
enum CollabWire {
    static func bool(_ value: Any?) -> Bool? {
        guard let number = value as? NSNumber, CFGetTypeID(number) == CFBooleanGetTypeID() else { return nil }
        return number.boolValue
    }

    static func int(_ value: Any?) -> Int? {
        guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else { return nil }
        return number.intValue
    }
}

public enum CollabEditorConnection: String, Sendable, Equatable {
    case connecting
    case connected
    case disconnected
}

public struct CollabPeer: Sendable, Equatable, Identifiable {
    /// The awareness client id.
    public let id: Int
    public let userId: String
    public let username: String
    public let name: String
    public let image: String?
    public let color: String

    public init(id: Int, userId: String, username: String, name: String, image: String?, color: String) {
        self.id = id
        self.userId = userId
        self.username = username
        self.name = name
        self.image = image
        self.color = color
    }

    static func decode(_ value: Any) -> CollabPeer? {
        guard let object = value as? [String: Any],
            let id = CollabWire.int(object["clientId"]),
            let userId = object["id"] as? String,
            let username = object["username"] as? String,
            let name = object["name"] as? String,
            let color = object["color"] as? String
        else {
            return nil
        }
        return CollabPeer(id: id, userId: userId, username: username, name: name, image: object["image"] as? String, color: color)
    }
}

/// What the editor script posts to the app (`packages/web/ios-editor/native.ts`). `token` is the one request that
/// expects a reply, and is answered before decoding.
public enum CollabEditorMessage: Sendable, Equatable {
    public enum StopReason: String, Sendable, Equatable {
        case revoked
        case gone
        case unauthorized
        case forbidden
    }

    case loaded
    case ready(length: Int?)
    case status(CollabEditorConnection)
    case sync(synced: Bool, unsent: Bool, text: String?)
    case readonly(readonly: Bool, replacing: Bool)
    case peers([CollabPeer])
    case diverged(text: String)
    case stopped(reason: StopReason, text: String, keep: Bool)
    case pageChanged(reason: String)
    case error(message: String)

    /// `nil` for a type this build doesn't know and for a payload of the wrong shape.
    public static func decode(_ body: [String: Any]) -> CollabEditorMessage? {
        switch body["type"] as? String {
        case "loaded":
            return .loaded
        case "ready":
            return .ready(length: CollabWire.int(body["length"]))
        case "status":
            guard let status = (body["status"] as? String).flatMap(CollabEditorConnection.init(rawValue:)) else { return nil }
            return .status(status)
        case "sync":
            guard let synced = CollabWire.bool(body["synced"]), let unsent = CollabWire.bool(body["unsent"]) else { return nil }
            guard unsent else { return .sync(synced: synced, unsent: false, text: nil) }
            guard let text = body["text"] as? String else { return nil }
            return .sync(synced: synced, unsent: true, text: text)
        case "readonly":
            guard let readonly = CollabWire.bool(body["readonly"]), let replacing = CollabWire.bool(body["replacing"]) else { return nil }
            return .readonly(readonly: readonly, replacing: replacing)
        case "peers":
            guard let peers = body["peers"] as? [Any] else { return nil }
            return .peers(peers.compactMap(CollabPeer.decode))
        case "diverged":
            guard let text = body["text"] as? String else { return nil }
            return .diverged(text: text)
        case "stopped":
            guard let reason = (body["reason"] as? String).flatMap(StopReason.init(rawValue:)),
                let text = body["text"] as? String,
                let keep = CollabWire.bool(body["keep"])
            else {
                return nil
            }
            return .stopped(reason: reason, text: text, keep: keep)
        case "page-changed":
            guard let reason = body["reason"] as? String else { return nil }
            return .pageChanged(reason: reason)
        case "error":
            guard let message = body["message"] as? String else { return nil }
            return .error(message: message)
        default:
            return nil
        }
    }
}
