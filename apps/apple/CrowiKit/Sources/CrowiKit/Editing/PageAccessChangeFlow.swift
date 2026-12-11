import Foundation

/// An editable copy of a page's policy: the everyone level, the role and user
/// rows, the link-share level, and whether the page should follow its parent.
/// It builds the single command a plan carries.
public struct PageAccessDraft: Sendable, Equatable {
    public struct Row: Sendable, Equatable, Hashable {
        /// `role` or `user`.
        public var principalType: String
        public var principalId: String
        public var level: String

        public init(principalType: String, principalId: String, level: String) {
            self.principalType = principalType
            self.principalId = principalId
            self.level = level
        }
    }

    /// A role the editor may add a row for.
    public struct RoleChoice: Sendable, Equatable, Hashable, Identifiable {
        public let id: String
        public let name: String
    }

    public static let roleLevels = ["read", "comment", "edit", "manage"]
    public static let everyoneLevels = ["none"] + roleLevels
    public static let userLevels = ["none"] + roleLevels
    /// A link holder never holds manage.
    public static let linkLevels = ["read", "comment", "edit"]

    public let pageId: String
    public let everyoneRoleId: String
    /// The page has a policy of its own; only then can it be set to follow its parent.
    public let hasOwnPolicy: Bool
    public var everyoneLevel: String
    public var rows: [Row]
    /// `nil`: link sharing is off.
    public var linkLevel: String?
    public var inherit: Bool

    public init(pageId: String, policy: PageAccessPolicyLenient) {
        self.pageId = pageId
        self.everyoneRoleId = policy.everyoneRoleId
        self.hasOwnPolicy = policy.policyState == "explicit"
        let everyone = policy.bindings.first { $0.principalType == "role" && $0.principalId == policy.everyoneRoleId }
        self.everyoneLevel = everyone?.level ?? "none"
        self.linkLevel = policy.bindings.first { $0.principalType == "linkClaimant" }?.level
        self.rows = policy.bindings.compactMap { binding in
            guard binding.principalType == "role" || binding.principalType == "user" else { return nil }
            if binding.principalType == "role", binding.principalId == policy.everyoneRoleId { return nil }
            return Row(principalType: binding.principalType, principalId: binding.principalId, level: binding.level)
        }
        self.inherit = false
    }

    public var canInherit: Bool { hasOwnPolicy }

    /// The bindings a replace sends. A role row at `none` is not sent (the
    /// server refuses it, and a policy that leaves a role out is the same
    /// thing); a user row at `none` is sent, because it denies that user.
    public var bindings: [PageAccessBindingLenient] {
        var result: [PageAccessBindingLenient] = []
        if everyoneLevel != "none" {
            result.append(PageAccessBindingLenient(principalType: "role", principalId: everyoneRoleId, level: everyoneLevel))
        }
        for row in rows where !(row.principalType == "role" && row.level == "none") {
            result.append(PageAccessBindingLenient(principalType: row.principalType, principalId: row.principalId, level: row.level))
        }
        if let linkLevel {
            result.append(PageAccessBindingLenient(principalType: "linkClaimant", principalId: "*", level: linkLevel))
        }
        return result
    }

    public var command: AccessChangeCommand {
        inherit ? .inherit(pageId: pageId) : .replace(pageId: pageId, bindings: bindings)
    }

    public mutating func setRow(principalType: String, principalId: String, level: String) {
        if let index = rows.firstIndex(where: { $0.principalType == principalType && $0.principalId == principalId }) {
            rows[index].level = level
        } else {
            rows.append(Row(principalType: principalType, principalId: principalId, level: level))
        }
        inherit = false
    }

    public mutating func removeRow(principalType: String, principalId: String) {
        rows.removeAll { $0.principalType == principalType && $0.principalId == principalId }
        inherit = false
    }

    /// The roles a row may be added for: the caller's own roles and the roles
    /// the current policy already names. Never the everyone role (it has its
    /// own field) and never one a row already uses.
    public func selectableRoles(myRoles: MyRolesLenient?, policy: PageAccessPolicyLenient) -> [RoleChoice] {
        var choices: [String: String] = [:]
        for role in myRoles?.roles ?? [] { choices[role.id] = role.name }
        for (id, name) in policy.roleNames { choices[id] = name }
        choices.removeValue(forKey: everyoneRoleId)
        let used = Set(rows.filter { $0.principalType == "role" }.map(\.principalId))
        return choices
            .filter { !used.contains($0.key) }
            .map { RoleChoice(id: $0.key, name: $0.value) }
            .sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
    }
}

