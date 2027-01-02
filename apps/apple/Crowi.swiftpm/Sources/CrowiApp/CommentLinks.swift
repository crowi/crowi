import CrowiKit
import SwiftUI

extension View {
    /// Opens the links in the comments below this view the way a page body
    /// opens its own (`PageBodyView`).
    func opensCommentLinks(session: WorkspaceSession, onSelectDestination: @escaping (ReadDestination) -> Void) -> some View {
        modifier(CommentLinks(session: session, onSelectDestination: onSelectDestination))
    }
}

private struct CommentLinks: ViewModifier {
    let session: WorkspaceSession
    let onSelectDestination: (ReadDestination) -> Void

    @EnvironmentObject private var settings: AppSettings
    @State private var externalLink: ExternalLink?
    @State private var attachment: PreviewedAttachment?

    func body(content: Content) -> some View {
        content
            .environment(\.openURL, handler.action)
            .linkSheets(session: session, externalLink: $externalLink, attachment: $attachment)
    }

    private var handler: WorkspaceLinkHandler {
        WorkspaceLinkHandler(
            workspaceOrigin: session.context.workspace.workspaceOrigin.baseURL,
            // Only full URLs are links in a comment, so the path that arrives
            // here is always absolute.
            onNavigateToRelativePath: { onSelectDestination(.page(path: $0)) },
            onNavigateToPageId: { onSelectDestination(.pageById($0, accessKey: $1)) },
            onOpenExternalURL: settings.opensLinksInApp ? { externalLink = ExternalLink(url: $0) } : nil,
            onOpenAttachment: { attachment = PreviewedAttachment(id: $0) }
        )
    }
}
