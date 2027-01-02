import CrowiKit
import SwiftUI

/// A second way out of a failed load, offered under Retry.
struct LoadFailureAction {
    let title: LocalizedStringKey
    let run: @MainActor () -> Void
}

/// What failed, why, and a way to try again: the body of a screen that has
/// nothing else to show.
struct LoadFailureView: View {
    let title: LocalizedStringKey
    let failure: DisplayableFailure
    /// `nil` when trying again cannot help.
    let retry: (@MainActor () async -> Void)?
    var secondaryAction: LoadFailureAction? = nil

    var body: some View {
        ContentUnavailableView {
            Label(title, systemImage: "exclamationmark.triangle")
        } description: {
            FailureText(failure: failure)
        } actions: {
            if let retry {
                Button("Retry") { Task { await retry() } }
                    .buttonStyle(.bordered)
            }
            if let secondaryAction {
                Button(secondaryAction.title, action: secondaryAction.run)
            }
        }
    }
}

/// The same, as the content of a `CrowiRow` on screens whose empty state is a
/// card.
struct LoadFailureRowContent: View {
    let title: LocalizedStringKey
    let failure: DisplayableFailure
    let retry: @MainActor () async -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: CrowiMetrics.pageHeaderSpacing) {
            Text(title)
                .font(CrowiTypography.rowTitle)
                .foregroundStyle(CrowiTheme.foreground)
            FailureText(failure: failure)
            Button("Retry") { Task { await retry() } }
                .buttonStyle(.bordered)
        }
    }
}
