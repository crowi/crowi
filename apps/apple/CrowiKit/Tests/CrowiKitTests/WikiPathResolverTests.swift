import XCTest

@testable import CrowiKit

/// The same input/output tables as `packages/api-contract/src/util/wiki-path.test.ts`,
/// so the app and the web open the same page for the same link.
final class WikiPathResolverTests: XCTestCase {
    /// `resolveWikiPath` / `isExternalRef`: page-path refs, no decoding.
    private let pathCorpus: [(source: String, ref: String, expected: String?)] = [
        ("/X/logs/page", "sibling", "/X/logs/sibling"),
        ("/X/logs/page", "./sibling", "/X/logs/sibling"),
        ("/X/logs/page", "..", "/X/"),
        ("/X/logs/page", "../..", "/"),
        ("/X/logs/page", "../sibling", "/X/sibling"),
        ("/X/logs/", "sibling", "/X/logs/sibling"),
        ("/X/logs/", "..", "/X/"),
        ("/X/logs/page", "sub/", "/X/logs/sub/"),
        ("/X/logs/page", "sub", "/X/logs/sub"),
        ("/X/logs/page", "/abs/page", "/abs/page"),
        ("/X/logs/page", "../../../../..", "/"),
        ("/X/logs/page", "https://example.com", nil),
        ("/X/logs/page", "http://x", nil),
        ("/X/logs/page", "//example.com", nil),
        ("/X/logs/page", "mailto:a@b.c", nil),
        ("/X/logs/page", "#anchor", nil),
        ("/X/logs/page", "", nil),
        ("/X/logs/page", "a/b:c", "/X/logs/a/b:c"),
        ("/X/logs/page", "Q1:plan", nil),
        ("/X/logs/page", "./Q1:plan", "/X/logs/Q1:plan"),
        ("/X/logs/page", "./a+b", "/X/logs/a+b"),
        (
            "/Weall/dev/memo/2026/08/18/weall-skill-family改善監査", "./spec転記経路の2つの穴",
            "/Weall/dev/memo/2026/08/18/spec転記経路の2つの穴"
        ),
    ]

    /// `resolveRelativeHref` on `/X/logs/a`: link URLs from the rendered page.
    private let urlCorpus: [(href: String, path: String)] = [
        ("sibling", "/X/logs/sibling"),
        ("./sibling", "/X/logs/sibling"),
        ("..", "/X/"),
        ("../x#h", "/X/x"),
        ("b?return=/../c#h", "/X/logs/b"),
        ("sibling?filter=a%26b", "/X/logs/sibling"),
        ("50%-off", "/X/logs/50%-off"),
        ("50%25-off", "/X/logs/50%-off"),
        ("a%2520b", "/X/logs/a%20b"),
        ("my page", "/X/logs/my page"),
        ("my%20page", "/X/logs/my page"),
        ("my+page", "/X/logs/my page"),
        ("日本", "/X/logs/日本"),
        ("%E6%97%A5%E6%9C%AC", "/X/logs/日本"),
        ("Q1%3Aplan", "/X/logs/Q1:plan"),
        ("./Q1:plan", "/X/logs/Q1:plan"),
        ("b?q=%E6%97%A5#%E7%AF%80", "/X/logs/b"),
    ]

    /// The web's table also lists a lone UTF-16 surrogate, which a Swift
    /// `String` cannot hold.
    private let unresolvable = ["%FF", "%2Fnotes", "a%2Fb", "#h", "?q", "/abs", "Q1:plan", "mailto:x", "https://e.com"]

    func testPagePathRefs() {
        for (source, ref, expected) in pathCorpus {
            XCTAssertEqual(WikiPathResolver.resolve(sourcePath: source, ref: ref), expected, "\(source) + \(ref)")
            XCTAssertEqual(WikiPathResolver.isExternalRef(ref), expected == nil, ref)
        }
    }

    func testRelativeLinkURLs() {
        for (href, path) in urlCorpus {
            XCTAssertEqual(WikiPathResolver.resolveRelativeHref(sourcePath: "/X/logs/a", href: href), path, href)
        }
    }

    func testUnresolvableLinkURLs() {
        for href in unresolvable {
            XCTAssertNil(WikiPathResolver.resolveRelativeHref(sourcePath: "/X/logs/a", href: href), href)
        }
    }

    func testDecodesSegmentBySegmentAndKeepsAStrayPercent() {
        XCTAssertEqual(WikiPathResolver.decodeRelativeRefPath("./my+page"), "./my page")
        XCTAssertEqual(WikiPathResolver.decodeRelativeRefPath("./%E6%97%A5"), "./日")
        XCTAssertEqual(WikiPathResolver.decodeRelativeRefPath("50%-off"), "50%-off")
        XCTAssertNil(WikiPathResolver.decodeRelativeRefPath("%FF"))
    }

    /// An explicit relative wikilink reaches the reader as the URL the server
    /// encodes it to (`[[./my page#s]]` → `./my+page#s`).
    func testAnExplicitRelativeWikiLinkResolvesFromItsEncodedURL() {
        XCTAssertEqual(WikiPathResolver.resolveRelativeHref(sourcePath: "/X/logs/a", href: "./my+page#s"), "/X/logs/my page")
        XCTAssertEqual(WikiPathResolver.resolveRelativeHref(sourcePath: "/X/logs/a", href: "../a%2520b"), "/X/a%20b")
    }
}
