import CrowiKit
import SwiftUI
import WebKit

/// RFC-0020 — the body of an HTML artifact page, in place of the Markdown
/// render: the artifact runs in a web view pointed at its signed delivery
/// URL.
///
/// Never at the body the app already holds. The server's sandbox (scripts
/// allowed, but an opaque origin, no network, no forms, no popups) exists
/// only as a response header on that URL, so a locally loaded copy would run
/// the author's scripts with none of it — which is also why an offline
/// reader gets a notice here rather than the cached body.
///
/// The URL expires within a minute, so it is minted right before each load
/// and never kept.
///
/// A wiki link the reader taps inside the artifact opens in the reader, by
/// the same rules the web follows (`ArtifactLinkBridge`, `ArtifactPageLink`).
struct ArtifactBodyView: View {
    enum Presentation {
        /// Inside a page's scroll view, at the web's own proportions.
        case inline
        /// Filling a full-screen cover.
        case fill
    }

    let session: WorkspaceSession
    let pageId: String
    let revisionId: String?
    /// The page holding the artifact: what a relative link resolves from.
    let sourcePath: String
    let onSelectDestination: (ReadDestination) -> Void
    var presentation: Presentation = .inline

    private enum Phase: Equatable {
        case preparing
        case running(URL)
        case unavailable(title: LocalizedStringKey, failure: DisplayableFailure, canRetry: Bool)
    }

    private struct MintKey: Equatable {
        let revisionId: String?
        let attempt: Int
    }

    @EnvironmentObject private var settings: AppSettings
    @Environment(\.openURL) private var openURL
    @State private var phase: Phase = .preparing
    /// Bumped to mint a fresh URL — a reload of the old one would hit an
    /// expired token.
    @State private var attempt = 0
    @State private var externalLink: ExternalLink?
    @State private var showsFullScreen = false

    var body: some View {
        content
            .task(id: MintKey(revisionId: revisionId, attempt: attempt)) { await mint() }
            .sheet(item: $externalLink) { link in
                SafariView(url: link.url)
                    .ignoresSafeArea()
            }
            .fullScreenCover(isPresented: $showsFullScreen) {
                NavigationStack {
                    ArtifactBodyView(
                        session: session,
                        pageId: pageId,
                        revisionId: revisionId,
                        sourcePath: sourcePath,
                        // Closed first, so the page opens in the stack under
                        // the cover rather than behind it.
                        onSelectDestination: { destination in
                            showsFullScreen = false
                            onSelectDestination(destination)
                        },
                        presentation: .fill
                    )
                        .ignoresSafeArea(edges: .bottom)
                        .navigationBarTitleDisplayMode(.inline)
                        .toolbar {
                            ToolbarItem(placement: .confirmationAction) {
                                Button("Done") { showsFullScreen = false }
                            }
                        }
                }
            }
    }

    @ViewBuilder
    private var content: some View {
        switch phase {
        case .preparing:
            ProgressView("Preparing page…")
                .frame(maxWidth: .infinity, minHeight: 160)
        case .running(let url):
            running(url)
        case .unavailable(let title, let failure, let canRetry):
            LoadFailureView(title: title, failure: failure, retry: canRetry ? { attempt += 1 } : nil)
        }
    }

    @ViewBuilder
    private func running(_ url: URL) -> some View {
        let webView = ArtifactWebView(
            url: url,
            onOpenExternally: open,
            onPageLinkActivated: openPageLink,
            onLoadFailed: { failure in
                phase = .unavailable(
                    title: "Couldn't start this page",
                    failure: failure,
                    canRetry: true
                )
            },
            onContentProcessTerminated: { attempt += 1 }
        )
        switch presentation {
        case .fill:
            webView
        case .inline:
            VStack(alignment: .leading, spacing: 8) {
                webView
                    .containerRelativeFrame(.vertical) { length, _ in max(length * 0.7, 480) }
                    .clipShape(RoundedRectangle(cornerRadius: 8))
                    .overlay(RoundedRectangle(cornerRadius: 8).stroke(CrowiTheme.border, lineWidth: CrowiTheme.hairline))
                HStack(alignment: .firstTextBaseline) {
                    Text("Running sandboxed, agent-generated content. Anything you type here is not guaranteed to stay private.")
                        .font(CrowiTypography.rowMeta)
                        .foregroundStyle(CrowiTheme.mutedForeground)
                    Spacer(minLength: 12)
                    Button {
                        showsFullScreen = true
                    } label: {
                        Label("Full Screen", systemImage: "arrow.up.left.and.arrow.down.right")
                            .labelStyle(.iconOnly)
                    }
                }
            }
        }
    }

