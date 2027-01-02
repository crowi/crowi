import XCTest

@testable import CrowiKit

final class FailedLoadTests: XCTestCase {
    func testTheReasonSaysWhichSideFailed() {
        let reasons = [
            URLError(.notConnectedToInternet),
            URLError(.badServerResponse),
            PageLenientDecodeError.httpError(status: 502),
            OAuthTokenExchange.ExchangeError.httpError(status: 503, body: "<html>"),
            PageLenientDecodeError.notAnObject,
        ].map { (error: Error) in DisplayableFailure.loadFailure(error)?.message }

        XCTAssertEqual(
            reasons,
            [
                "You're offline.",
                "The connection failed.",
                "The server answered with an error (502).",
                "The server answered with an error (503).",
                "Something went wrong.",
            ]
        )
    }

    func testACancelledLoadIsNotAFailure() {
        XCTAssertNil(DisplayableFailure.loadFailure(CancellationError()))
        XCTAssertNil(DisplayableFailure.loadFailure(URLError(.cancelled)))
    }

    @MainActor
    func testRetriesOnlyWhileConnected() async {
        let reloads = await reloadCount(for: [false, true, false, true])
        XCTAssertEqual(reloads, 2)
    }

    @MainActor
    func testAnAlreadyRestoredConnectionStillGetsOneRetry() async {
        let reloads = await reloadCount(for: [true])
        XCTAssertEqual(reloads, 1)
    }

    @MainActor
    func testAReloadThatEndsTheRetryStillFinishes() async {
        var retry: Task<Void, Never>?
        var wasCancelled: Bool?
        let connectivity = AsyncStream<Bool> { $0.yield(true) }
        retry = Task { @MainActor in
            await FailedLoadRetry.run(connectivity: connectivity) {
                retry?.cancel()
                await Task.yield()
                wasCancelled = Task.isCancelled
            }
        }
        await retry?.value
        XCTAssertEqual(wasCancelled, false)
    }

    @MainActor
    private func reloadCount(for states: [Bool]) async -> Int {
        var count = 0
        let connectivity = AsyncStream<Bool> { continuation in
            states.forEach { continuation.yield($0) }
            continuation.finish()
        }
        await FailedLoadRetry.run(connectivity: connectivity) { count += 1 }
        return count
    }
}
