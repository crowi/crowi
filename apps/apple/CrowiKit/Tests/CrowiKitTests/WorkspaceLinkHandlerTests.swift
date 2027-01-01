import SwiftUI
import XCTest
@testable import CrowiKit

final class WorkspaceLinkHandlerTests: XCTestCase {
    private func opened(_ url: String) throws -> [String] {
        var calls: [String] = []
        let handler = WorkspaceLinkHandler(
            workspaceOrigin: try XCTUnwrap(URL(string: "https://wiki.example.com")),
            onNavigateToRelativePath: { calls.append("page \($0)") },
            onNavigateToPageId: { calls.append("id \($0) \($1 ?? "-")") },
            onOpenExternalURL: { calls.append("external \($0.absoluteString)") },
            onOpenAttachment: { calls.append("attachment \($0)") }
        )
        handler.handle(try XCTUnwrap(URL(string: url)))
        return calls
    }

    func testFullURLsOpenInTheAppOnlyWhenTheyBelongToTheWorkspace() throws {
        let id = "0123456789abcdef01234567"
        XCTAssertEqual(try opened("https://wiki.example.com/team/%E8%AD%B0%E4%BA%8B"), ["page /team/議事"])
        XCTAssertEqual(try opened("https://wiki.example.com"), ["page /"])
        XCTAssertEqual(try opened("https://wiki.example.com/\(id)?access=k"), ["id \(id) k"])
        XCTAssertEqual(try opened("https://wiki.example.com/files/\(id)"), ["attachment \(id)"])
        XCTAssertEqual(try opened("https://example.org/team"), ["external https://example.org/team"])
    }

    func testOtherSchemesAndUnhandledFragmentsDoNothing() throws {
        XCTAssertEqual(try opened("javascript:alert(1)"), [])
        XCTAssertEqual(try opened("#section"), [])
    }
}
