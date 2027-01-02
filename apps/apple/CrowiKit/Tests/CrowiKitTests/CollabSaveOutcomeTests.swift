import Testing

@testable import CrowiKit

@Suite("Collab save outcome")
struct CollabSaveOutcomeTests {
    @Test func decodesASuccess() {
        #expect(CollabSaveOutcome.decode(["ok": true, "revisionId": "r1"]) == .saved(revisionId: "r1"))
        #expect(CollabSaveOutcome.saved(revisionId: "r1").message == nil)
    }

    @Test(arguments: [
        ("NOT_READY", CollabSaveOutcome.notReady),
        ("BUSY", .busy),
        ("TIMEOUT", .timeout),
        ("READONLY", .readonly),
        ("CONFLICT", .conflict),
        ("PAGE_NOT_FOUND", .pageUnavailable),
        ("USER_NOT_FOUND", .pageUnavailable),
    ])
    func decodesEachCode(code: String, expected: CollabSaveOutcome) {
        #expect(CollabSaveOutcome.decode(["ok": false, "code": code]) == expected)
    }

    @Test(arguments: ["RENDERER_FAILED", "DB_ERROR", "SOMETHING_NEW"])
    func showsTheServersMessageForTheOtherCodes(code: String) {
        #expect(CollabSaveOutcome.decode(["ok": false, "code": code, "message": "why"]) == .failed(message: "why"))
        #expect(CollabSaveOutcome.decode(["ok": false, "code": code]) == .failed(message: "Couldn't save."))
    }

    @Test func aValueOfAnotherShapeFails() {
        for value: Any? in [nil, "ok", 1, ["ok": "true"], ["code": "BUSY"]] {
            #expect(CollabSaveOutcome.decode(value) == .failed(message: "Couldn't save."))
        }
    }
}
