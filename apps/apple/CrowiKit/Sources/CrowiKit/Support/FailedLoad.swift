import Foundation
import Network

extension DisplayableFailure {
    /// Why a list could not be loaded, in one sentence, for a screen that
    /// already says WHAT failed.
    ///
    /// Returns `nil` for a cancelled request: the view went away or a newer
    /// load replaced it, so there is nothing to report and whatever the
    /// screen already shows still stands.
    public static func loadFailure(_ error: Error) -> DisplayableFailure? {
        if error is CancellationError || (error as? URLError)?.code == .cancelled {
            return nil
        }
        return DisplayableFailure(message: reason(for: error), error: error)
    }

    private static func reason(for error: Error) -> String {
        if let message = NetworkFailureMessage.message(for: error) { return message }
        if let status = httpStatus(of: error) {
            return "The server answered with an error (\(status))."
        }
        switch error {
        case is URLError:
            return "The connection failed."
        case is RefreshCoordinator.RefreshError:
            return "You need to sign in again."
        default:
            return "Something went wrong."
        }
    }

    /// Each endpoint's decoder has an error type of its own; these are the
    /// ones behind the screens that report a failed load.
    private static func httpStatus(of error: Error) -> Int? {
        switch error {
        case PageLenientDecodeError.httpError(let status),
            PageHistoryLenientDecodeError.httpError(let status),
            RevisionsLenientDecodeError.httpError(let status),
            NotificationsLenientDecodeError.httpError(let status),
            ProfileLenientDecodeError.httpError(let status),
            OAuthTokenExchange.ExchangeError.httpError(let status, _):
            return status
        default:
            return nil
        }
    }
}

/// Retries a failed load when the connection may have changed.
///
/// An app reopened after a long time often makes its first request before
/// Wi-Fi or a VPN is back, so the failure is over moments later with no
/// further tap or foreground event to hang a reload on.
public enum FailedLoadRetry {
    /// Reloads once for every `true` in `connectivity` until cancelled. The
    /// first value is the CURRENT state, so a connection that came back
    /// between the failure and this call still gets its retry; after that
    /// only a change produces a value, so a server that keeps failing is not
    /// polled.
    ///
    /// Each reload runs in a task of its own. A reload that succeeds clears
    /// the failure, which cancels the caller, and a screen that goes on to
    /// fetch more (a page's comments) would lose those requests with it.
    @MainActor
    public static func run(connectivity: AsyncStream<Bool>, reload: @escaping @MainActor () async -> Void) async {
        for await isConnected in connectivity where isConnected {
            if Task.isCancelled { return }
            await Task { await reload() }.value
        }
    }

    /// Whether the device has a usable network path: the current state, then
    /// every change.
    public static func deviceConnectivity() -> AsyncStream<Bool> {
        AsyncStream(bufferingPolicy: .bufferingNewest(1)) { continuation in
            let monitor = NWPathMonitor()
            monitor.pathUpdateHandler = { continuation.yield($0.status == .satisfied) }
            continuation.onTermination = { _ in monitor.cancel() }
            monitor.start(queue: DispatchQueue(label: "wiki.crowi.ios.connectivity"))
        }
    }
}
