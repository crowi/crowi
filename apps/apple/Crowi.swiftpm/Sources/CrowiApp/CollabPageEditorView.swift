#if canImport(UIKit)
import CrowiKit
import SwiftUI
import UIKit

/// The edit sheet joined to the page's realtime session. The text is shared as it is typed, so closing has nothing to
/// cancel. When collaboration can't start, the plain editor is offered.
struct CollabPageEditorView: View {
    let session: WorkspaceSession
    let pagePath: String
    /// Called with the saved page, already upserted into the read cache.
    let onLatestPage: (PageLenient) -> Void

    private struct OpenFailure {
        let failure: DisplayableFailure
        var canRetry = true
        var offersPlainEditor = true
    }

    private struct EditTarget {
        let pageId: String
        let title: String
        let user: ProfileLenient
    }

    /// A draft left from before, and the editor to open once it is copied or discarded.
    private struct LeftoverDraft {
        let text: String
        let target: EditTarget
    }

    @EnvironmentObject private var workspaceStore: WorkspaceStore
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var model: CollabEditorModel?
    @State private var openFailure: OpenFailure?
    /// Stays set from a failure until an editor is ready, so the automatic retry reacts to connection changes rather
    /// than starting over after every attempt.
    @State private var isRecovering = false
    @State private var isPreparing = false
    @State private var leftoverDraft: LeftoverDraft?
    @State private var usesPlainEditor = false
    /// The path the discarded editor last saw: after a rename `pagePath` no longer points at this page.
    @State private var renamedPath: String?

    var body: some View {
        if usesPlainEditor {
            PageEditorView(session: session, pagePath: renamedPath ?? pagePath, onLatestPage: onLatestPage)
        } else {
            collaborativeEditor
        }
    }

    private var collaborativeEditor: some View {
        NavigationStack {
            content
                .navigationTitle(model?.title ?? pagePath)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar { closeWhileNotEditing }
        }
        .interactiveDismissDisabled()
        .alert(
            "Unsent text", isPresented: Binding(get: { leftoverDraft != nil }, set: { _ in }), presenting: leftoverDraft
        ) { draft in
            // No button has a role: a destructive one would bring a Cancel with it, and the choice has to be made.
            Button("Copy Text") {
                UIPasteboard.general.string = draft.text
                resolve(draft)
            }
            Button("Discard") { resolve(draft) }
        } message: { _ in
            Text(CollabEditorNotice.unsentOnClose.message)
        }
        // Signing in again or switching workspace takes the editor away without Close. Signing out from another window
        // does too, after the kept texts were deleted, so nothing may be written back then.
        .onDisappear {
            if workspaceStore.workspaces.contains(where: { $0.id == session.context.id }) { model?.keepUnsentText() }
        }
        .task { await prepare() }
        .retryingFailedLoad(isRecovering) { await prepare() }
        .onChange(of: model?.state.isReady) { _, isReady in
            guard isReady == true else { return }
            openFailure = nil
            isRecovering = false
        }
        .onChange(of: model?.state.credentialFailure) { _, failure in
            if let failure { credentialRefused(failure) }
        }
        .onChange(of: scenePhase) { previous, phase in
            if phase == .background { model?.keepUnsentText() }
            if phase == .active, previous != .active { model?.reconnect() }
        }
        .onChange(of: dynamicTypeSize) { model?.updateFontSize() }
    }

    private var content: some View {
        ZStack {
            if let model {
                // Behind a failure an automatic retry connects without taking the failure screen away.
                CollabEditorScreen(
                    session: session, model: model, isObscured: openFailure != nil,
                    onLatestPage: onLatestPage, usePlainEditor: usePlainEditor, onTimeout: connectionTimedOut
                )
                .opacity(openFailure == nil ? 1 : 0)
                .accessibilityHidden(openFailure != nil)
                .id(ObjectIdentifier(model))
            }
            if let openFailure {
                failureView(openFailure)
            } else if model == nil {
                ProgressView()
            }
        }
    }

    private func failureView(_ openFailure: OpenFailure) -> LoadFailureView {
        var retryAction: (@MainActor () async -> Void)?
        if openFailure.canRetry {
            retryAction = { await retry() }
        }
        var plainEditor: LoadFailureAction?
        // A retry behind this screen may since have learned that this person can't edit.
        if openFailure.offersPlainEditor && model?.state.canOfferPlainEditor != false {
            plainEditor = LoadFailureAction(title: "Plain Editor", run: usePlainEditor)
        }
        return LoadFailureView(
            title: "Couldn't open this page for editing", failure: openFailure.failure,
            retry: retryAction, secondaryAction: plainEditor)
    }

    /// The editor screen brings its own buttons; until it shows, the sheet still needs a way out.
    @ToolbarContentBuilder
    private var closeWhileNotEditing: some ToolbarContent {
        if model == nil || openFailure != nil {
            ToolbarItem(placement: .cancellationAction) {
                Button("Close") { dismiss() }
            }
        }
    }

