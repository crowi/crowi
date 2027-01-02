import XCTest
@testable import CrowiKit

final class CommentTextTests: XCTestCase {
    private func links(_ text: String) -> [String] {
        CommentText.attributed(text).runs.compactMap { $0.link?.absoluteString }
    }

    func testTextIsKeptCharacterForCharacter() {
        let text = "# not a heading\n**bold** [x](https://example.com/a)\n\n- https://example.com/b\n"
        XCTAssertEqual(String(CommentText.attributed(text).characters), text)
        XCTAssertEqual(links(text), ["https://example.com/a", "https://example.com/b"])
    }

    /// The same table as the web's `split-urls.test.ts`.
    func testURLsAreCutOutTheSameWayAsOnTheWeb() {
        let cases: [(input: String, expected: [String])] = [
            // Plain
            ("https://example.com", ["https://example.com"]),
            ("http://example.com/a", ["http://example.com/a"]),
            ("HTTPS://Example.com/A", ["HTTPS://Example.com/A"]),
            ("http://localhost:4333/a", ["http://localhost:4333/a"]),
            ("http://[::1]:3000/a", ["http://[::1]:3000/a"]),
            // Query and fragment
            ("https://example.com/a?b=1&c=%E3%81%82#d-e", ["https://example.com/a?b=1&c=%E3%81%82#d-e"]),
            ("https://example.com/a/?q=x.", ["https://example.com/a/?q=x"]),
            ("https://example.com/?next=https://example.org/a", ["https://example.com/?next=https://example.org/a"]),
            // Punctuation right after
            ("See https://example.com/a.", ["https://example.com/a"]),
            ("https://example.com/a, https://example.com/b; https://example.com/c!?", ["https://example.com/a", "https://example.com/b", "https://example.com/c"]),
            ("https://example.com/a...", ["https://example.com/a"]),
            ("\"https://example.com/a\"", ["https://example.com/a"]),
            ("'https://example.com/a'", ["https://example.com/a"]),
            ("**https://example.com/a**", ["https://example.com/a"]),
            ("<https://example.com/a>", ["https://example.com/a"]),
            ("https://example.com/a。次", ["https://example.com/a"]),
            ("https://example.com/a、https://example.com/b", ["https://example.com/a", "https://example.com/b"]),
            ("（https://example.com/a）", ["https://example.com/a"]),
            ("「https://example.com/a」", ["https://example.com/a"]),
            // Japanese with no space on either side
            ("詳細はhttps://example.com/aを見てください", ["https://example.com/a"]),
            ("https://example.com/a.を見る", ["https://example.com/a"]),
            ("https://example.com/a　次", ["https://example.com/a"]),
            // Brackets
            ("(https://example.com/a)", ["https://example.com/a"]),
            ("(see https://example.com/a), then", ["https://example.com/a"]),
            ("https://en.wikipedia.org/wiki/Foo_(bar)", ["https://en.wikipedia.org/wiki/Foo_(bar)"]),
            ("(https://en.wikipedia.org/wiki/Foo_(bar))", ["https://en.wikipedia.org/wiki/Foo_(bar)"]),
            ("https://en.wikipedia.org/wiki/Foo_(bar).", ["https://en.wikipedia.org/wiki/Foo_(bar)"]),
            ("[https://example.com/a]", ["https://example.com/a"]),
            ("[https://example.com/a](https://example.com/b)", ["https://example.com/a", "https://example.com/b"]),
            // Several in one comment
            ("https://example.com/a https://example.com/b\nhttps://example.com/c", ["https://example.com/a", "https://example.com/b", "https://example.com/c"]),
            // Not links
            ("javascript:alert(1)", []),
            ("data:text/html,x ftp://example.com file:///etc/hosts mailto:a@example.com", []),
            ("example.com www.example.com //example.com", []),
            ("https://", []),
            ("https://。", []),
            ("https://... http:///a", []),
            ("xhttps://example.com", []),
            ("https://example.com:99999/a", []),
            ("https://example.com:99999/?next=https://example.org https://example.com/a", ["https://example.com/a"]),
            ("", []),
        ]
        for (input, expected) in cases {
            XCTAssertEqual(CommentText.links(in: input).map { String(input[$0.range]) }, expected, input)
            XCTAssertEqual(String(CommentText.attributed(input).characters), input)
        }
    }

    func testLongRunThatRestartsAURLAtEveryBracketStaysFast() {
        let input = String(repeating: "https://a.b)", count: 20_000)
        let startedAt = Date()
        XCTAssertEqual(CommentText.links(in: input).count, 20_000)
        XCTAssertLessThan(Date().timeIntervalSince(startedAt), 5)
    }

    func testLongRunOfUnusableURLsStaysFast() {
        let input = String(repeating: "https://a:99999/", count: 20_000)
        let startedAt = Date()
        XCTAssertEqual(CommentText.links(in: input).count, 0)
        XCTAssertLessThan(Date().timeIntervalSince(startedAt), 5)
    }
}
