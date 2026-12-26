import SwiftUI

extension View {
    /// The tinted box behind code, unrendered math and pending blocks.
    func renderedBlockBackground() -> some View {
        background(RoundedRectangle(cornerRadius: 8).fill(Color.primary.opacity(0.05)))
    }
}
