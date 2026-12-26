import CrowiKit
import SwiftUI

extension View {
    /// Reloads a screen whose last load failed: when the app returns to the
    /// foreground, and when the network connection changes.
    func retryingFailedLoad(_ hasFailed: Bool, reload: @escaping @MainActor () async -> Void) -> some View {
        modifier(RetryFailedLoad(hasFailed: hasFailed, reload: reload))
    }
}

private struct RetryFailedLoad: ViewModifier {
    let hasFailed: Bool
    let reload: @MainActor () async -> Void

    @Environment(\.scenePhase) private var scenePhase

    func body(content: Content) -> some View {
        content.task(id: hasFailed && scenePhase == .active) {
            guard hasFailed, scenePhase == .active else { return }
            await FailedLoadRetry.run(connectivity: FailedLoadRetry.deviceConnectivity(), reload: reload)
        }
    }
}
