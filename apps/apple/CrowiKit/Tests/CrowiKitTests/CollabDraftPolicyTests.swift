import Foundation
import Testing

@testable import CrowiKit

@Suite("Collab draft policy")
struct CollabDraftPolicyTests {
    private let delivered = CollabEditorMessage.sync(synced: true, unsent: false, text: nil)

    private func policy(wrote: Bool) -> CollabDraftPolicy {
        var policy = CollabDraftPolicy()
        _ = policy.note(.ready(length: 0))
        if wrote { policy.noteDraftWritten() }
        return policy
    }

    /// `#expect` can't call a mutating method itself.
    private func deletes(_ draft: inout CollabDraftPolicy, _ message: CollabEditorMessage) -> Bool {
        draft.note(message)
    }

    @Test func aDraftWrittenOnTheWayOutIsDeletedOnceDelivered() {
        var draft = policy(wrote: true)

        #expect(!deletes(&draft, .sync(synced: false, unsent: false, text: nil)))
        #expect(!deletes(&draft, .sync(synced: true, unsent: true, text: "typed")))
        #expect(deletes(&draft, delivered))
        #expect(!deletes(&draft, delivered))
    }

    @Test(arguments: [
        CollabEditorMessage.ready(length: 0),
        .diverged(text: "mine"),
        .stopped(reason: .revoked, text: "body", keep: false),
    ])
    func anotherDocumentsOrAnInterruptedDraftStays(message: CollabEditorMessage) {
        var draft = policy(wrote: true)

        #expect(!deletes(&draft, message))
        #expect(!deletes(&draft, delivered))
    }

    @Test func aDraftReadOnOpeningIsNotDeletedByTheNewDocument() {
        var draft = policy(wrote: false)

        #expect(!deletes(&draft, delivered))
    }

    @Test func nothingIsWrittenOrDeletedWhileAChoiceIsPending() {
        var draft = policy(wrote: true)
        draft.noteDialogPresented()

        #expect(!draft.canWriteDraft)
        #expect(!deletes(&draft, delivered))

        draft.noteDialogResolved()
        #expect(draft.canWriteDraft)
        #expect(!deletes(&draft, delivered))
    }

    @Test(arguments: [
        (false, .connected, 0, .close),
        (false, .disconnected, 0, .close),
        (true, .connected, 0, .wait),
        (true, .connected, 1499, .wait),
        (true, .connected, 1500, .writeDraftThenClose),
        (true, .connecting, 0, .writeDraftThenClose),
        (true, .disconnected, 0, .writeDraftThenClose),
    ] as [(Bool, CollabEditorConnection, Int, CollabCloseStep)])
    func closingWaitsOnlyWhileTheTextCanStillArrive(
        unsent: Bool, connection: CollabEditorConnection, milliseconds: Int, expected: CollabCloseStep
    ) {
        let step = CollabDraftPolicy.closeStep(
            hasUnsentText: unsent, connection: connection, waited: .milliseconds(milliseconds))

        #expect(step == expected)
    }

    @Test func textThatArrivesWhileClosingWaitsLeavesNoDraft() {
        let base = FileManager.default.temporaryDirectory.appendingPathComponent("unsent-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: base) }
        let pageId = "0123456789abcdef01234567"
        var state = CollabEditorState()
        state.apply(.status(.connected))
        state.apply(.sync(synced: true, unsent: true, text: "typed"))

        /// What the screen does with each step: only giving up writes the text.
        func close(after waited: Duration) -> CollabCloseStep {
            let step = CollabDraftPolicy.closeStep(
                hasUnsentText: state.hasUnsentText, connection: state.connection, waited: waited)
            if step == .writeDraftThenClose, let text = state.unsentText {
                CollabUnsentTextStore.save(text, workspaceId: "w1", pageId: pageId, confidential: false, baseDirectory: base)
            }
            return step
        }

        #expect(close(after: .zero) == .wait)
        state.apply(delivered)
        #expect(close(after: .milliseconds(100)) == .close)
        #expect(CollabUnsentTextStore.load(workspaceId: "w1", pageId: pageId, baseDirectory: base) == nil)
    }
}
