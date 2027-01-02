import SwiftUI

/// Decides what a tapped link does, for every surface that shows wiki text:
/// both page-body renderers and the comments. A link must not behave
/// differently depending on which of them drew it.
public struct WorkspaceLinkHandler {
    private let workspaceOrigin: URL
    private let onNavigateToWikiLink: (String) -> Void
    private let onNavigateToMention: (String) -> Void
    private let onNavigateToRelativePath: (String) -> Void
    private let onNavigateToPageId: ((String, String?) -> Void)?
    private let onNavigateToFragment: ((String) -> Void)?
    private let onOpenExternalURL: ((URL) -> Void)?
    private let onOpenAttachment: ((String) -> Void)?

    public init(
        workspaceOrigin: URL,
        onNavigateToWikiLink: @escaping (String) -> Void = { _ in },
        onNavigateToMention: @escaping (String) -> Void = { _ in },
        onNavigateToRelativePath: @escaping (String) -> Void,
        onNavigateToPageId: ((String, String?) -> Void)? = nil,
        onNavigateToFragment: ((String) -> Void)? = nil,
        onOpenExternalURL: ((URL) -> Void)? = nil,
        onOpenAttachment: ((String) -> Void)? = nil
    ) {
        self.workspaceOrigin = workspaceOrigin
        self.onNavigateToWikiLink = onNavigateToWikiLink
        self.onNavigateToMention = onNavigateToMention
        self.onNavigateToRelativePath = onNavigateToRelativePath
        self.onNavigateToPageId = onNavigateToPageId
        self.onNavigateToFragment = onNavigateToFragment
        self.onOpenExternalURL = onOpenExternalURL
        self.onOpenAttachment = onOpenAttachment
    }

    public var action: OpenURLAction {
        OpenURLAction { handle($0) }
    }

    @discardableResult
    func handle(_ url: URL) -> OpenURLAction.Result {
        switch WikiLinkMentionPreprocessor.classify(url) {
        case .wikiLinkTarget(let target):
            onNavigateToWikiLink(target)
            return .handled
        case .mentionUsername(let username):
            onNavigateToMention(username)
            return .handled
        case .external(let externalURL):
            return open(externalURL)
        }
    }

    private func open(_ url: URL) -> OpenURLAction.Result {
        if let onOpenAttachment, let id = WorkspaceLinkRouter.attachmentId(in: url.absoluteString) {
            onOpenAttachment(id)
            return .handled
        }
        // §6.2 — javascript:/data:/mailto:/crowi-ios:///any other custom
        // scheme: inert, never handed to the system.
        guard SchemeAllowlist.isAllowed(url) else { return .discarded }
        guard url.scheme != nil else { return openRelative(url.relativeString) }
        switch WorkspaceLinkRouter.internalLink(for: url, workspaceOrigin: workspaceOrigin) {
        case .pagePath(let path):
            onNavigateToRelativePath(path)
            return .handled
        case .pageId(let id, let accessKey):
            guard let onNavigateToPageId else { return .systemAction }
            onNavigateToPageId(id, accessKey)
            return .handled
        case nil:
            guard let onOpenExternalURL else { return .systemAction }
            onOpenExternalURL(url)
            return .handled
        }
    }

    private func openRelative(_ raw: String) -> OpenURLAction.Result {
        if raw.hasPrefix("#") {
            guard let onNavigateToFragment else { return .discarded }
            let encoded = String(raw.dropFirst())
            onNavigateToFragment(encoded.removingPercentEncoding ?? encoded)
            return .handled
        }
        // A relative URL is handed on undecoded: it has to be cut at its
        // query and fragment before decoding (WikiPathResolver).
        guard raw.hasPrefix("/") else {
            onNavigateToRelativePath(raw)
            return .handled
        }
        let path = raw.removingPercentEncoding ?? raw
        if case .pageId(let id, _) = WorkspaceLinkRouter.internalLink(forPath: path), let onNavigateToPageId {
            onNavigateToPageId(id, nil)
            return .handled
        }
        onNavigateToRelativePath(path)
        return .handled
    }
}
