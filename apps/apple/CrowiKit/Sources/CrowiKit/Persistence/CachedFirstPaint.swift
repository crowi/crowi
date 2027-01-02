import Foundation

/// Holds back a screen's cached content for a moment while the server answers.
///
/// A cached page body is drawn from its raw Markdown, whose layout differs
/// slightly from the server-rendered one that replaces it, so painting it
/// just before a quick response makes everything below it move. The cache is
/// therefore painted only once the wait would be noticeable, or when the
/// fetch fails. A cancelled fetch is not a failure: the screen went away.
@MainActor
public enum CachedFirstPaint {
    /// `paint` runs at most once, and never after `fetch` has returned a value.
    public static func whileFetching<Value>(
        after delay: Duration = .milliseconds(600),
        paint: @escaping @MainActor () -> Void,
        fetch: @MainActor () async throws -> Value
    ) async rethrows -> Value {
        var painted = false
        let painter = Task { @MainActor in
            try? await Task.sleep(for: delay)
            guard !Task.isCancelled else { return }
            painted = true
            paint()
        }
        defer { painter.cancel() }
        do {
            return try await fetch()
        } catch {
            if !painted, !Task.isCancelled { paint() }
            throw error
        }
    }
}
