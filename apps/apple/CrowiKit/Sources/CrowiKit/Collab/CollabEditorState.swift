import Foundation

public enum CollabCredentialFailure: Sendable, Equatable {
    case unauthorized
    case insufficientScope

    public var message: String {
        switch self {
        case .unauthorized: "You need to sign in again."
        case .insufficientScope: "This sign-in doesn't allow editing. Sign in again."
        }
    }
}

public enum CollabEditorNotice: Sendable, Equatable {
    case diverged
    case stopped
    case pageGone
    case signInRequired
    case restarted
    case unsentOnClose

    public var message: String {
        switch self {
        case .diverged: "The server rebuilt this page while you were away. Copy the text you hadn't sent."
        case .stopped: "You can no longer edit this page. Copy your text if you need it."
        case .pageGone: "This page is no longer available for editing. Copy your text if you need it."
        case .signInRequired: "You need to sign in again to keep editing. Copy your text if you need it."
        case .restarted: "The editor restarted. Copy the text that hadn't been sent."
        case .unsentOnClose: "Some of your text didn't reach the server. Copy it if you need it."
        }
    }
}

public enum CollabStatusLine: Sendable, Equatable {
    case connecting
    case offlineKeepingText
    case readOnly
    case stopped
    case live

    public var text: String {
        switch self {
        case .connecting: "Connecting…"
        case .offlineKeepingText: "Offline — text kept on this device"
        case .readOnly: "Read only"
        case .stopped: "Editing stopped"
        case .live: "Live"
        }
    }
}

/// What the editor screen shows, folded from the script's messages and the token replies.
public struct CollabEditorState: Sendable, Equatable {
    public private(set) var isReady = false
    public private(set) var isSynced = false
    public private(set) var connection: CollabEditorConnection = .connecting
    /// Some of this person's text is not known to have reached the server.
    public private(set) var hasUnsentText = false
    /// The whole body while `hasUnsentText`, and from the moment editing stopped.
    public private(set) var unsentText: String?
    public private(set) var isReplacing = false
    public private(set) var isStopped = false
    public private(set) var credentialFailure: CollabCredentialFailure?
    public private(set) var peers: [CollabPeer] = []
    public private(set) var notice: CollabEditorNotice?
    /// What a notice offers for copying. Kept apart from `unsentText`, which the next document's first sync clears.
    public private(set) var copyableText: String?
    public private(set) var lastError: String?

    private var scriptReadonly = false
    private var tokenReadonly = false

    public init() {}

    public var isReadonly: Bool { scriptReadonly || tokenReadonly || isStopped }

    public var canSave: Bool { isReady && isSynced && !isReadonly && !isReplacing && !isStopped }

    /// The plain editor writes with `PUT /pages`, which someone who may not edit here must not be sent to.
    public var canOfferPlainEditor: Bool { !isReadonly && !isStopped && credentialFailure == nil }

    public var statusLine: CollabStatusLine {
        if isStopped { return .stopped }
        if !isSynced && hasUnsentText { return .offlineKeepingText }
        if !isSynced || isReplacing { return .connecting }
        return isReadonly ? .readOnly : .live
    }

    public func visiblePeers(limit: Int) -> (shown: [CollabPeer], overflow: Int) {
        let shown = Array(peers.prefix(max(limit, 0)))
        return (shown, peers.count - shown.count)
    }

    /// `nil` is a server that has never answered: collaboration is tried, and its own failure screen offers the way out.
    public static func supportsCollab(capabilities: [String]?) -> Bool {
        capabilities?.contains("collab") ?? true
    }

    public mutating func apply(_ message: CollabEditorMessage) {
        switch message {
        case .loaded, .pageChanged:
            break
        case .ready:
            isReady = true
        case .status(let status):
            connection = status
        case .sync(let synced, let unsent, let text):
            isSynced = synced
            hasUnsentText = unsent
            if !isStopped {
                unsentText = unsent ? text : nil
            }
        case .readonly(let readonly, let replacing):
            scriptReadonly = readonly
            isReplacing = replacing
        case .peers(let next):
            peers = next
        case .diverged(let text):
            guard !text.isEmpty else { return }
            copyableText = text
            notice = .diverged
        case .stopped(let reason, let text, _):
            isStopped = true
            unsentText = text
            copyableText = text.isEmpty ? nil : text
            switch reason {
            case .revoked: notice = .stopped
            case .gone: notice = .pageGone
            case .unauthorized, .forbidden: notice = .signInRequired
            }
        case .error(let message):
            lastError = message
        }
    }

    public mutating func tokenReplied(readonly: Bool) {
        tokenReadonly = readonly
        credentialFailure = nil
    }

    public mutating func credentialFailed(_ failure: CollabCredentialFailure) {
        credentialFailure = failure
    }

    public mutating func recordError(_ message: String) {
        lastError = message
    }

    /// The page can no longer be read: nothing that arrives later makes it editable again. The notice waits for the
    /// script's `stopped`, which brings the body to copy.
    public mutating func markPageGone() {
        isStopped = true
    }

    /// For when no `stopped` is coming: there is no session to answer.
    public mutating func announcePageGone() {
        notice = .pageGone
        copyableText = unsentText ?? copyableText
    }

    public mutating func dismissNotice() {
        notice = nil
    }

    /// The web view's process died and the script is being loaded again.
    public mutating func noteRestart() {
        if !isStopped, hasUnsentText, let unsentText {
            copyableText = unsentText
            notice = .restarted
        }
        isReady = false
        isSynced = false
        connection = .connecting
        hasUnsentText = false
        isReplacing = false
        scriptReadonly = false
        tokenReadonly = false
        peers = []
    }
}
