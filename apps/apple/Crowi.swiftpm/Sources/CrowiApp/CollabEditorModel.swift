#if canImport(UIKit)
import CrowiKit
import Observation
import UIKit
import WebKit
import os

private let log = Logger(subsystem: "wiki.crowi.ios", category: "collab-editor")

/// The realtime editor's native side. The web view runs only the script bundled with the app
/// (`packages/web/ios-editor`); it receives the short-lived wsToken and never the OAuth tokens.
@MainActor
@Observable
final class CollabEditorModel: NSObject {
    let pageId: String
    private(set) var state = CollabEditorState()
    /// The page's current path: a rename while editing changes it.
    var title: String
    /// Text just written to a draft, which this person has to copy or discard.
    private(set) var draftAwaitingChoice: String?

    @ObservationIgnored private let session: WorkspaceSession
    @ObservationIgnored private let user: ProfileLenient
    @ObservationIgnored private var isStarted = false
    @ObservationIgnored private var rereadGeneration = 0
    @ObservationIgnored private var draftPolicy = CollabDraftPolicy()
    @ObservationIgnored private(set) lazy var webView: WKWebView = makeWebView()

    init(session: WorkspaceSession, pageId: String, title: String, user: ProfileLenient) {
        self.session = session
        self.pageId = pageId
        self.title = title
        self.user = user
        super.init()
    }

    private var collabComponents: URLComponents {
        let api = session.context.apiBaseURL.url
        var components = URLComponents(url: api, resolvingAgainstBaseURL: false) ?? URLComponents()
        components.scheme = api.scheme == "http" ? "ws" : "wss"
        components.user = nil
        components.password = nil
        components.path = "/collab"
        return components
    }

    private var fontSize: Double { Double(UIFont.preferredFont(forTextStyle: .body).pointSize) }

    private func makeWebView() -> WKWebView {
        let configuration = WKWebViewConfiguration()
        let controller = configuration.userContentController
        controller.addScriptMessageHandler(WeakHandler(self), contentWorld: .page, name: "crowi")
        if let url = Bundle.module.url(forResource: "collab-editor", withExtension: "bundle"),
            let source = try? String(contentsOf: url, encoding: .utf8)
        {
            controller.addUserScript(WKUserScript(source: source, injectionTime: .atDocumentEnd, forMainFrameOnly: true))
        } else {
            state.recordError("The editor script isn't in this build.")
        }

        let view = WKWebView(frame: .zero, configuration: configuration)
        view.navigationDelegate = self
        view.isOpaque = false
        view.backgroundColor = .systemBackground
        // The editor scrolls itself; SwiftUI shrinks the view for the keyboard.
        view.scrollView.isScrollEnabled = false
        view.scrollView.contentInsetAdjustmentBehavior = .never
        #if DEBUG
        view.isInspectable = true
        #endif
        load(view)
        return view
    }

    private func load(_ view: WKWebView) {
        var origin = collabComponents
        origin.path = ""
        view.loadHTMLString(
            """
            <!doctype html><html><head><meta charset="utf-8">
            <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1">
            <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; connect-src \(origin.string ?? "'none'")">
            <style>:root{color-scheme:light dark}html,body{margin:0;height:100%;overflow:hidden}</style>
            </head><body></body></html>
            """, baseURL: nil)
    }

    /// Drops the document and its connection, so a discarded editor doesn't keep holding an editor slot.
    func tearDown() {
        isStarted = false
        // A read still waiting must not write a draft for an editor that is gone.
        rereadGeneration += 1
        webView.configuration.userContentController.removeAllUserScripts()
        webView.configuration.userContentController.removeAllScriptMessageHandlers()
        webView.loadHTMLString("", baseURL: nil)
    }

    private func start() {
        let options: [String: Any] = [
            "url": collabComponents.string ?? "",
            "pageId": pageId,
            "fontSize": fontSize,
            "user": [
                "id": user.id ?? "",
                "username": user.username ?? "",
                "name": user.name ?? "",
                "image": user.image as Any? ?? NSNull(),
            ],
        ]
        isStarted = true
        run("window.crowiEditor.start(options)", ["options": options])
    }

    private func run(_ script: String, _ arguments: [String: Any] = [:], onFailure: (() -> Void)? = nil) {
        webView.callAsyncJavaScript(script, arguments: arguments, in: nil, in: .page) { [weak self] result in
            if case .failure(let error) = result {
                log.error("editor call failed: \(error.localizedDescription)")
                self?.state.recordError(error.localizedDescription)
                onFailure?()
            }
        }
    }

    func command(_ name: String) { run("window.crowiEditor.command(name)", ["name": name]) }

    func reconnect() {
        guard isStarted else { return }
        run("window.crowiEditor.reconnect()")
    }

    func updateFontSize() {
        run("window.crowiEditor.setFontSize(size)", ["size": fontSize])
    }

    func dismissNotice() {
        state.dismissNotice()
    }

    /// Keeps a copy of what the server may not have, for when the app or the editor goes away. A stopped editor has
    /// already dealt with its text.
    func keepUnsentText() {
        guard !state.isStopped, state.hasUnsentText, let text = state.unsentText, !text.isEmpty, draftPolicy.canWriteDraft
        else { return }
        writeDraft(text)
        draftPolicy.noteDraftWritten()
    }

