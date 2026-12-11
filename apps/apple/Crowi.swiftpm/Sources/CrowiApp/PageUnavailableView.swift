import CrowiKit
import SwiftUI

/// Shown in place of a page the signed-in user may not read (`403
/// PAGE_NOT_GRANTED`). The browser is offered because a link-share join link
/// can only be claimed there; once claimed, the page opens in the app.
struct PageUnavailableView: View {
    let browserURL: URL

    @Environment(\.openURL) private var openURL
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        ContentUnavailableView {
            Label("You can't view this page", systemImage: "lock")
        } description: {
            Text("You don't have permission to read this page.")
        } actions: {
            VStack(spacing: 12) {
                Button("Open in Safari") { openURL(browserURL) }
                    .buttonStyle(.borderedProminent)
                Button("Go Back") { dismiss() }
            }
        }
        .background(CrowiTheme.background)
    }
}
