import Foundation

/// What `window.crowiEditor.save()` resolved to.
public enum CollabSaveOutcome: Sendable, Equatable {
    case saved(revisionId: String?)
    case notReady
    case busy
    case timeout
    case readonly
    case conflict
    case pageUnavailable
    case failed(message: String)

    private static let fallbackMessage = "Couldn't save."

    public static func decode(_ value: Any?) -> CollabSaveOutcome {
        guard let result = value as? [String: Any], let ok = CollabWire.bool(result["ok"]) else {
            return .failed(message: fallbackMessage)
        }
        if ok { return .saved(revisionId: result["revisionId"] as? String) }
        switch result["code"] as? String {
        case "NOT_READY": return .notReady
        case "BUSY": return .busy
        case "TIMEOUT": return .timeout
        case "READONLY": return .readonly
        case "CONFLICT": return .conflict
        case "PAGE_NOT_FOUND", "USER_NOT_FOUND": return .pageUnavailable
        default: return .failed(message: result["message"] as? String ?? fallbackMessage)
        }
    }

    /// What the reader is told; `nil` for a successful save.
    public var message: String? {
        switch self {
        case .saved: nil
        case .notReady: "Not connected yet. Your text is still in the editor."
        case .busy: "A save is already in progress."
        case .timeout: "The server didn't answer in time. Try again."
        case .readonly: "You can no longer edit this page. Copy your text if you need it."
        case .conflict: "The page was changed outside this session. Copy your text and reopen the page."
        case .pageUnavailable: "This page is no longer available for editing."
        case .failed(let message): message
        }
    }
}