    /// Waits a moment for the last keystrokes to arrive, and keeps them if they don't. `false` when editing was
    /// interrupted meanwhile, so the editor stays up.
    func settleBeforeClosing() async -> Bool {
        let wasStopped = state.isStopped
        let start = ContinuousClock.now
        while true {
            if draftAwaitingChoice != nil || state.isStopped != wasStopped { return false }
            if wasStopped { return true }
            switch CollabDraftPolicy.closeStep(
                hasUnsentText: state.hasUnsentText, connection: state.connection, waited: start.duration(to: .now))
            {
            case .wait:
                try? await Task.sleep(for: .milliseconds(100))
            case .close:
                return true
            case .writeDraftThenClose:
                keepUnsentText()
                return true
            }
        }
    }

    /// Copied or discarded: either way the draft is done with.
    func resolveDraft() {
        removeDraft()
        draftPolicy.noteDialogResolved()
        draftAwaitingChoice = nil
        state.dismissNotice()
    }

    private func keepForChoice(_ text: String) {
        guard !text.isEmpty, draftPolicy.canWriteDraft else { return }
        writeDraft(text)
        draftPolicy.noteDialogPresented()
        draftAwaitingChoice = text
    }

    private func writeDraft(_ text: String) {
        let written = CollabUnsentTextStore.save(
            text, workspaceId: session.context.id, pageId: pageId, confidential: session.confidential != nil)
        if !written { log.error("couldn't write the unsent text") }
    }

    private func removeDraft() {
        CollabUnsentTextStore.remove(workspaceId: session.context.id, pageId: pageId)
    }

    private func announcePageGone() {
        state.announcePageGone()
        if state.hasUnsentText, let text = state.unsentText { keepForChoice(text) }
    }

    /// The same save the web editor makes: the server writes a revision from the shared document.
    func save() async -> CollabSaveOutcome {
        do {
            let value = try await webView.callAsyncJavaScript(
                "return await window.crowiEditor.save()", arguments: [:], in: nil, contentWorld: .page)
            return CollabSaveOutcome.decode(value)
        } catch {
            log.error("save call failed: \(error.localizedDescription)")
            return CollabSaveOutcome.decode(nil)
        }
    }

    private func fetchToken() async -> (Any?, String?) {
        do {
            let token = try await CollabPageLookup.confirmingAbsence {
                try await CollabTokenLenient.fetch(pageId: pageId, using: session.apiClient)
            }
            state.tokenReplied(readonly: token.readonly)
            return (["wsToken": token.wsToken, "readonly": token.readonly] as [String: Any], nil)
        } catch CollabTokenDecodeError.notFound {
            return (nil, "not found")
        } catch CollabTokenDecodeError.unauthorized {
            state.credentialFailed(.unauthorized)
            return (nil, "unauthorized")
        } catch CollabTokenDecodeError.insufficientScope {
            state.credentialFailed(.insufficientScope)
            return (nil, "insufficient scope")
        } catch {
            return (nil, "token unavailable")
        }
    }

    private func handle(_ message: CollabEditorMessage) {
        if draftPolicy.note(message) { removeDraft() }
        state.apply(message)
        switch message {
        case .loaded:
            // A restarted web view must not rejoin a page this person may no longer edit.
            if !state.isStopped { start() }
        case .pageChanged(let reason):
            log.info("page changed: \(reason, privacy: .public)")
            Task { await rereadPage() }
        case .diverged(let text):
            keepForChoice(text)
            Task { await rereadPage() }
        case .stopped(let reason, let text, let keep):
            log.info("editing stopped: \(reason.rawValue, privacy: .public)")
            if keep { keepForChoice(text) }
        case .error(let message):
            log.error("editor error: \(message)")
        default:
            break
        }
    }

    private func rereadPage() async {
        rereadGeneration += 1
        let generation = rereadGeneration
        do {
            let detail = try await CollabPageLookup.confirmingAbsence {
                try await GetPageResponseLenient.fetch(pageId: pageId, using: session.apiClient)
            }
            guard generation == rereadGeneration else { return }
            title = detail.page.path
        } catch PageLenientDecodeError.httpError(status: 404), PageLenientDecodeError.notGranted {
            guard generation == rereadGeneration else { return }
            state.markPageGone()
            // A restarted web view that wasn't started again has no session to answer.
            guard isStarted else { return announcePageGone() }
            run("window.crowiEditor.stopEditing()") { [weak self] in self?.announcePageGone() }
        } catch {
            log.error("couldn't re-read the page")
        }
    }

    /// `userContentController` retains its handler, which would keep the model alive for ever.
    private final class WeakHandler: NSObject, WKScriptMessageHandlerWithReply {
        weak var model: CollabEditorModel?

        init(_ model: CollabEditorModel) { self.model = model }

        func userContentController(
            _ userContentController: WKUserContentController, didReceive message: WKScriptMessage
        ) async -> (Any?, String?) {
            guard let model, let body = message.body as? [String: Any] else { return (nil, "unavailable") }
            if body["type"] as? String == "token" {
                return await model.fetchToken()
            }
            if let decoded = CollabEditorMessage.decode(body) {
                model.handle(decoded)
            }
            return (nil, nil)
        }
    }
}

extension CollabEditorModel: WKNavigationDelegate {
    /// Only the inline document loads: a link in the text never navigates the editor away.
    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction) async
        -> WKNavigationActionPolicy
    {
        navigationAction.request.url?.absoluteString == "about:blank" ? .allow : .cancel
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        log.error("the editor's web content process terminated")
        isStarted = false
        if !state.isStopped, state.hasUnsentText, let text = state.unsentText { keepForChoice(text) }
        state.noteRestart()
        load(webView)
    }
}
#endif
