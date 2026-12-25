import Foundation
import Testing

@testable import CrowiKit

@Suite("Collab token")
struct CollabTokenLenientTests {
    private let pageId = "0123456789abcdef01234567"

    private func client(recorder: WireRecorder = WireRecorder(), status: Int, body: String) -> AuthenticatedAPIClient {
        makeWireRecordedClient(recorder: recorder) { _ in (status, Data(body.utf8)) }
    }

    @Test func decodesTheTokenAndDefaultsReadonlyToFalse() async throws {
        let recorder = WireRecorder()
        let token = try await CollabTokenLenient.fetch(
            pageId: pageId, using: client(recorder: recorder, status: 200, body: #"{"wsToken":"t"}"#))

        #expect(token == CollabTokenLenient(wsToken: "t", readonly: false))
        #expect(recorder.requests.first?.path == "/pages/\(pageId)/yjs-token")
        #expect(try CollabTokenLenient.decode(Data(#"{"wsToken":"t","readonly":true}"#.utf8)).readonly)
    }

    @Test(arguments: [#"{}"#, #"{"wsToken":""}"#, #"{"wsToken":1}"#, "not json"])
    func aResponseWithoutATokenIsUnavailable(body: String) {
        #expect(throws: CollabTokenDecodeError.unavailable) {
            try CollabTokenLenient.decode(Data(body.utf8))
        }
    }

    @Test(arguments: ["", "abc", "0123456789abcdef0123456g", "../../me/0123456789abcdef"])
    func anIdThatIsNotAnObjectIdSendsNoRequest(id: String) async {
        let recorder = WireRecorder()
        await #expect(throws: CollabTokenDecodeError.invalidPageId) {
            try await CollabTokenLenient.fetch(pageId: id, using: client(recorder: recorder, status: 200, body: "{}"))
        }
        #expect(recorder.requests.isEmpty)
    }

    @Test(arguments: [
        (404, "{}", CollabTokenDecodeError.notFound),
        (403, #"{"error":{"code":"INSUFFICIENT_SCOPE"}}"#, .insufficientScope),
        (403, "{}", .unavailable),
        (500, "{}", .unavailable),
    ])
    func mapsAFailedStatus(status: Int, body: String, expected: CollabTokenDecodeError) async {
        await #expect(throws: expected) {
            try await CollabTokenLenient.fetch(pageId: pageId, using: client(status: status, body: body))
        }
    }
}
