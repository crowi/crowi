import Foundation
import XCTest

@testable import CrowiKit

/// `feature-ios-page-access-change` — the page-access screen's flow: entry
/// visibility, the commands a draft builds, the step-up sign-in, the preview
/// and create calls (idempotency key, digest), the approval-screen hand-off,
/// and the plan's state afterwards.
final class PageAccessChangeFlowTests: XCTestCase {
    private let pageId = "aaaaaaaaaaaaaaaaaaaaaaaa"
    private let everyone = "eeeeeeeeeeeeeeeeeeeeeeee"
    private let roleA = "111111111111111111111111"
    private let roleB = "222222222222222222222222"
    private let roleFromPolicy = "333333333333333333333333"
    private let userId = "444444444444444444444444"
    private let proposeCaps = ["pages", "page-access:propose"]

    // MARK: - Fixtures

    private func summaryJSON(mode: String = "model", canManage: Bool = true, ownPolicyAllowed: Bool = true) -> Data {
        if mode != "model" {
            return Data(#"{ "authorityMode": "\#(mode)", "canManage": false, "accountLevel": null }"#.utf8)
        }
        return Data(#"{ "authorityMode": "model", "canManage": \#(canManage), "ownPolicyAllowed": \#(ownPolicyAllowed), "policyState": "explicit" }"#.utf8)
    }

    private func policyJSON(view: String = "manager", state: String = "explicit") -> Data {
        Data("""
            { "view": "\(view)", "policyState": "\(state)", "everyoneRoleId": "\(everyone)",
              "bindings": [
                { "principalType": "role", "principalId": "\(everyone)", "level": "read" },
                { "principalType": "role", "principalId": "\(roleFromPolicy)", "level": "edit" },
                { "principalType": "user", "principalId": "\(userId)", "level": "none" },
                { "principalType": "linkClaimant", "principalId": "*", "level": "read" }
              ],
              "roleNames": { "\(roleFromPolicy)": "Policy role" },
              "userNames": { "\(userId)": { "name": "Una", "username": "una" } } }
            """.utf8)
    }

    private let myRolesJSON = Data(#"{ "roles": [ { "id": "111111111111111111111111", "name": "Eng" }, { "id": "222222222222222222222222", "name": "Ops" } ], "implicitRoles": [ { "id": "eeeeeeeeeeeeeeeeeeeeeeee", "name": "Everyone" } ] }"#.utf8)

    private func previewJSON(approvable: Bool = true, digest: String = "digest-1", expands: Bool = false, linkChange: String = "unchanged") -> Data {
        Data("""
            { "hasChanges": true, "approvable": \(approvable), "previewDigest": "\(digest)",
              "risk": { "expands": \(expands), "contracts": false, "changesInheritance": false, "proposerLosesManage": null },
              "impact": { "counts": { "usersLosingRead": 2, "usersGainingRead": 0, "governedPageCount": 5 },
                "blockers": \(approvable ? "[]" : #"[ { "code": "IMPACT_INCOMPLETE", "limit": "pages" } ]"#),
                "pages": [ { "pageId": "\(pageId)", "path": "/team" } ], "hiddenCount": 0 },
              "diff": { "kind": "page-policy", "linkShare": { "before": null, "after": null, "change": "\(linkChange)", "explanation": null } } }
            """.utf8)
    }

    private func planJSON(state: String = "proposed", reviewUrl: String? = "https://wiki.example.com/_access-change-plans/p1", planId: String = "bbbbbbbbbbbbbbbbbbbbbbbb") -> Data {
        let url = reviewUrl.map { "\"\($0)\"" } ?? "null"
        return Data(#"{ "planId": "\#(planId)", "state": "\#(state)", "reviewUrl": \#(url), "expiresAt": "2026-12-09T00:00:00.000Z", "execution": null }"#.utf8)
    }

    private func errorJSON(_ code: String, details: String = "") -> Data {
        Data(#"{ "error": { "code": "\#(code)", "message": "m" \#(details) } }"#.utf8)
    }

    private struct Script {
        var summary: Data
        var policy: Data
        var preview: (Int, Data)
        var create: (Int, Data)
        var plan: [(Int, Data)] = []
    }

    @MainActor
    private func makeFlow(
        script: Script,
        recorder: WireRecorder,
        capabilities: [String]? = nil,
        stepUp: PageAccessStepUp? = nil,
        keys: KeyBox = KeyBox()
    ) -> PageAccessChangeFlow {
        let remaining = PlanQueue(script.plan)
        let client = makeWireRecordedClient(recorder: recorder) { [pageId] request in
            let path = request.path ?? ""
            if path == "/pages/\(pageId)/access/summary" { return (200, script.summary) }
            if path == "/pages/\(pageId)/access/policy" { return (200, script.policy) }
            if path == "/me/roles" { return (200, self.myRolesJSON) }
            if path == "/access-change-plans/preview" { return script.preview }
            if path == "/access-change-plans", request.method == .post { return script.create }
            if path.hasPrefix("/access-change-plans/") { return remaining.next() }
            return (404, Data())
        }
        return PageAccessChangeFlow(
            pageId: pageId,
            client: client,
            capabilities: { [proposeCaps] in capabilities ?? proposeCaps },
            stepUp: stepUp,
            makeKey: { keys.next() },
            sleep: { _ in }
        )
    }

    final class KeyBox: @unchecked Sendable {
        private let lock = NSLock()
        private var count = 0
        func next() -> String {
            lock.lock()
            defer { lock.unlock() }
            count += 1
            return String(format: "key-%016d", count)
        }
    }

    final class PlanQueue: @unchecked Sendable {
        private let lock = NSLock()
        private var items: [(Int, Data)]
        init(_ items: [(Int, Data)]) { self.items = items }
        func next() -> (Int, Data) {
            lock.lock()
            defer { lock.unlock() }
            return items.isEmpty ? (404, Data()) : items.removeFirst()
        }
    }

    private func standardScript(plan: [(Int, Data)] = []) -> Script {
        Script(summary: summaryJSON(), policy: policyJSON(), preview: (200, previewJSON()), create: (201, planJSON()), plan: plan)
    }

    // MARK: - AC-4

    @MainActor
    func testEntryShownToEveryReaderUnderRbac() throws {
        XCTAssertTrue(try PageAccessSummaryLenient.decode(summaryJSON()).showsAccessEntry)
        XCTAssertTrue(try PageAccessSummaryLenient.decode(summaryJSON(canManage: false)).showsAccessEntry)
        XCTAssertFalse(try PageAccessSummaryLenient.decode(summaryJSON(canManage: false)).allowsManaging)
        XCTAssertTrue(try PageAccessSummaryLenient.decode(summaryJSON()).allowsManaging)
        XCTAssertFalse(try PageAccessSummaryLenient.decode(summaryJSON(mode: "legacy")).showsAccessEntry)
    }

    func testInheritanceSourceForANewChild() throws {
        let inherited = try PageAccessSummaryLenient.decode(Data(#"{ "authorityMode": "model", "canManage": false, "policyState": "inherited", "inheritedFrom": { "kind": "page", "path": "/team" } }"#.utf8))
        XCTAssertEqual(inherited.inheritanceSourcePath(originPath: "/team/eng"), "/team")
        let root = try PageAccessSummaryLenient.decode(Data(#"{ "authorityMode": "model", "canManage": false, "policyState": "inherited", "inheritedFrom": { "kind": "root", "path": null } }"#.utf8))
        XCTAssertNil(root.inheritanceSourcePath(originPath: "/team/eng"))
        XCTAssertEqual(try PageAccessSummaryLenient.decode(summaryJSON()).inheritanceSourcePath(originPath: "/team/eng"), "/team/eng")
        XCTAssertNil(try PageAccessSummaryLenient.decode(summaryJSON(mode: "legacy")).inheritanceSourcePath(originPath: "/team/eng"))
    }

    @MainActor
    func testReadOnlyAccessForNonManagers() async {
        var script = standardScript()
        script.summary = summaryJSON(canManage: false)
        script.policy = policyJSON(view: "reader")
        let recorder = WireRecorder()
        // A non-manager reads the policy even when the server takes no proposals.
        let flow = makeFlow(script: script, recorder: recorder, capabilities: ["pages"])
        await flow.load()
        XCTAssertEqual(flow.state, .ready)
        XCTAssertFalse(flow.canEdit)
        XCTAssertFalse(flow.canManage)
        XCTAssertNotNil(flow.draft, "the read-only sections render from the policy")
        await flow.requestPreview()
        XCTAssertEqual(flow.state, .ready)
        XCTAssertFalse(recorder.requests.contains { $0.path == "/access-change-plans/preview" })

        // A manager keeps the editor.
        let manager = makeFlow(script: standardScript(), recorder: WireRecorder())
        await manager.load()
        XCTAssertEqual(manager.state, .ready)
        XCTAssertTrue(manager.canEdit)
        XCTAssertTrue(manager.canManage)
    }

    @MainActor
    func testServerWithoutProposeCapabilityShowsTheAccessReadOnly() async {
        let recorder = WireRecorder()
        let flow = makeFlow(script: standardScript(), recorder: recorder, capabilities: ["pages"])
        await flow.load()
        XCTAssertEqual(flow.state, .ready)
        XCTAssertTrue(flow.canManage)
        XCTAssertFalse(flow.serverTakesProposals)
        XCTAssertFalse(flow.canEdit)
        XCTAssertNotNil(flow.draft, "the manager still sees who has access")
        await flow.requestPreview()
        XCTAssertFalse(recorder.requests.contains { $0.path == "/access-change-plans/preview" })
    }

    @MainActor
    func testUnknownCapabilitiesAreNotReportedAsAnOldServer() async {
        let summary = summaryJSON()
        let client = makeWireRecordedClient(recorder: WireRecorder()) { _ in (200, summary) }
        let flow = PageAccessChangeFlow(pageId: pageId, client: client, capabilities: { nil })
        await flow.load()
        XCTAssertEqual(flow.state, .unavailable(.loadFailed))
    }

    @MainActor
    func testTopPageIsShownButNotEditable() async {
        var script = standardScript()
        script.summary = summaryJSON(ownPolicyAllowed: false)
        let flow = makeFlow(script: script, recorder: WireRecorder())
        await flow.load()
        XCTAssertEqual(flow.state, .ready)
        XCTAssertFalse(flow.canEdit)
        await flow.requestPreview()
        XCTAssertEqual(flow.state, .ready, "no preview is requested for a page that cannot hold its own policy")
    }

    @MainActor
    func testNonManagerAndReaderViewAreNotEditable() async {
        var script = standardScript()
        script.summary = summaryJSON(canManage: false)
        let notManager = makeFlow(script: script, recorder: WireRecorder())
        await notManager.load()
        XCTAssertEqual(notManager.state, .ready)
        XCTAssertFalse(notManager.canEdit)

        script = standardScript()
        script.policy = policyJSON(view: "reader")
        let reader = makeFlow(script: script, recorder: WireRecorder())
        await reader.load()
        XCTAssertEqual(reader.state, .ready)
        XCTAssertFalse(reader.canEdit)
    }

    // MARK: - AC-5

    @MainActor
    func testDraftBuildsReplaceAndInheritCommands() async throws {
        let flow = makeFlow(script: standardScript(), recorder: WireRecorder())
        await flow.load()
        let policy = try XCTUnwrap(flow.policy)
        var draft = try XCTUnwrap(flow.draft)

        // The role at none is not sent; the user at none is.
        draft.setRow(principalType: "role", principalId: roleFromPolicy, level: "none")
        draft.setRow(principalType: "role", principalId: roleA, level: "comment")
        XCTAssertEqual(
            draft.command,
            .replace(pageId: pageId, bindings: [
                PageAccessBindingLenient(principalType: "role", principalId: everyone, level: "read"),
                PageAccessBindingLenient(principalType: "user", principalId: userId, level: "none"),
                PageAccessBindingLenient(principalType: "role", principalId: roleA, level: "comment"),
                PageAccessBindingLenient(principalType: "linkClaimant", principalId: "*", level: "read"),
            ])
        )
        draft.everyoneLevel = "none"
        draft.linkLevel = nil
        XCTAssertFalse(draft.bindings.contains { $0.principalId == everyone || $0.principalType == "linkClaimant" })

        XCTAssertTrue(draft.canInherit)
        draft.inherit = true
        XCTAssertEqual(draft.command, .inherit(pageId: pageId))

        // Only my roles and the roles the policy names can be chosen.
        let fresh = try XCTUnwrap(flow.draft)
        let choices = fresh.selectableRoles(myRoles: flow.myRoles, policy: policy).map(\.id)
        XCTAssertEqual(Set(choices), [roleA, roleB], "the policy's own role already has a row, the everyone role has its own field")
        var removed = fresh
        removed.removeRow(principalType: "role", principalId: roleFromPolicy)
        XCTAssertEqual(Set(removed.selectableRoles(myRoles: flow.myRoles, policy: policy).map(\.id)), [roleA, roleB, roleFromPolicy])
    }

    @MainActor
    func testInheritedPageCannotBeSetToInherit() async throws {
        var script = standardScript()
        script.policy = policyJSON(state: "inherited")
        let flow = makeFlow(script: script, recorder: WireRecorder())
        await flow.load()
        XCTAssertEqual(flow.draft?.canInherit, false)
        flow.setInherit(true)
        XCTAssertEqual(flow.draft?.inherit, false)
    }

    // MARK: - AC-6

    private final class StepUpScript: @unchecked Sendable {
        private let lock = NSLock()
        var signIns = 0
        var adopted: [StoredTokenPair] = []
        var discarded: [StoredTokenPair] = []
        var signInResult: Result<StoredTokenPair, any Error>
        var newUser: String?
        init(signInResult: Result<StoredTokenPair, any Error>, newUser: String?) {
            self.signInResult = signInResult
            self.newUser = newUser
        }
        func record(_ body: () -> Void) {
            lock.lock()
            body()
            lock.unlock()
        }
    }

    private let newPair = StoredTokenPair(accessToken: "at-new", refreshToken: "rt-new", expiresAt: Date().addingTimeInterval(3600))

    private func stepUp(_ script: StepUpScript) -> PageAccessStepUp {
        PageAccessStepUp(
            signIn: {
                script.record { script.signIns += 1 }
                return try script.signInResult.get()
            },
            currentUserID: { "user-1" },
            userID: { _ in script.newUser },
            adopt: { pair in script.record { script.adopted.append(pair) } },
            discard: { pair in script.record { script.discarded.append(pair) } },
            isUserCancellation: { ($0 as? CancellationError) != nil }
        )
    }

    private func insufficientScopeScript() -> Script {
        var script = standardScript()
        script.preview = (403, errorJSON("INSUFFICIENT_SCOPE", details: #", "details": { "requiredScope": "page-access:propose" }"#))
        return script
    }

    @MainActor
    func testInsufficientScopeLeadsToStepUp() async throws {
        // Same account: the credential is replaced and the preview runs again.
        var script = insufficientScopeScript()
        let steps = StepUpScript(signInResult: .success(newPair), newUser: "user-1")
        let recorder = WireRecorder()
        var flow = makeFlow(script: script, recorder: recorder, stepUp: stepUp(steps))
        await flow.load()
        await flow.requestPreview()
        XCTAssertEqual(flow.state, .stepUpRequired)
        await flow.beginStepUp()
        XCTAssertEqual(steps.adopted, [newPair])
        XCTAssertEqual(recorder.requests.filter { $0.path == "/access-change-plans/preview" }.count, 2, "preview runs again after the swap")

        // Another account: the new pair is dropped and nothing is replaced.
        let other = StepUpScript(signInResult: .success(newPair), newUser: "user-2")
        flow = makeFlow(script: script, recorder: WireRecorder(), stepUp: stepUp(other))
        await flow.load()
        await flow.requestPreview()
        await flow.beginStepUp()
        XCTAssertEqual(other.adopted, [])
        XCTAssertEqual(other.discarded, [newPair])
        XCTAssertEqual(flow.notice, .differentAccount)
        XCTAssertEqual(flow.state, .ready)

        // Declined consent and a closed sheet both leave the credential alone.
        let denied = StepUpScript(signInResult: .failure(OAuthSignInFlow.SignInError.accessDenied), newUser: nil)
        flow = makeFlow(script: script, recorder: WireRecorder(), stepUp: stepUp(denied))
        await flow.load()
        await flow.requestPreview()
        await flow.beginStepUp()
        XCTAssertEqual(denied.adopted, [])
        XCTAssertEqual(flow.notice, .permissionNotGranted)
        XCTAssertEqual(flow.state, .ready)

        let cancelled = StepUpScript(signInResult: .failure(CancellationError()), newUser: nil)
        flow = makeFlow(script: script, recorder: WireRecorder(), stepUp: stepUp(cancelled))
        await flow.load()
        await flow.requestPreview()
        await flow.beginStepUp()
        XCTAssertEqual(cancelled.adopted, [])
        XCTAssertNil(flow.notice)
        XCTAssertEqual(flow.state, .ready)

        // A 403 for another scope is not a step-up.
        script.preview = (403, errorJSON("INSUFFICIENT_SCOPE", details: #", "details": { "requiredScope": "roles:propose" }"#))
        let steps2 = StepUpScript(signInResult: .success(newPair), newUser: "user-1")
        flow = makeFlow(script: script, recorder: WireRecorder(), stepUp: stepUp(steps2))
        await flow.load()
        await flow.requestPreview()
        XCTAssertEqual(flow.state, .ready)
        XCTAssertEqual(steps2.signIns, 0)
        if case .failed = flow.notice {} else { XCTFail("expected a failure notice, got \(String(describing: flow.notice))") }
    }

    // MARK: - AC-7

    @MainActor
    func testUnapprovablePreviewBlocksProceed() async throws {
        var script = standardScript()
        script.preview = (200, previewJSON(approvable: false))
        let recorder = WireRecorder()
        let flow = makeFlow(script: script, recorder: recorder)
        await flow.load()
        await flow.requestPreview()
        guard case .previewed(let preview) = flow.state else { return XCTFail("expected previewed, got \(flow.state)") }
        XCTAssertFalse(preview.approvable)
        XCTAssertEqual(preview.blockers.first?.code, "IMPACT_INCOMPLETE")
        await flow.proceed()
        XCTAssertFalse(recorder.requests.contains { $0.path == "/access-change-plans" }, "no plan is created for an unapprovable preview")

        // The widening flags come from the server's answer.
        let wide = try AccessChangePreviewLenient.decode(previewJSON(expands: true, linkChange: "enabled"))
        XCTAssertTrue(wide.expands)
        XCTAssertEqual(wide.linkShareChange, "enabled")

        script.preview = (422, errorJSON("NO_ACTIONABLE_MANAGER", details: #", "details": { "blockers": [ { "code": "NO_ACTIONABLE_MANAGER", "reason": "transition" } ] }"#))
        let blocked = makeFlow(script: script, recorder: WireRecorder())
        await blocked.load()
        await blocked.requestPreview()
        XCTAssertEqual(blocked.state, .blocked([AccessChangeBlockerLenient(code: "NO_ACTIONABLE_MANAGER", reason: "transition")]))
    }

    // MARK: - AC-8

    @MainActor
    func testCreateSendsStableIdempotencyKeyAndDigest() async throws {
        var script = standardScript()
        script.create = (429, errorJSON("RATE_LIMITED", details: #", "details": { "retryAt": "2026-12-08T10:00:00.000Z" }"#))
        let recorder = WireRecorder()
        let keys = KeyBox()
        let flow = makeFlow(script: script, recorder: recorder, keys: keys)
        await flow.load()
        await flow.requestPreview()
        await flow.proceed()
        XCTAssertEqual(flow.notice, .tryLater(retryAt: "2026-12-08T10:00:00.000Z"))
        guard case .previewed = flow.state else { return XCTFail("a rate limit keeps the preview, got \(flow.state)") }
        await flow.proceed()

        let creates = recorder.requests.filter { $0.path == "/access-change-plans" }
        XCTAssertEqual(creates.count, 2)
        let firstKey = creates[0].headerFields[.init("Idempotency-Key")!]
        XCTAssertEqual(firstKey, "key-0000000000000001")
        XCTAssertEqual(creates[1].headerFields[.init("Idempotency-Key")!], firstKey, "a resend of the same (command, digest) reuses the key")
        let body = try XCTUnwrap(creates[0].jsonObject)
        XCTAssertEqual(body["previewDigest"] as? String, "digest-1")
        XCTAssertEqual((body["command"] as? [String: Any])?["kind"] as? String, "page-policy.replace")
    }

    @MainActor
    func testPlanStaleStartsOverWithNewKey() async throws {
        let stale = (409, errorJSON("PLAN_STALE"))
        let counter = CallCounter()
        let recorder = WireRecorder()
        let keys = KeyBox()
        let client = makeWireRecordedClient(recorder: recorder) { [pageId] request in
            let path = request.path ?? ""
            if path == "/pages/\(pageId)/access/summary" { return (200, self.summaryJSON()) }
            if path == "/pages/\(pageId)/access/policy" { return (200, self.policyJSON()) }
            if path == "/me/roles" { return (200, self.myRolesJSON) }
            if path == "/access-change-plans/preview" { return (200, self.previewJSON(digest: "digest-\(counter.bump())")) }
            return counter.createCalls == 0 ? { counter.createCalls += 1; return stale }() : (201, self.planJSON())
        }
        let flow = PageAccessChangeFlow(pageId: pageId, client: client, capabilities: { [proposeCaps] in proposeCaps }, makeKey: { keys.next() }, sleep: { _ in })
        await flow.load()
        await flow.requestPreview()
        await flow.proceed()
        XCTAssertEqual(flow.notice, .impactChanged)
        guard case .previewed(let second) = flow.state else { return XCTFail("expected a fresh preview, got \(flow.state)") }
        XCTAssertEqual(second.previewDigest, "digest-2")
        await flow.proceed()
        let creates = recorder.requests.filter { $0.path == "/access-change-plans" }
        XCTAssertEqual(creates.count, 2)
        XCTAssertNotEqual(creates[0].headerFields[.init("Idempotency-Key")!], creates[1].headerFields[.init("Idempotency-Key")!])
        XCTAssertEqual(creates[1].jsonObject?["previewDigest"] as? String, "digest-2")
    }

    final class CallCounter: @unchecked Sendable {
        private let lock = NSLock()
        private var previews = 0
        var createCalls = 0
        private var planReads = 0
        func bumpPlanRead() -> Int {
            lock.lock()
            defer { lock.unlock() }
            planReads += 1
            return planReads
        }
        func bump() -> Int {
            lock.lock()
            defer { lock.unlock() }
            previews += 1
            return previews
        }
    }

    @MainActor
    func testPlanLimitAndKeyConflictAreReportedWithoutNewKey() async throws {
        var script = standardScript()
        script.create = (429, errorJSON("PLAN_LIMIT_EXCEEDED"))
        var flow = makeFlow(script: script, recorder: WireRecorder())
        await flow.load()
        await flow.requestPreview()
        await flow.proceed()
        XCTAssertEqual(flow.notice, .tryLater(retryAt: nil))

        script.create = (409, errorJSON("IDEMPOTENCY_KEY_CONFLICT"))
        let recorder = WireRecorder()
        flow = makeFlow(script: script, recorder: recorder)
        await flow.load()
        await flow.requestPreview()
        await flow.proceed()
        if case .failed = flow.notice {} else { XCTFail("expected a generic failure, got \(String(describing: flow.notice))") }
        await flow.proceed()
        let keys = recorder.requests.filter { $0.path == "/access-change-plans" }.compactMap { $0.headerFields[.init("Idempotency-Key")!] }
        XCTAssertEqual(Set(keys).count, 1, "a conflict never mints another key")
    }

    // MARK: - AC-9

    @MainActor
    func testReviewUrlOpensOrExplains() async throws {
        let flow = makeFlow(script: standardScript(), recorder: WireRecorder())
        await flow.load()
        await flow.requestPreview()
        await flow.proceed()
        guard case .reviewing(_, let url) = flow.state else { return XCTFail("expected reviewing, got \(flow.state)") }
        XCTAssertEqual(url.absoluteString, "https://wiki.example.com/_access-change-plans/p1")

        var script = standardScript()
        script.create = (201, planJSON(reviewUrl: nil))
        let none = makeFlow(script: script, recorder: WireRecorder())
        await none.load()
        await none.requestPreview()
        await none.proceed()
        guard case .reviewUnavailable = none.state else { return XCTFail("expected reviewUnavailable, got \(none.state)") }
    }

    // MARK: - AC-10

    @MainActor
    private func flowAfterCreate(plans: [(Int, Data)], summaryAfter: Data? = nil, recorder: WireRecorder = WireRecorder()) async -> PageAccessChangeFlow {
        let script = standardScript(plan: plans)
        let counter = CallCounter()
        let client = makeWireRecordedClient(recorder: recorder) { [pageId] request in
            let path = request.path ?? ""
            if path == "/pages/\(pageId)/access/summary" {
                counter.createCalls += 1
                return (200, counter.createCalls > 1 ? (summaryAfter ?? script.summary) : script.summary)
            }
            if path == "/pages/\(pageId)/access/policy" { return (200, self.policyJSON()) }
            if path == "/me/roles" { return (200, self.myRolesJSON) }
            if path == "/access-change-plans/preview" { return (200, self.previewJSON()) }
            if path == "/access-change-plans" { return (201, self.planJSON()) }
            return plans.isEmpty ? (404, Data()) : self.nextPlan(counter, plans)
        }
        let flow = PageAccessChangeFlow(pageId: pageId, client: client, capabilities: { [proposeCaps] in proposeCaps }, sleep: { _ in })
        await flow.load()
        await flow.requestPreview()
        await flow.proceed()
        return flow
    }

    private func nextPlan(_ counter: CallCounter, _ plans: [(Int, Data)]) -> (Int, Data) {
        let index = min(counter.bumpPlanRead(), plans.count) - 1
        return plans[index]
    }

    @MainActor
    func testPlanStateAfterReview() async throws {
        // completed: the page's access is read again and the editor comes back.
        var recorder = WireRecorder()
        var flow = await flowAfterCreate(plans: [(200, planJSON(state: "completed"))], recorder: recorder)
        await flow.reviewDismissed()
        XCTAssertEqual(flow.state, .ready)
        XCTAssertEqual(flow.notice, .applied)
        XCTAssertEqual(recorder.requests.filter { $0.path == "/pages/\(pageId)/access/summary" }.count, 2)
        XCTAssertFalse(recorder.requests.contains { $0.path?.hasSuffix("/apply") == true }, "apply is never called")

        // completed but the caller lost management: no editor.
        flow = await flowAfterCreate(plans: [(200, planJSON(state: "completed"))], summaryAfter: summaryJSON(canManage: false))
        await flow.reviewDismissed()
        XCTAssertEqual(flow.state, .managementLost)

        // proposed: waiting, and the approval screen can be opened again.
        flow = await flowAfterCreate(plans: [(200, planJSON(state: "proposed"))])
        await flow.reviewDismissed()
        guard case .planStatus(let waiting) = flow.state else { return XCTFail("expected planStatus, got \(flow.state)") }
        XCTAssertEqual(waiting.state, .proposed)
        flow.reopenReview()
        guard case .reviewing = flow.state else { return XCTFail("expected reviewing, got \(flow.state)") }

        // rejected / expired / stale / failed: editing can start over.
        for raw in ["rejected", "expired", "stale", "failed"] {
            flow = await flowAfterCreate(plans: [(200, planJSON(state: raw))])
            await flow.reviewDismissed()
            guard case .planStatus(let plan) = flow.state else { return XCTFail("expected planStatus for \(raw), got \(flow.state)") }
            XCTAssertEqual(plan.state, AccessChangePlanState(raw: raw))
            flow.backToEditing()
            XCTAssertEqual(flow.state, .ready)
        }

        // executing: read again; a 429 waits and reads again.
        recorder = WireRecorder()
        flow = await flowAfterCreate(
            plans: [(200, planJSON(state: "executing")), (429, errorJSON("RATE_LIMITED")), (200, planJSON(state: "failed"))],
            recorder: recorder
        )
        await flow.reviewDismissed()
        guard case .planStatus(let final) = flow.state else { return XCTFail("expected planStatus, got \(flow.state)") }
        XCTAssertEqual(final.state, .failed)
        XCTAssertEqual(recorder.requests.filter { $0.method == .get && $0.path?.hasPrefix("/access-change-plans/") == true }.count, 3)

        // A state this build does not know is not mistaken for a known one.
        flow = await flowAfterCreate(plans: [(200, planJSON(state: "archived"))])
        await flow.reviewDismissed()
        guard case .planStatus(let unknown) = flow.state else { return XCTFail("expected planStatus, got \(flow.state)") }
        XCTAssertEqual(unknown.state, .unknown("archived"))
    }
}