/// The pieces of the step-up sign-in the flow cannot own: the browser
/// session, the credential store, and the identity check. The flow decides
/// the order and what to keep; these do the effects.
public struct PageAccessStepUp: Sendable {
    /// Signs in again asking for `page-access:propose` as well.
    public let signIn: @Sendable () async throws -> StoredTokenPair
    /// The user id the stored credential belongs to.
    public let currentUserID: @Sendable () async throws -> String?
    /// The user id a freshly obtained credential belongs to.
    public let userID: @Sendable (StoredTokenPair) async throws -> String?
    /// Replaces the stored credential (and revokes the one it replaces).
    public let adopt: @MainActor @Sendable (StoredTokenPair) async throws -> Void
    /// Drops a credential that will not be kept, revoking it if possible.
    public let discard: @Sendable (StoredTokenPair) async -> Void
    public let isUserCancellation: @Sendable (any Error) -> Bool

    public init(
        signIn: @escaping @Sendable () async throws -> StoredTokenPair,
        currentUserID: @escaping @Sendable () async throws -> String?,
        userID: @escaping @Sendable (StoredTokenPair) async throws -> String?,
        adopt: @escaping @MainActor @Sendable (StoredTokenPair) async throws -> Void,
        discard: @escaping @Sendable (StoredTokenPair) async -> Void,
        isUserCancellation: @escaping @Sendable (any Error) -> Bool
    ) {
        self.signIn = signIn
        self.currentUserID = currentUserID
        self.userID = userID
        self.adopt = adopt
        self.discard = discard
        self.isUserCancellation = isUserCancellation
    }
}

/// The screen-level flow of changing a page's access from the app: read the
/// page's access, edit a draft, preview the impact, store a plan, hand the
/// reader to the Web approval screen, and read the plan's state afterwards.
/// The app never changes a policy itself; it only proposes, and `apply` is
/// never called (approval and execution belong to the Web session).
@MainActor
public final class PageAccessChangeFlow: ObservableObject {
    public enum UnavailableReason: Sendable, Equatable {
        /// The server does not advertise `page-access:propose`.
        case serverCannotPropose
        case notManageable
        case loadFailed
    }

    public enum Notice: Sendable, Equatable {
        /// 429 or `PLAN_LIMIT_EXCEEDED`; `retryAt` is the server's own time when it gave one.
        case tryLater(retryAt: String?)
        /// The impact changed between the preview and the proposal; the preview is shown again.
        case impactChanged
        case differentAccount
        case permissionNotGranted
        case applied
        case failed(message: String?)
    }

    public enum State: Sendable, Equatable {
        case loading
        case unavailable(UnavailableReason)
        /// Editing (or, when `canEdit` is false, only showing) the draft.
        case ready
        case previewing
        /// The server says the credential lacks `page-access:propose`.
        case stepUpRequired
        case steppingUp
        case previewed(AccessChangePreviewLenient)
        /// `NO_ACTIONABLE_MANAGER` and similar: nothing can be proposed.
        case blocked([AccessChangeBlockerLenient])
        case creating
        /// The plan is stored; the Web approval screen is open.
        case reviewing(AccessChangePlanLenient, url: URL)
        /// The plan is stored but the server has no trusted URL to review it at.
        case reviewUnavailable(AccessChangePlanLenient)
        case readingPlan
        /// The state the plan was left in after the browser closed.
        case planStatus(AccessChangePlanLenient)
        /// The change went through and removed the caller's management of the page.
        case managementLost
    }

    public static let proposeScope = "page-access:propose"
    private static let maxPlanReads = 10

    @Published public private(set) var state: State = .loading
    @Published public private(set) var notice: Notice?
    @Published public private(set) var summary: PageAccessSummaryLenient?
    @Published public private(set) var policy: PageAccessPolicyLenient?
    @Published public private(set) var myRoles: MyRolesLenient?
    @Published public private(set) var draft: PageAccessDraft?

    public let pageId: String
    private let client: AuthenticatedAPIClient
    private let capabilities: [String]
    private let stepUp: PageAccessStepUp?
    private let makeKey: @Sendable () -> String
    private let sleep: @Sendable (TimeInterval) async -> Void
    /// One key per (command, previewDigest); reused while both stay the same.
    private var creationKey: (command: AccessChangeCommand, digest: String, key: String)?

