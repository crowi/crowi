import Foundation

/// The caller's own access to a page (`PageSchema.access`): which operations
/// the server would let them perform. Decoded leniently — a missing or
/// malformed block is `nil`, which the screens read as "unknown, let the
/// server answer", never as a denial.
public struct PageCallerAccessLenient: Sendable, Equatable {
    /// `read` / `comment` / `edit` / `manage`, kept as the raw string so a
    /// level this build does not know cannot fail the page decode.
    public let effectiveLevel: String?
    public let editContent: Bool?
    public let addComment: Bool?

    public init(effectiveLevel: String?, editContent: Bool?, addComment: Bool?) {
        self.effectiveLevel = effectiveLevel
        self.editContent = editContent
        self.addComment = addComment
    }

    /// `nil` for anything that is not an object carrying an `operations`
    /// object (the server's `null` — "could not be decided" — included).
    static func decode(_ object: Any?) -> PageCallerAccessLenient? {
        guard let dict = object as? [String: Any], let operations = dict["operations"] as? [String: Any] else { return nil }
        return PageCallerAccessLenient(
            effectiveLevel: dict["effectiveLevel"] as? String,
            editContent: operations["editContent"] as? Bool,
            addComment: operations["addComment"] as? Bool
        )
    }

    public var editGate: PageOperationGate {
        PageOperationGate(isAllowed: editContent ?? true, requiredLevel: "Edit")
    }

    public var commentGate: PageOperationGate {
        PageOperationGate(isAllowed: addComment ?? true, requiredLevel: "Comment")
    }

    public var chip: PageAccessChip? {
        switch effectiveLevel {
        case "read": .readOnly
        case "comment": .commentOnly
        default: nil
        }
    }
}

/// Whether one operation is offered, and what to say when it is not.
/// Presentation hint only: the server decides.
public struct PageOperationGate: Sendable, Equatable {
    public let isAllowed: Bool
    public let requiredLevel: String

    public init(isAllowed: Bool, requiredLevel: String) {
        self.isAllowed = isAllowed
        self.requiredLevel = requiredLevel
    }

    /// The gate for a page whose `access` is unknown: allowed.
    public static func open(requiredLevel: String) -> PageOperationGate {
        PageOperationGate(isAllowed: true, requiredLevel: requiredLevel)
    }

    public var deniedReason: String { "You need \(requiredLevel) permission on this page." }
}

public enum PageAccessChip: Sendable, Equatable {
    case readOnly
    case commentOnly

    public var title: String {
        switch self {
        case .readOnly: "Read only"
        case .commentOnly: "Comment only"
        }
    }
}