    private func mint() async {
        phase = .preparing
        do {
            switch try await ArtifactURLMint.mint(pageId: pageId, revisionId: revisionId, using: session.apiClient) {
            case .ready(let url):
                phase = .running(url)
            case .deliveryDisabled:
                phase = .unavailable(
                    title: "This page can't run here",
                    failure: DisplayableFailure(message: "HTML artifact delivery isn't configured on this server."),
                    canRetry: false
                )
            case .notAnArtifact:
                phase = .unavailable(
                    title: "Couldn't start this page",
                    failure: DisplayableFailure(message: "Something went wrong preparing this page to run.", detail: "not an artifact"),
                    canRetry: true
                )
            case .failed(let status):
                phase = .unavailable(
                    title: "Couldn't start this page",
                    failure: DisplayableFailure(message: "Something went wrong preparing this page to run.", detail: "HTTP \(status)"),
                    canRetry: true
                )
            }
        } catch {
            if error is CancellationError || (error as? URLError)?.code == .cancelled {
                return
            }
            let reason = NetworkFailureMessage.message(for: error) ?? "Something went wrong preparing this page to run."
            phase = .unavailable(
                title: "Available only while online",
                failure: DisplayableFailure(
                    message: "\(reason) This page is sandboxed HTML the server delivers, so it can't be shown from the offline copy.",
                    error: error
                ),
                canRetry: true
            )
        }
    }

    /// A link the resolver refuses does nothing, as on the web: the artifact
    /// gets no feedback it could probe with.
    private func openPageLink(_ href: String) {
        guard let path = ArtifactPageLink.resolve(sourcePagePath: sourcePath, rawHref: href) else { return }
        onSelectDestination(.page(path: path))
    }

    /// Same rule as a Markdown body's links: the in-app browser when the
    /// reader asked for it, the system browser otherwise.
    private func open(_ url: URL) {
        if settings.opensLinksInApp {
            externalLink = ExternalLink(url: url)
        } else {
            openURL(url)
        }
    }
}

