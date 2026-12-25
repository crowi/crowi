import CrowiKit
import SwiftUI

/// The page's access: who may do what today, an editor for a page manager, the
/// impact of an edit, and the hand-off to the Web approval screen. The app only
/// proposes a change; the policy changes when a Web session approves it, in the
/// in-app browser this screen opens.
struct PageAccessView: View {
    let session: WorkspaceSession
    let pageId: String

    @StateObject private var flow: PageAccessChangeFlow
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    @State private var memberQuery = ""
    @State private var members: [MemberLenient] = []
    @State private var showMemberPicker = false

    init(session: WorkspaceSession, pageId: String) {
        self.session = session
        self.pageId = pageId
        _flow = StateObject(
            wrappedValue: PageAccessChangeFlow(
                pageId: pageId,
                client: session.apiClient,
                capabilities: { await session.confirmedCapabilities() },
                stepUp: Self.makeStepUp(session: session)
            )
        )
    }

    var body: some View {
        NavigationStack {
            content
                .navigationTitle("Access")
                #if canImport(UIKit)
                .navigationBarTitleDisplayMode(.inline)
                #endif
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Close") { dismiss() }
                    }
                }
        }
        .task { await flow.load() }
        .sheet(
            isPresented: Binding(
                get: { reviewURL != nil },
                set: { presented in
                    if !presented { Task { await flow.reviewDismissed() } }
                }
            )
        ) {
            if let reviewURL {
                SafariView(url: reviewURL).ignoresSafeArea()
            }
        }
        .sheet(isPresented: $showMemberPicker) { memberPicker }
    }

    private var reviewURL: URL? {
        if case .reviewing(_, let url) = flow.state { return url }
        return nil
    }

    // MARK: - States

    @ViewBuilder
    private var content: some View {
        switch flow.state {
        case .loading, .readingPlan, .creating, .previewing, .steppingUp:
            ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
        case .unavailable(let reason):
            ContentUnavailableView(unavailableTitle(reason), systemImage: "lock.slash")
        case .ready:
            editor
        case .stepUpRequired:
            message(
                title: "More permission needed",
                detail: "To propose a change to this page's access, the app needs an additional permission. You will be asked to allow it.",
                actionTitle: "Continue",
                action: { Task { await flow.beginStepUp() } },
                secondaryTitle: "Not now",
                secondary: { flow.backToEditing() }
            )
        case .previewed(let preview):
            previewForm(preview)
        case .blocked(let blockers):
            blockedView(blockers)
        case .reviewing:
            ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
        case .reviewUnavailable:
            message(
                title: "Can't open the approval page",
                detail: "The Web approval page can't be opened from the app. Change the access on the Web instead.",
                actionTitle: "Back",
                action: { flow.backToEditing() }
            )
        case .planStatus(let plan):
            planStatusView(plan)
        case .managementLost:
            message(
                title: "Changed",
                detail: "The change was made. You can no longer manage this page's access.",
                actionTitle: "Done",
                action: { dismiss() }
            )
        }
    }

    private func unavailableTitle(_ reason: PageAccessChangeFlow.UnavailableReason) -> LocalizedStringKey {
        switch reason {
        case .notManageable: "This page's access isn't available."
        case .loadFailed: "Couldn't load this page's access."
        }
    }

    private func message(title: LocalizedStringKey, detail: LocalizedStringKey, actionTitle: LocalizedStringKey, action: @escaping () -> Void, secondaryTitle: LocalizedStringKey? = nil, secondary: (() -> Void)? = nil) -> some View {
        ContentUnavailableView {
            Text(title).font(.headline)
        } description: {
            Text(detail)
        } actions: {
            VStack(spacing: 12) {
                Button(actionTitle, action: action).buttonStyle(.borderedProminent)
                if let secondaryTitle, let secondary {
                    Button(secondaryTitle, action: secondary)
                }
            }
        }
    }

    // MARK: - Editor

    private var editor: some View {
        Form {
            if let notice = flow.notice { noticeSection(notice) }
            if let draft = flow.draft, let policy = flow.policy {
                if flow.canEdit {
                    editorSections(draft: draft, policy: policy)
                } else {
                    readOnlySections(draft: draft, policy: policy)
                }
            }
        }
    }

    private func noticeSection(_ notice: PageAccessChangeFlow.Notice) -> some View {
        Section {
            Label(noticeText(notice), systemImage: notice == .applied ? "checkmark.circle" : "exclamationmark.triangle")
                .font(.footnote)
        }
    }

    private func noticeText(_ notice: PageAccessChangeFlow.Notice) -> String {
        switch notice {
        case .tryLater(let retryAt):
            if let date = PageRowMetadataLabel.date(fromISO8601: retryAt) {
                return "Try again later (after \(date.formatted(date: .omitted, time: .shortened)))."
            }
            return "Try again later."
        case .impactChanged: return "The impact changed. Review it again."
        case .differentAccount: return "You signed in with a different account. Sign in with the same account and try again."
        case .permissionNotGranted: return "The permission wasn't granted, so the access can't be changed from the app."
        case .applied: return "The change was made."
        case .failed(let message): return message ?? "Something went wrong. Try again."
        }
    }

    @ViewBuilder
    private func readOnlySections(draft: PageAccessDraft, policy: PageAccessPolicyLenient) -> some View {
        Section("Everyone") { LabeledContent("Everyone", value: levelName(draft.everyoneLevel)) }
        if !draft.rows.isEmpty {
            Section("People and roles") {
                ForEach(draft.rows, id: \.self) { row in
                    LabeledContent(rowName(row, policy: policy), value: levelName(row.level))
                }
            }
        }
        if let link = draft.linkLevel {
            Section("Link sharing") { LabeledContent("Anyone with the link", value: levelName(link)) }
        }
        if flow.canManage, !flow.serverTakesProposals, flow.summary?.ownPolicyAllowed == true {
            Section {
                Text("This server doesn't support changing access from the app yet. Open the page on the Web to change it.")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                Button("Open in Safari") {
                    openURL(WorkspaceLinkRouter.browserURL(workspaceOrigin: session.context.workspace.workspaceOrigin.baseURL, pageId: pageId, accessKey: nil))
                }
            }
        } else if flow.canManage {
            Section {
                Text("This page follows the wiki-wide default, so it can't be changed here.")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
        }
    }

    @ViewBuilder
    private func editorSections(draft: PageAccessDraft, policy: PageAccessPolicyLenient) -> some View {
        if draft.inherit {
            Section {
                Text("This page will follow its parent's access.")
                Button("Edit access instead") { flow.setInherit(false) }
            }
        } else {
            Section("Everyone") {
                levelPicker("Everyone", levels: PageAccessDraft.everyoneLevels, selection: draft.everyoneLevel) { level in
                    flow.edit { $0.everyoneLevel = level }
                }
            }
            Section("Roles") {
                ForEach(draft.rows.filter { $0.principalType == "role" }, id: \.self) { row in
                    accessRow(row, levels: PageAccessDraft.roleLevels, policy: policy)
                }
                let choices = draft.selectableRoles(myRoles: flow.myRoles, policy: policy)
                if !choices.isEmpty {
                    Menu("Add role") {
                        ForEach(choices) { choice in
                            Button(choice.name) {
                                flow.edit { $0.setRow(principalType: "role", principalId: choice.id, level: "read") }
                            }
                        }
                    }
                }
            }
            Section("People") {
                ForEach(draft.rows.filter { $0.principalType == "user" }, id: \.self) { row in
                    accessRow(row, levels: PageAccessDraft.userLevels, policy: policy)
                }
                Button("Add person") {
                    memberQuery = ""
                    showMemberPicker = true
                }
            }
            Section("Link sharing") {
                levelPicker("Anyone with the link", levels: ["off"] + PageAccessDraft.linkLevels, selection: draft.linkLevel ?? "off") { level in
                    flow.edit { $0.linkLevel = level == "off" ? nil : level }
                }
            }
            if draft.canInherit {
                Section {
                    Button("Follow parent's access") { flow.setInherit(true) }
                }
            }
        }
        Section {
            Button("Review impact") { Task { await flow.requestPreview() } }
        }
    }

    private func accessRow(_ row: PageAccessDraft.Row, levels: [String], policy: PageAccessPolicyLenient) -> some View {
        HStack {
            Text(rowName(row, policy: policy))
            Spacer()
            Picker("", selection: Binding(
                get: { row.level },
                set: { level in flow.edit { $0.setRow(principalType: row.principalType, principalId: row.principalId, level: level) } }
            )) {
                ForEach(levels, id: \.self) { Text(levelName($0)).tag($0) }
            }
            .labelsHidden()
            Button(role: .destructive) {
                flow.edit { $0.removeRow(principalType: row.principalType, principalId: row.principalId) }
            } label: {
                Image(systemName: "minus.circle")
            }
            .buttonStyle(.borderless)
            .accessibilityLabel("Remove")
        }
    }

    private func levelPicker(_ title: LocalizedStringKey, levels: [String], selection: String, onChange: @escaping (String) -> Void) -> some View {
        Picker(title, selection: Binding(get: { selection }, set: onChange)) {
            ForEach(levels, id: \.self) { Text(levelName($0)).tag($0) }
        }
    }

    private func levelName(_ level: String) -> String {
        switch level {
        case "none": "No access"
        case "read": "Can view"
        case "comment": "Can comment"
        case "edit": "Can edit"
        case "manage": "Can manage"
        case "off": "Off"
        default: level
        }
    }

    private func rowName(_ row: PageAccessDraft.Row, policy: PageAccessPolicyLenient) -> String {
        if row.principalType == "user" {
            if let user = policy.userNames[row.principalId] { return "\(user.name) (@\(user.username))" }
            if let member = members.first(where: { $0.id == row.principalId }) { return "\(member.name) (@\(member.username))" }
            return "Unknown user"
        }
        return policy.roleNames[row.principalId]
            ?? flow.myRoles?.roles.first(where: { $0.id == row.principalId })?.name
            ?? "Unknown role"
    }

    // MARK: - Member picker

    private var memberPicker: some View {
        NavigationStack {
            List(members) { member in
                Button {
                    flow.edit { $0.setRow(principalType: "user", principalId: member.id, level: "read") }
                    showMemberPicker = false
                } label: {
                    VStack(alignment: .leading) {
                        Text(member.name)
                        Text("@\(member.username)").font(.footnote).foregroundStyle(.secondary)
                    }
                }
            }
            .searchable(text: $memberQuery)
            .navigationTitle("Add person")
            #if canImport(UIKit)
            .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { showMemberPicker = false }
                }
            }
            .task(id: memberQuery) {
                members = (try? await MemberListLenient.fetch(query: memberQuery, using: session.apiClient).users) ?? []
            }
        }
    }

    // MARK: - Preview

    private func previewForm(_ preview: AccessChangePreviewLenient) -> some View {
        Form {
            if let notice = flow.notice { noticeSection(notice) }
            Section("Impact") {
                if preview.expands {
                    Label("This widens who can see the page.", systemImage: "exclamationmark.triangle.fill")
                        .foregroundStyle(CrowiTheme.alertWarningForeground)
                }
                if let explanation = preview.linkShareExplanation, preview.linkShareChange != "unchanged" {
                    Text(explanation).font(.footnote)
                }
                countRow("People who can no longer read", preview.counts.usersLosingRead)
                countRow("People who can newly read", preview.counts.usersGainingRead)
                countRow("Pages reached", preview.counts.governedPageCount)
                if !preview.affectedPagePaths.isEmpty {
                    ForEach(preview.affectedPagePaths.prefix(10), id: \.self) { Text($0).font(.footnote) }
                    if preview.hiddenPageCount > 0 {
                        Text("and \(preview.hiddenPageCount) more").font(.footnote).foregroundStyle(.secondary)
                    }
                }
            }
            if !preview.approvable {
                Section("Can't be proposed") {
                    ForEach(Array(preview.blockers.enumerated()), id: \.offset) { _, blocker in
                        Text(blockerText(blocker))
                    }
                    if preview.blockers.isEmpty { Text("This change can't be approved.") }
                }
            }
            Section {
                Button("Continue to approval") { Task { await flow.proceed() } }
                    .disabled(!preview.approvable)
                Button("Edit again") { flow.backToEditing() }
            } footer: {
                Text("The change takes effect after you approve it on the Web.")
            }
        }
    }

    @ViewBuilder
    private func countRow(_ title: LocalizedStringKey, _ count: Int?) -> some View {
        if let count { LabeledContent(title, value: String(count)) }
    }

    private func blockerText(_ blocker: AccessChangeBlockerLenient) -> String {
        switch blocker.code {
        case "NO_ACTIONABLE_MANAGER": "Nobody would be left who can manage this page."
        case "IMPACT_INCOMPLETE": "The impact is too large to evaluate."
        case "NO_CHANGES": "This changes nothing."
        default: blocker.reason ?? "This change can't be approved."
        }
    }

    private func blockedView(_ blockers: [AccessChangeBlockerLenient]) -> some View {
        Form {
            Section("Can't be proposed") {
                if blockers.isEmpty { Text("Nobody would be left who can manage this page.") }
                ForEach(Array(blockers.enumerated()), id: \.offset) { _, blocker in Text(blockerText(blocker)) }
            }
            Section { Button("Edit again") { flow.backToEditing() } }
        }
    }

    // MARK: - Plan status

    private func planStatusView(_ plan: AccessChangePlanLenient) -> some View {
        switch plan.state {
        case .proposed:
            message(
                title: "Waiting for approval",
                detail: "The change takes effect after it is approved on the Web.",
                actionTitle: "Open approval page",
                action: { flow.reopenReview() },
                secondaryTitle: "Edit again",
                secondary: { flow.backToEditing() }
            )
        case .rejected:
            message(title: "Rejected", detail: "The change was rejected.", actionTitle: "Edit again", action: { flow.backToEditing() })
        case .expired:
            message(title: "Expired", detail: "The proposal expired before it was approved.", actionTitle: "Edit again", action: { flow.backToEditing() })
        case .stale:
            message(title: "Out of date", detail: "The page's access changed since the proposal. Review it again.", actionTitle: "Edit again", action: { flow.backToEditing() })
        case .failed:
            message(title: "Failed", detail: "The change couldn't be made.", actionTitle: "Edit again", action: { flow.backToEditing() })
        case .executing:
            message(title: "In progress", detail: "The change is being made.", actionTitle: "Edit again", action: { flow.backToEditing() })
        case .completed, .unknown:
            message(title: "Unknown status", detail: "The proposal's status can't be read.", actionTitle: "Edit again", action: { flow.backToEditing() })
        }
    }

    // MARK: - Step-up sign-in

    private static func makeStepUp(session: WorkspaceSession) -> PageAccessStepUp {
        let origin = session.context.workspace.workspaceOrigin
        let apiBaseURL = session.context.apiBaseURL
        return PageAccessStepUp(
            signIn: {
                try await Task { @MainActor in
                    let runner = ASWebAuthenticationSessionRunner()
                    return try await OAuthSignInFlow.signIn(
                        workspaceOrigin: origin,
                        scope: OAuthSignInFlow.pageAccessProposeScope,
                        presentSession: { authorizeURL in try await runner.run(authorizeURL: authorizeURL) }
                    )
                }.value
            },
            currentUserID: { try await ProfileLenient.fetchMe(using: session.apiClient).id },
            userID: { pair in try await ProfileLenient.fetchUserID(accessToken: pair.accessToken, apiBaseURL: apiBaseURL) },
            adopt: { pair in try await session.replaceCredential(with: pair) },
            discard: { pair in await OAuthSignInFlow.revokeBestEffort(refreshToken: pair.refreshToken, workspaceOrigin: origin) },
            isUserCancellation: { ASWebAuthenticationSessionRunner.isUserCancellation($0) }
        )
    }
}
