import Testing

@testable import CrowiKit

@Suite("Collab cursor color")
struct CollabCursorColorTests {
    private func components(_ value: String) -> [Int]? {
        CollabCursorColor(value).map { [$0.red, $0.green, $0.blue].map { Int(($0 * 255).rounded()) } }
    }

    @Test func decodesHexAndHsl() {
        #expect(components("#1a2B3c") == [26, 43, 60])
        #expect(components("hsl(0 100% 50%)") == [255, 0, 0])
        #expect(components("hsl(120 100% 25%)") == [0, 128, 0])
        #expect(components("hsl(220 70% 55%)") == [60, 113, 221])
    }

    @Test(arguments: [
        "", "red", "#fff", "#1234567", "hsl(360 70% 55%)", "hsl(1, 70%, 55%)", "hsl(1 101% 55%)",
        "hsl(1 70% 55%); color: red",
    ])
    func rejectsAnythingElse(value: String) {
        #expect(CollabCursorColor(value) == nil)
    }
}
