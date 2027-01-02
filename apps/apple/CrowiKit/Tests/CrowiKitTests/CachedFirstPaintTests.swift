@testable import CrowiKit
import XCTest

@MainActor
final class CachedFirstPaintTests: XCTestCase {
    private struct Offline: Error {}

    func testAQuickResponseNeverPaintsTheCache() async throws {
        var paints = 0
        let value = await CachedFirstPaint.whileFetching(after: .milliseconds(50), paint: { paints += 1 }, fetch: { 1 })
        XCTAssertEqual(value, 1)
        try await Task.sleep(for: .milliseconds(150))
        XCTAssertEqual(paints, 0)
    }

    func testASlowResponsePaintsTheCacheBeforeItArrives() async {
        var events: [String] = []
        let painted = expectation(description: "painted")
        await CachedFirstPaint.whileFetching(after: .milliseconds(1), paint: {
            events.append("cache")
            painted.fulfill()
        }, fetch: {
            await fulfillment(of: [painted], timeout: 5)
            events.append("server")
        })
        XCTAssertEqual(events, ["cache", "server"])
    }

    func testAFailedFetchPaintsTheCacheAtOnce() async {
        var paints = 0
        do {
            try await CachedFirstPaint.whileFetching(after: .seconds(60), paint: { paints += 1 }, fetch: { throw Offline() })
            XCTFail("the error must reach the caller")
        } catch {
            XCTAssertTrue(error is Offline)
        }
        XCTAssertEqual(paints, 1)
    }

    func testACancelledFetchDoesNotPaintTheCache() async {
        var paints = 0
        let load = Task { @MainActor in
            try await CachedFirstPaint.whileFetching(after: .seconds(60), paint: { paints += 1 }, fetch: { try await Task.sleep(for: .seconds(60)) })
        }
        await Task.yield()
        load.cancel()
        _ = await load.result
        XCTAssertEqual(paints, 0)
    }
}