    private func prepare() async {
        guard model == nil, leftoverDraft == nil, !isPreparing, !usesPlainEditor else { return }
        isPreparing = true
        defer { isPreparing = false }
        guard CollabEditorState.supportsCollab(capabilities: await session.confirmedCapabilities()) else {
            usesPlainEditor = true
            return
        }
        do {
            let detail = try await GetPageResponseLenient.fetch(path: pagePath, using: session.apiClient)
            let me = try await ProfileLenient.fetchMe(using: session.apiClient)
            guard model == nil else { return }
            let target = EditTarget(pageId: detail.page.id, title: detail.page.path, user: me)
            if let text = CollabUnsentTextStore.load(workspaceId: session.context.id, pageId: target.pageId) {
                openFailure = nil
                leftoverDraft = LeftoverDraft(text: text, target: target)
            } else {
                openEditor(target)
            }
        } catch {
            guard let failure = DisplayableFailure.loadFailure(error) else { return }
            openFailure = OpenFailure(failure: failure)
            isRecovering = true
        }
    }

    private func openEditor(_ target: EditTarget) {
        model = CollabEditorModel(session: session, pageId: target.pageId, title: target.title, user: target.user)
    }

    private func resolve(_ draft: LeftoverDraft) {
        CollabUnsentTextStore.remove(workspaceId: session.context.id, pageId: draft.target.pageId)
        leftoverDraft = nil
        openEditor(draft.target)
    }

    private func retry() async {
        openFailure = nil
        // An automatic attempt may already be connecting behind the failure.
        await prepare()
    }

    private func discardModel() {
        if let model { renamedPath = model.title }
        model?.tearDown()
        model = nil
    }

    private func usePlainEditor() {
        discardModel()
        usesPlainEditor = true
    }

    private func connectionTimedOut() {
        guard let model, !model.state.isReady else { return }
        let offersPlainEditor = model.state.canOfferPlainEditor
        let failure = DisplayableFailure(message: "Couldn't connect to the editing session.", detail: model.state.lastError)
        discardModel()
        openFailure = OpenFailure(failure: failure, offersPlainEditor: offersPlainEditor)
        isRecovering = true
    }

    /// Trying again cannot help, and the same credential could not save through the plain editor either. Once the
    /// editor is ready the script stops it instead, keeping the text on screen.
    private func credentialRefused(_ refusal: CollabCredentialFailure) {
        guard let model, !model.state.isReady else { return }
        let failure = DisplayableFailure(message: refusal.message, detail: model.state.lastError)
        discardModel()
        openFailure = OpenFailure(failure: failure, canRetry: false, offersPlainEditor: false)
        isRecovering = false
    }
}

private struct CollabEditorScreen: View {
    let session: WorkspaceSession
    let model: CollabEditorModel
    /// A failure screen covers this one.
    let isObscured: Bool
    let onLatestPage: (PageLenient) -> Void
    let usePlainEditor: () -> Void
    /// The editor has not become ready in time.
    let onTimeout: () -> Void

    private static let patience: Duration = .seconds(8)

    @Environment(\.dismiss) private var dismiss
    @Environment(\.verticalSizeClass) private var verticalSizeClass
    @State private var isSaving = false
    @State private var isClosing = false
    @State private var saveError: String?
    @State private var isOfflineTooLong = false
    @State private var confirmsPlainEditor = false

    private var state: CollabEditorState { model.state }

    private var isOfflineAfterReady: Bool { state.isReady && !state.isSynced }

    private var isAwaitingReady: Bool { !state.isReady && !state.isStopped && state.notice == nil }

