import Foundation

/// Asks for a page that is being edited. While the server renames a page it answers 404 for it, and it tells the
/// editors to read the page again before it has finished: only a page that stays missing is gone.
public enum CollabPageLookup {
    /// The pauses between attempts. A page stays missing until all the pages below it are renamed too, so together they
    /// have to outlast a large tree.
    public static let defaultPauses: [Duration] = [
        .milliseconds(500), .seconds(1), .seconds(2), .seconds(3), .seconds(4), .seconds(5),
    ]

    public static func confirmingAbsence<Value>(
        isolation: isolated (any Actor)? = #isolation,
        pauses: [Duration] = defaultPauses,
        _ request: () async throws -> Value
    ) async throws -> Value {
        for pause in pauses {
            do {
                return try await request()
            } catch where isAbsence(error) {
                try await Task.sleep(for: pause)
            }
        }
        return try await request()
    }

    private static func isAbsence(_ error: any Error) -> Bool {
        if case PageLenientDecodeError.httpError(status: 404) = error { return true }
        if case CollabTokenDecodeError.notFound = error { return true }
        return false
    }
}
