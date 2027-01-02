import Testing

@testable import CrowiKit

@Suite("Collab editor state")
struct CollabEditorStateTests {
    private func state(_ messages: CollabEditorMessage...) -> CollabEditorState {
        var state = CollabEditorState()
        for message in messages { state.apply(message) }
        return state
    }

    private let ready = CollabEditorMessage.ready(length: 0)
    private let synced = CollabEditorMessage.sync(synced: true, unsent: false, text: nil)
    private let offlineWithText = CollabEditorMessage.sync(synced: false, unsent: true, text: "typed")

    @Test(arguments: [(nil, true), (["pages", "collab"], true), (["pages"], false), ([], false)] as [([String]?, Bool)])
    func collaborationIsTriedUnlessTheServerSaysItLacksIt(capabilities: [String]?, expected: Bool) {
        #expect(CollabEditorState.supportsCollab(capabilities: capabilities) == expected)
    }

    @Test func showsFourPeersAndCountsTheRest() {
        let peers = (1...6).map { CollabPeer(id: $0, userId: "u\($0)", username: "", name: "", image: nil, color: "") }

        let visible = state(.peers(peers)).visiblePeers(limit: 4)

        #expect(visible.shown.map(\.id) == [1, 2, 3, 4])
        #expect(visible.overflow == 2)
        #expect(state(.peers(Array(peers.prefix(2)))).visiblePeers(limit: 4).overflow == 0)
    }

    @Test func statusLineFollowsTheSyncState() {
        #expect(state().statusLine == .connecting)
        #expect(state(ready, .status(.connected)).statusLine == .connecting)
        #expect(state(ready, synced).statusLine == .live)
        #expect(state(ready, synced, offlineWithText).statusLine == .offlineKeepingText)
        #expect(state(ready, synced, .readonly(readonly: false, replacing: true)).statusLine == .connecting)
        #expect(state(ready, synced, .readonly(readonly: true, replacing: false)).statusLine == .readOnly)
    }

    @Test func stoppedStaysStoppedAndKeepsItsText() {
        let stopped = state(
            ready, synced, .stopped(reason: .revoked, text: "kept", keep: true), .sync(synced: false, unsent: false, text: nil),
            .readonly(readonly: false, replacing: false))

        #expect(stopped.statusLine == .stopped)
        #expect(stopped.unsentText == "kept")
        #expect(stopped.copyableText == "kept")
        #expect(stopped.notice == .stopped)
        #expect(!stopped.canSave)
    }

    @Test func readonlyCannotSaveAndIsNotSentToThePlainEditor() {
        var fromToken = state(ready, synced)
        fromToken.tokenReplied(readonly: true)

        for readonly in [fromToken, state(ready, synced, .readonly(readonly: true, replacing: false))] {
            #expect(readonly.statusLine == .readOnly)
            #expect(!readonly.canSave)
            #expect(!readonly.canOfferPlainEditor)
        }
    }

    @Test func replacingBlocksSavingButNotThePlainEditor() {
        let replacing = state(ready, synced, .readonly(readonly: false, replacing: true))

        #expect(!replacing.canSave)
        #expect(replacing.canOfferPlainEditor)
    }

    @Test(arguments: [CollabCredentialFailure.unauthorized, .insufficientScope])
    func aRefusedCredentialIsNotSentToThePlainEditor(failure: CollabCredentialFailure) {
        var refused = state()
        refused.credentialFailed(failure)

        #expect(!refused.canOfferPlainEditor)
    }

    @Test func aPageThatIsGoneStaysUneditable() {
        var gone = state(ready, synced)
        gone.markPageGone()
        gone.tokenReplied(readonly: false)
        gone.apply(.readonly(readonly: false, replacing: false))

        #expect(gone.isReadonly)
        #expect(!gone.canSave)
    }

    @Test func thePageGoneNoticeWaitsForTheBodyToCopy() {
        var gone = state(ready, synced)
        gone.markPageGone()
        #expect(gone.notice == nil)

        gone.apply(.stopped(reason: .gone, text: "body", keep: false))

        #expect(gone.notice == .pageGone)
        #expect(gone.copyableText == "body")
    }

    @Test func aGonePageWithNoSessionAnnouncesWhatWasUnsent() {
        var gone = state(ready, synced, offlineWithText)
        gone.markPageGone()
        gone.announcePageGone()

        #expect(gone.notice == .pageGone)
        #expect(gone.copyableText == "typed")
    }

    @Test func aDivergedTextSurvivesTheNextDocumentsSync() {
        let diverged = state(ready, synced, .diverged(text: "mine"), synced)

        #expect(diverged.copyableText == "mine")
        #expect(diverged.notice == .diverged)
        #expect(state(.diverged(text: "")).notice == nil)
    }

    @Test func aRestartOffersTheUnsentText() {
        var restarted = state(ready, synced, offlineWithText)
        restarted.noteRestart()

        #expect(!restarted.isReady)
        #expect(restarted.notice == .restarted)
        #expect(restarted.copyableText == "typed")
    }
}