    var body: some View {
        CollabEditorWebView(model: model)
            .overlay {
                if !state.isReady && !state.isStopped {
                    ProgressView()
                }
            }
            // A landscape phone with the keyboard up has only a few lines left; the status row gives its height back.
            .safeAreaInset(edge: .top, spacing: 0) {
                if verticalSizeClass != .compact { statusBar }
            }
            .safeAreaInset(edge: .bottom, spacing: 0) { formatBar }
            .toolbar {
                if !isObscured {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Close") { Task { await close() } }
                            .disabled(isClosing)
                    }
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Save") { Task { await save() } }
                            .disabled(!state.canSave || isSaving || isClosing)
                    }
                }
            }
            .task(id: isAwaitingReady) {
                guard isAwaitingReady else { return }
                do { try await Task.sleep(for: Self.patience) } catch { return }
                onTimeout()
            }
            .task(id: isOfflineAfterReady) {
                isOfflineTooLong = false
                guard isOfflineAfterReady else { return }
                do { try await Task.sleep(for: Self.patience) } catch { return }
                isOfflineTooLong = true
            }
            .alert(
                "Editing interrupted",
                isPresented: Binding(
                    get: { state.notice != nil || model.draftAwaitingChoice != nil },
                    // A draft is only done with through its own buttons.
                    set: { if !$0 && model.draftAwaitingChoice == nil { model.dismissNotice() } })
            ) {
                if let draft = model.draftAwaitingChoice {
                    Button("Copy Text") {
                        UIPasteboard.general.string = draft
                        model.resolveDraft()
                    }
                    Button("Discard") { model.resolveDraft() }
                } else {
                    if let text = state.copyableText {
                        Button("Copy Text") { UIPasteboard.general.string = text }
                    }
                    Button("OK", role: .cancel) {}
                }
            } message: {
                Text((state.notice ?? .unsentOnClose).message)
            }
            .alert("Some text hasn't reached the server", isPresented: $confirmsPlainEditor) {
                Button("Copy Text and Continue") {
                    UIPasteboard.general.string = state.unsentText
                    usePlainEditor()
                }
                Button("Continue Without Copying", role: .destructive, action: usePlainEditor)
                Button("Cancel", role: .cancel) {}
            } message: {
                Text("The plain editor opens the page as the server has it.")
            }
            .alert(
                "Couldn't save",
                isPresented: Binding(get: { saveError != nil }, set: { if !$0 { saveError = nil } })
            ) {
                Button("OK", role: .cancel) {}
            } message: {
                Text(saveError ?? "")
            }
    }

    private var statusBar: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 8) {
                Circle()
                    .fill(state.isSynced && !state.isStopped ? CrowiTheme.success : CrowiTheme.warning)
                    .frame(width: 8, height: 8)
                    .accessibilityHidden(true)
                Text(state.statusLine.text).font(.caption).foregroundStyle(.secondary)
                Spacer(minLength: 8)
                participants
            }
            if state.statusLine == .readOnly {
                Text("You can view this page, but not edit it right now — you may not have edit permission, or the page is at its editor limit.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            if state.isStopped, let text = state.copyableText ?? state.unsentText {
                Button("Copy Text") { UIPasteboard.general.string = text }
                    .font(.caption)
            }
            if isOfflineTooLong && state.canOfferPlainEditor {
                Button("Use the Plain Editor") {
                    if state.hasUnsentText { confirmsPlainEditor = true } else { usePlainEditor() }
                }
                .font(.caption)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 16)
        .padding(.vertical, 6)
        .background(.bar)
    }

    private var participants: some View {
        let visible = state.visiblePeers(limit: 4)
        return HStack(spacing: 4) {
            ForEach(visible.shown) { peer in
                WorkspaceAvatarView(
                    imageURLString: peer.image, loader: session.imageCache, size: 24,
                    seed: peer.username.isEmpty ? peer.name : peer.username
                )
                // The ring ties the face to that person's cursor in the text.
                .padding(2)
                .overlay(Circle().strokeBorder(Self.color(of: peer), lineWidth: 2))
                .accessibilityElement()
                .accessibilityLabel("\(peer.name.isEmpty ? peer.username : peer.name) is editing")
            }
            if visible.overflow > 0 {
                Text("+\(visible.overflow)")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .accessibilityLabel("\(visible.overflow) more editing")
            }
        }
    }

    private static func color(of peer: CollabPeer) -> Color {
        guard let color = CollabCursorColor(peer.color) else { return .gray }
        return Color(red: color.red, green: color.green, blue: color.blue)
    }

    private var formatBar: some View {
        let cannotEdit = !state.isReady || state.isReadonly || state.isReplacing
        return HStack(spacing: 0) {
            Group {
                formatButton("Heading", "number", "heading")
                formatButton("Bulleted List", "list.bullet", "bullet")
                formatButton("Bold", "bold", "bold")
                formatButton("Link", "link", "link")
                formatButton("Undo", "arrow.uturn.backward", "undo")
                formatButton("Redo", "arrow.uturn.forward", "redo")
            }
            .disabled(cannotEdit)
            formatButton("Hide Keyboard", "keyboard.chevron.compact.down", "done")
                .disabled(!state.isReady)
        }
        // Seven buttons share the width of a narrow phone.
        .dynamicTypeSize(...DynamicTypeSize.accessibility2)
        .background(.bar)
    }

    private func formatButton(_ title: LocalizedStringKey, _ symbol: String, _ command: String) -> some View {
        Button {
            model.command(command)
        } label: {
            Image(systemName: symbol).frame(maxWidth: .infinity, minHeight: 44)
        }
        .accessibilityLabel(title)
    }

    private func save() async {
        isSaving = true
        defer { isSaving = false }
        let outcome = await model.save()
        if let message = outcome.message {
            saveError = message
            return
        }
        if let detail = try? await GetPageResponseLenient.fetch(pageId: model.pageId, using: session.apiClient) {
            CachedPage.upsert(from: detail.page, in: session.modelContext)
            onLatestPage(detail.page)
            model.title = detail.page.path
        }
        await close()
    }

    private func close() async {
        guard !isClosing else { return }
        isClosing = true
        defer { isClosing = false }
        if await model.settleBeforeClosing() { dismiss() }
    }
}
#endif
