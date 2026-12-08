import Foundation
import XCTest

@testable import CrowiKit

final class PageCallerAccessLenientTests: XCTestCase {
    private func page(access: String) throws -> PageLenient {
        try GetPageResponseLenient.decode(Data("""
            { "page": { "_id": "p1", "path": "/a", "revision": { "_id": "r1", "body": "x" }, "access": \(access) } }
            """.utf8)).page
    }

    private func access(level: String = "edit", edit: Bool = true, comment: Bool = true) throws -> PageCallerAccessLenient? {
        try page(access: """
            { "accountLevel": "\(level)", "effectiveLevel": "\(level)",
              "operations": { "readContent": true, "addComment": \(comment), "editContent": \(edit), "revertRevision": false, "writeAttachments": false, "changePolicy": false } }
            """).access
    }

    func testEditGateFollowsOperations() throws {
        let denied = try XCTUnwrap(access(level: "comment", edit: false)).editGate
        XCTAssertFalse(denied.isAllowed)
        XCTAssertEqual(denied.deniedReason, "You need Edit permission on this page.")
        XCTAssertTrue(try XCTUnwrap(access()).editGate.isAllowed)
        // No access block (pre-switch server, undecidable): the server answers.
        XCTAssertNil(try page(access: "null").access)
        XCTAssertNil(try page(access: "\"junk\"").access)
        XCTAssertTrue(PageOperationGate.open(requiredLevel: "Edit").isAllowed)
    }

    func testCommentGateFollowsOperations() throws {
        let denied = try XCTUnwrap(access(level: "read", comment: false)).commentGate
        XCTAssertFalse(denied.isAllowed)
        XCTAssertEqual(denied.deniedReason, "You need Comment permission on this page.")
        XCTAssertTrue(try XCTUnwrap(access()).commentGate.isAllowed)
        // An operation the server left out is unknown, not denied.
        let partial = try XCTUnwrap(page(access: #"{ "effectiveLevel": "edit", "operations": {} }"#).access)
        XCTAssertTrue(partial.editGate.isAllowed)
        XCTAssertTrue(partial.commentGate.isAllowed)
    }

    func testChipFollowsEffectiveLevel() throws {
        XCTAssertEqual(try XCTUnwrap(access(level: "read")).chip, .readOnly)
        XCTAssertEqual(try XCTUnwrap(access(level: "read")).chip?.title, "Read only")
        XCTAssertEqual(try XCTUnwrap(access(level: "comment")).chip, .commentOnly)
        XCTAssertEqual(try XCTUnwrap(access(level: "comment")).chip?.title, "Comment only")
        XCTAssertNil(try XCTUnwrap(access(level: "edit")).chip)
        XCTAssertNil(try XCTUnwrap(access(level: "manage")).chip)
        // A malformed block still leaves the page readable.
        XCTAssertEqual(try page(access: #"{ "operations": 3 }"#).id, "p1")
    }

    func testNotGrantedReadIsDistinctFromNotFound() async throws {
        let notGranted = Data(#"{ "error": { "code": "PAGE_NOT_GRANTED", "message": "no" } }"#.utf8)
        let other403 = Data(#"{ "error": { "code": "INSUFFICIENT_SCOPE", "message": "no" } }"#.utf8)
        for (status, body, expected) in [
            (403, notGranted, PageLenientDecodeError.notGranted),
            (404, Data(), .httpError(status: 404)),
            (403, other403, .httpError(status: 403)),
        ] {
            let client = makeWireRecordedClient(recorder: WireRecorder()) { _ in (status, body) }
            do {
                _ = try await GetPageResponseLenient.fetch(pageId: "p1", using: client)
                XCTFail("expected a throw")
            } catch {
                XCTAssertEqual(error as? PageLenientDecodeError, expected)
            }
            do {
                _ = try await GetPageResponseLenient.fetch(path: "/a", using: client)
                XCTFail("expected a throw")
            } catch {
                XCTAssertEqual(error as? PageLenientDecodeError, expected)
            }
        }
    }
}
