import CrowiKit
import SwiftUI

/// The landing for a link that names a page by ID rather than by path —
/// which is what crowi's "copy link" hands out, so it is the shape most
/// links pasted between pages have.
///
/// Resolved with the ordinary by-id read (`GET /pages?page_id=`), NOT the
/// `POST /pages/link-access` the web's id landing uses. That endpoint also
/// admits a first-time visitor into a `GRANT_RESTRICTED` page's
/// `grantedUsers`, and the server confines that power to web sessions
/// (`authContext.kind === 'web'`) — this app signs in as an OAuth client,
/// so it is refused with a 403 no matter what scopes it holds. Reading a
/// page the user already has access to needs none of that.
///
/// What the app therefore cannot do is claim a share for the first time.
/// That is exactly what the browser is offered for when the read fails:
/// following the same link there runs the claim and, from then on, the page
/// opens here like any other.
///
/// The reader appears in THIS screen's place once the path is known, rather
/// than being pushed on top of it — the id is an address for the page, not a
/// step on the way to it, and back should return to whatever linked here
/// (the web replaces the history entry for the same reason).
struct SharedPageLinkView: View {
    let session: WorkspaceSession
    let pageId: String
    /// The join link's `?access=` value. Never sent to the API (the app
    /// cannot join a share); it only rides on the Safari URL.
    var accessKey: String?
    let onSelectDestination: (ReadDestination) -> Void

    @Environment(\.openURL) private var openURL
    @State private var path: String?
    @State private var obstacle: Obstacle?

    /// Why there is no page to show.
    private enum Obstacle {
        case notGranted
        case missing
        case failed(DisplayableFailure)
    }

    private var hasFailed: Bool {
        if case .failed = obstacle { return true }
        return false
    }

    var body: some View {
        Group {
            if let path {
                PageReaderView(session: session, path: path, onSelectDestination: onSelectDestination)
            } else {
                switch obstacle {
                case .notGranted:
                    PageUnavailableView(browserURL: browserURL)
                case .missing:
                    notice {
                        Text("That page doesn't exist, or it hasn't been shared with you yet.")
                            .font(CrowiTypography.rowMeta)
                            .foregroundStyle(CrowiTheme.mutedForeground)
                    }
                case .failed(let failure):
                    notice {
                        LoadFailureRowContent(title: "Couldn't open that link.", failure: failure) { await resolve() }
                    }
                case nil:
                    ProgressView()
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .background(CrowiTheme.background)
                }
            }
        }
        .task(id: pageId) { await resolve() }
        .retryingFailedLoad(hasFailed) { await resolve() }
    }

    private func notice(@ViewBuilder content: () -> some View) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: CrowiMetrics.sectionHeaderTopPadding) {
                CrowiCard {
                    CrowiRow(showsChevron: false, content: content)
                }
                Button("Open in Safari") { openURL(browserURL) }
                    .font(CrowiTypography.sectionAction)
                    .foregroundStyle(CrowiTheme.primary)
                    .frame(maxWidth: .infinity, minHeight: CrowiMetrics.minimumTapTarget)
            }
            .padding(.top, CrowiMetrics.sectionHeaderTopPadding)
        }
        .background(CrowiTheme.background)
        .navigationTitle("")
        .navigationBarTitleDisplayMode(.inline)
    }

    private var browserURL: URL {
        WorkspaceLinkRouter.browserURL(workspaceOrigin: session.context.workspace.workspaceOrigin.baseURL, pageId: pageId, accessKey: accessKey)
    }

    private func resolve() async {
        do {
            let response = try await GetPageResponseLenient.fetch(pageId: pageId, using: session.apiClient)
            path = response.page.path
            obstacle = nil
        } catch PageLenientDecodeError.notGranted {
            obstacle = .notGranted
        } catch PageLenientDecodeError.httpError(let status) where status == 404 {
            obstacle = .missing
        } catch {
            if let failure = DisplayableFailure.loadFailure(error) { obstacle = .failed(failure) }
        }
    }
}
