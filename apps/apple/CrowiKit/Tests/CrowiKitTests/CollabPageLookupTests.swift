import Testing

@testable import CrowiKit

@Suite struct CollabPageLookupTests {
    private static let pauses: [Duration] = [.milliseconds(1), .milliseconds(1)]

    /// Answers the given errors in turn, then succeeds.
    private final class Server {
        var errors: [any Error]
        var requests = 0
        init(_ errors: [any Error]) { self.errors = errors }
        func answer() throws -> String {
            requests += 1
            if !errors.isEmpty { throw errors.removeFirst() }
            return "page"
        }
    }

    @Test func aPageMissingOnlyWhileItIsRenamedIsFound() async throws {
        let page = Server([PageLenientDecodeError.httpError(status: 404)])
        #expect(try await CollabPageLookup.confirmingAbsence(pauses: Self.pauses) { try page.answer() } == "page")
        let token = Server([CollabTokenDecodeError.notFound, CollabTokenDecodeError.notFound])
        #expect(try await CollabPageLookup.confirmingAbsence(pauses: Self.pauses) { try token.answer() } == "page")
        #expect(token.requests == 3)
    }

    @Test func aPageThatStaysMissingIsGone() async {
        let server = Server(Array(repeating: CollabTokenDecodeError.notFound, count: 5))
        await #expect(throws: CollabTokenDecodeError.self) {
            try await CollabPageLookup.confirmingAbsence(pauses: Self.pauses) { try server.answer() }
        }
        #expect(server.requests == 3)
    }

    @Test func anyOtherRefusalIsReportedAtOnce() async {
        for refusal: any Error in [CollabTokenDecodeError.unauthorized, PageLenientDecodeError.httpError(status: 500)] {
            let server = Server([refusal])
            await #expect(throws: (any Error).self) {
                try await CollabPageLookup.confirmingAbsence(pauses: Self.pauses) { try server.answer() }
            }
            #expect(server.requests == 1)
        }
    }
}