/// The web view the artifact runs in. What keeps it contained is the
/// server's CSP; what this adds is what the web gets from the document that
/// frames it: the artifact may not navigate itself anywhere else
/// (`ArtifactNavigationPolicy`), may not open windows, and shares no storage
/// with anything (a non-persistent data store).
///
/// The one channel back to the app is the link bridge's message handler,
/// registered only in the bridge's own script world, where the artifact's
/// scripts cannot reach it.
struct ArtifactWebView: UIViewRepresentable {
    let url: URL
    let onOpenExternally: (URL) -> Void
    /// The raw `href` of a wiki link the reader tapped.
    let onPageLinkActivated: (String) -> Void
    /// The delivery route answered with something other than the page — an
    /// expired or reused token reads as a plain-text 404.
    let onLoadFailed: (DisplayableFailure) -> Void
    let onContentProcessTerminated: () -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(parent: self)
    }

    func makeUIView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
        let linkWorld = WKContentWorld.world(name: ArtifactLinkBridge.worldName)
        configuration.userContentController.addUserScript(
            WKUserScript(source: ArtifactLinkBridge.script, injectionTime: .atDocumentStart, forMainFrameOnly: true, in: linkWorld)
        )
        configuration.userContentController.add(
            WeakScriptMessageHandler(context.coordinator),
            contentWorld: linkWorld,
            name: ArtifactLinkBridge.handlerName
        )
        let webView = WKWebView(frame: .zero, configuration: configuration)
        webView.navigationDelegate = context.coordinator
        webView.uiDelegate = context.coordinator
        webView.allowsLinkPreview = false
        context.coordinator.load(url, in: webView)
        return webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {
        context.coordinator.parent = self
        if context.coordinator.deliveryURL != url {
            context.coordinator.load(url, in: webView)
        }
    }

    static func dismantleUIView(_ webView: WKWebView, coordinator: Coordinator) {
        webView.configuration.userContentController.removeAllScriptMessageHandlers()
        webView.stopLoading()
        webView.navigationDelegate = nil
        webView.uiDelegate = nil
    }

    final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
        var parent: ArtifactWebView
        private(set) var deliveryURL: URL?
        /// The app's own request is let through as issued rather than judged
        /// by URL, since WebKit may hand it back re-encoded. A refusal later
        /// on (a redirect off the delivered document) is caught by
        /// `hasCommitted` instead of leaving a blank view.
        private var awaitsOwnRequest = false
        private var hasCommitted = false

        init(parent: ArtifactWebView) {
            self.parent = parent
        }

        func load(_ url: URL, in webView: WKWebView) {
            deliveryURL = url
            awaitsOwnRequest = true
            hasCommitted = false
            webView.load(URLRequest(url: url))
        }

        func webView(
            _ webView: WKWebView,
            decidePolicyFor navigationAction: WKNavigationAction,
            decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
        ) {
            guard let deliveryURL else {
                decisionHandler(.cancel)
                return
            }
            let isMainFrame = navigationAction.targetFrame?.isMainFrame ?? false
            if awaitsOwnRequest, isMainFrame {
                awaitsOwnRequest = false
                decisionHandler(.allow)
                return
            }
            let decision = ArtifactNavigationPolicy.decide(
                requestURL: navigationAction.request.url,
                deliveryURL: deliveryURL,
                isMainFrame: isMainFrame,
                isLinkActivation: navigationAction.navigationType == .linkActivated
            )
            switch decision {
            case .allow:
                decisionHandler(.allow)
            case .cancel:
                decisionHandler(.cancel)
                if isMainFrame, !hasCommitted {
                    parent.onLoadFailed(DisplayableFailure(message: Self.loadFailedMessage, detail: "navigation refused"))
                }
            case .openExternally(let url):
                decisionHandler(.cancel)
                parent.onOpenExternally(url)
            }
        }

        func webView(
            _ webView: WKWebView,
            decidePolicyFor navigationResponse: WKNavigationResponse,
            decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void
        ) {
            if navigationResponse.isForMainFrame,
                let response = navigationResponse.response as? HTTPURLResponse,
                !(200..<300).contains(response.statusCode)
            {
                decisionHandler(.cancel)
                parent.onLoadFailed(DisplayableFailure(message: Self.loadFailedMessage, detail: "HTTP \(response.statusCode)"))
                return
            }
            decisionHandler(.allow)
        }

        func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
            hasCommitted = true
        }

        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            reportUnlessCancelled(error)
        }

        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
            reportUnlessCancelled(error)
        }

        func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
            guard message.frameInfo.isMainFrame, let href = ArtifactLinkBridge.acceptedHref(from: message.body) else { return }
            parent.onPageLinkActivated(href)
        }

        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
            parent.onContentProcessTerminated()
        }

        func webView(
            _ webView: WKWebView,
            createWebViewWith configuration: WKWebViewConfiguration,
            for navigationAction: WKNavigationAction,
            windowFeatures: WKWindowFeatures
        ) -> WKWebView? {
            nil
        }

        /// A navigation this view itself refused ends as an interrupted load
        /// (WebKit's "frame load interrupted by policy change", which has no
        /// public constant), and that is not a failure of the page.
        private func reportUnlessCancelled(_ error: Error) {
            let nsError = error as NSError
            let interruptedByPolicy = nsError.domain == "WebKitErrorDomain" && nsError.code == 102
            let cancelled = nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorCancelled
            guard !interruptedByPolicy, !cancelled else { return }
            parent.onLoadFailed(DisplayableFailure(message: Self.loadFailedMessage, error: error))
        }

        private static let loadFailedMessage = "The page didn't load."
    }
}

/// `WKUserContentController` retains its message handlers, and the web view
/// retains the controller, so registering the coordinator directly would keep
/// it (and the view state it captures) alive for as long as the web view.
private final class WeakScriptMessageHandler: NSObject, WKScriptMessageHandler {
    private weak var target: WKScriptMessageHandler?

    init(_ target: WKScriptMessageHandler) {
        self.target = target
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        target?.userContentController(userContentController, didReceive: message)
    }
}
