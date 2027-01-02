import Foundation

public enum CollabCloseStep: Sendable, Equatable {
    case wait
    case close
    case writeDraftThenClose
}

/// When a draft of unsent text may be written over or deleted.
public struct CollabDraftPolicy: Sendable, Equatable {
    /// How long closing waits for the last keystrokes to arrive.
    private static let closePatience: Duration = .milliseconds(1500)

    /// The current document wrote a draft on the way out, which its own delivery makes redundant. Any other draft waits
    /// for its owner's choice.
    private var wroteRedundantDraft = false
    private var isDialogPresented = false

    public init() {}

    /// A draft awaiting a choice is not written over.
    public var canWriteDraft: Bool { !isDialogPresented }

    /// Whether the draft is to be deleted now.
    public mutating func note(_ message: CollabEditorMessage) -> Bool {
        switch message {
        case .ready, .diverged, .stopped:
            wroteRedundantDraft = false
        case .sync(synced: true, unsent: false, text: _) where wroteRedundantDraft && !isDialogPresented:
            wroteRedundantDraft = false
            return true
        default:
            break
        }
        return false
    }

    /// A draft was written because the app went to the background or the editor is closing.
    public mutating func noteDraftWritten() {
        wroteRedundantDraft = true
    }

    public mutating func noteDialogPresented() {
        isDialogPresented = true
        wroteRedundantDraft = false
    }

    public mutating func noteDialogResolved() {
        isDialogPresented = false
    }

    public static func closeStep(hasUnsentText: Bool, connection: CollabEditorConnection, waited: Duration) -> CollabCloseStep {
        guard hasUnsentText else { return .close }
        guard connection == .connected, waited < closePatience else { return .writeDraftThenClose }
        return .wait
    }
}