    public init(
        pageId: String,
        client: AuthenticatedAPIClient,
        capabilities: [String],
        stepUp: PageAccessStepUp? = nil,
        makeKey: @escaping @Sendable () -> String = { UUID().uuidString.replacingOccurrences(of: "-", with: "") },
        sleep: @escaping @Sendable (TimeInterval) async -> Void = { seconds in try? await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000)) }
    ) {
        self.pageId = pageId
        self.client = client
        self.capabilities = capabilities
        self.stepUp = stepUp
        self.makeKey = makeKey
        self.sleep = sleep
    }

    /// Whether the caller manages the page (the policy is shown read-only
    /// otherwise).
    public var canManage: Bool { summary?.allowsManaging ?? false }

    /// Whether the draft may be edited: the server can take proposals and the
    /// page may hold a policy of its own (the top page may not).
    public var canEdit: Bool {
        capabilities.contains(Self.proposeScope) && canManage && summary?.ownPolicyAllowed == true && (policy?.isManager ?? false)
    }

    // MARK: - Reading

    public func load() async {
        notice = nil
        state = .loading
        do {
            let summary = try await PageAccessSummaryLenient.fetch(pageId: pageId, using: client)
            self.summary = summary
            guard summary.showsAccessEntry else {
                state = .unavailable(.notManageable)
                return
            }
            // A caller who manages the page needs the server to take
            // proposals; everyone else only reads the policy.
            if summary.allowsManaging, !capabilities.contains(Self.proposeScope) {
                state = .unavailable(.serverCannotPropose)
                return
            }
            let policy = try await PageAccessPolicyLenient.fetch(pageId: pageId, using: client)
            self.policy = policy
            draft = PageAccessDraft(pageId: pageId, policy: policy)
            guard summary.allowsManaging, policy.isManager else {
                state = .ready
                return
            }
            // The role choices are a convenience: a failed read leaves the
            // roles the policy already names.
            myRoles = try? await MyRolesLenient.fetch(using: client)
            state = .ready
        } catch let error as PageAccessLenientDecodeError {
            if case .httpError(let status) = error, status == 404 || status == 403 {
                state = .unavailable(.notManageable)
            } else {
                state = .unavailable(.loadFailed)
            }
        } catch {
            state = .unavailable(.loadFailed)
        }
    }

    // MARK: - Editing

    /// Applies an edit to the draft. Any earlier preview no longer describes
    /// what would be proposed, so the screen goes back to editing.
    public func edit(_ change: (inout PageAccessDraft) -> Void) {
        guard canEdit, var draft else { return }
        change(&draft)
        self.draft = draft
        notice = nil
        state = .ready
    }

    public func setInherit(_ inherit: Bool) {
        edit { draft in
            guard !inherit || draft.canInherit else { return }
            draft.inherit = inherit
        }
    }

    // MARK: - Preview and create

    public func requestPreview() async {
        guard canEdit, let draft else { return }
        let command = draft.command
        notice = nil
        state = .previewing
        do {
            let preview = try await AccessChangeAPI.preview(command: command, using: client)
            state = .previewed(preview)
        } catch let failure as AccessChangeFailure {
            handle(previewFailure: failure, returningTo: .ready)
        } catch {
            state = .ready
            notice = .failed(message: NetworkFailureMessage.message(for: error))
        }
    }

    /// Stores the previewed command as a plan and opens the approval screen.
    /// Only a preview the server marked approvable can be proposed.
    public func proceed() async {
        guard case .previewed(let preview) = state, preview.approvable, let draft else { return }
        let command = draft.command
        let key = idempotencyKey(for: command, digest: preview.previewDigest)
        notice = nil
        state = .creating
        do {
            let plan = try await AccessChangeAPI.create(command: command, previewDigest: preview.previewDigest, idempotencyKey: key, using: client)
            guard let raw = plan.reviewUrl, let url = URL(string: raw) else {
                state = .reviewUnavailable(plan)
                return
            }
            state = .reviewing(plan, url: url)
        } catch let failure as AccessChangeFailure {
            switch failure.code {
            case "PLAN_STALE":
                // The evaluation moved: the stored key belongs to the old
                // digest, so forget it and show the impact again.
                creationKey = nil
                notice = .impactChanged
                await requestPreview(keepingNotice: true)
            case "IDEMPOTENCY_KEY_CONFLICT":
                // The key rules make this impossible; it is a bug, not a
                // reason to mint another key.
                state = .previewed(preview)
                notice = .failed(message: failure.message)
            default:
                handle(previewFailure: failure, returningTo: .previewed(preview))
            }
        } catch {
            state = .previewed(preview)
            notice = .failed(message: NetworkFailureMessage.message(for: error))
        }
    }

    private func requestPreview(keepingNotice: Bool) async {
        let kept = notice
        await requestPreview()
        if keepingNotice, notice == nil { notice = kept }
    }

    private func idempotencyKey(for command: AccessChangeCommand, digest: String) -> String {
        if let existing = creationKey, existing.command == command, existing.digest == digest {
            return existing.key
        }
        let key = makeKey()
        creationKey = (command, digest, key)
        return key
    }

    private func handle(previewFailure failure: AccessChangeFailure, returningTo fallback: State) {
        switch (failure.status, failure.code) {
        case (403, "INSUFFICIENT_SCOPE") where failure.requiredScope == Self.proposeScope:
            state = .stepUpRequired
        case (429, _), (_, "PLAN_LIMIT_EXCEEDED"), (_, "RATE_LIMITED"):
            state = fallback
            notice = .tryLater(retryAt: failure.retryAt)
        case (422, "NO_ACTIONABLE_MANAGER"):
            state = .blocked(failure.blockers)
        default:
            state = fallback
            notice = .failed(message: failure.message)
        }
    }

    /// Goes back from a previewed or finished attempt to editing the draft.
    public func backToEditing() {
        notice = nil
        state = .ready
    }

    // MARK: - Step-up sign-in

    /// Signs in again with `page-access:propose` and, only when it is the same
    /// person, swaps the stored credential and previews again. Declining the
    /// consent screen, or backing out of it, keeps the credential as it is.
    public func beginStepUp() async {
        guard let stepUp, case .stepUpRequired = state else { return }
        notice = nil
        state = .steppingUp
        let pair: StoredTokenPair
        do {
            pair = try await stepUp.signIn()
        } catch {
            state = .ready
            if error as? OAuthSignInFlow.SignInError == .accessDenied {
                notice = .permissionNotGranted
            } else if !stepUp.isUserCancellation(error) {
                notice = .failed(message: NetworkFailureMessage.message(for: error))
            }
            return
        }
        // The sign-in sheet starts without cookies, so it can land on another account.
        let current: String?
        let next: String?
        do {
            current = try await stepUp.currentUserID()
            next = try await stepUp.userID(pair)
        } catch {
            await stepUp.discard(pair)
            state = .ready
            notice = .failed(message: NetworkFailureMessage.message(for: error))
            return
        }
        guard let current, let next, current == next else {
            await stepUp.discard(pair)
            state = .ready
            notice = .differentAccount
            return
        }
        do {
            try await stepUp.adopt(pair)
        } catch {
            await stepUp.discard(pair)
            state = .ready
            notice = .failed(message: NetworkFailureMessage.message(for: error))
            return
        }
        await requestPreview()
    }

    // MARK: - After the approval screen

    /// The in-app browser closed: read where the plan stands.
    public func reviewDismissed() async {
        guard case .reviewing(let plan, _) = state else { return }
        await readPlan(planId: plan.planId)
    }

    /// Opens the approval screen again for a plan still waiting for approval.
    public func reopenReview() {
        guard case .planStatus(let plan) = state, plan.state == .proposed,
            let raw = plan.reviewUrl, let url = URL(string: raw)
        else { return }
        state = .reviewing(plan, url: url)
    }

    private func readPlan(planId: String) async {
        state = .readingPlan
        var reads = 0
        while true {
            reads += 1
            let plan: AccessChangePlanLenient
            do {
                plan = try await AccessChangeAPI.read(planId: planId, using: client)
            } catch let failure as AccessChangeFailure {
                if failure.status == 429, reads < Self.maxPlanReads {
                    await sleep(Self.waitSeconds(until: failure.retryAt))
                    continue
                }
                state = .ready
                notice = failure.status == 429 ? .tryLater(retryAt: failure.retryAt) : .failed(message: failure.message)
                return
            } catch {
                state = .ready
                notice = .failed(message: NetworkFailureMessage.message(for: error))
                return
            }
            if plan.state == .executing, reads < Self.maxPlanReads {
                await sleep(Self.waitSeconds(until: plan.retryAt))
                continue
            }
            if plan.state == .completed {
                await reloadAfterCompletion()
            } else {
                state = .planStatus(plan)
            }
            return
        }
    }

    /// Reads the page's access again after a completed change. A change that
    /// removed the caller's own management leaves a reader-shaped policy or a
    /// 404, and the editor is not shown again.
    private func reloadAfterCompletion() async {
        do {
            let summary = try await PageAccessSummaryLenient.fetch(pageId: pageId, using: client)
            self.summary = summary
            guard summary.allowsManaging else {
                state = .managementLost
                return
            }
            let policy = try await PageAccessPolicyLenient.fetch(pageId: pageId, using: client)
            guard policy.isManager else {
                state = .managementLost
                return
            }
            self.policy = policy
            draft = PageAccessDraft(pageId: pageId, policy: policy)
            creationKey = nil
            state = .ready
            notice = .applied
        } catch let error as PageAccessLenientDecodeError {
            if case .httpError(let status) = error, status == 404 || status == 403 {
                state = .managementLost
            } else {
                state = .ready
                notice = .failed(message: nil)
            }
        } catch {
            state = .ready
            notice = .failed(message: NetworkFailureMessage.message(for: error))
        }
    }

    private static func waitSeconds(until retryAt: String?) -> TimeInterval {
        guard let retryAt, let date = ISO8601DateFormatter.withFractionalSeconds.date(from: retryAt) ?? ISO8601DateFormatter().date(from: retryAt) else {
            return 2
        }
        return min(max(date.timeIntervalSinceNow, 1), 30)
    }
}

extension ISO8601DateFormatter {
    fileprivate static let withFractionalSeconds: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter
    }()
}
