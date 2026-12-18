import Foundation

/// Resolves a relative link target against the page that contains it.
///
/// A browser does this for the web for free — `./sibling` in an `<a href>`
/// resolves against the document's own URL. A native reader has no document
/// URL, so a relative target arrived here as if it were absolute and the
/// reader asked the server for a page called `./sibling`.
///
/// Mirrors `packages/api-contract/src/util/wiki-path.ts`, which the web and the
/// API share; `WikiPathResolverTests` holds the same input/output table.
///
/// Two entry points, for the two shapes a target arrives in:
/// - `resolve(sourcePath:ref:)` takes a page path (real spaces, no query or
///   fragment), as a wikilink target is written. No decoding.
/// - `resolveRelativeHref(sourcePath:href:)` takes the URL of a link in the
///   rendered page. Markdown links and explicit relative wikilinks (`[[./x]]`)
///   both arrive this way, percent-encoded, with `+` standing for a space.
///
/// Everything is string work on slash-separated segments, never `URL`:
/// `URL` would resolve `..` past the root and read the path differently.
public enum WikiPathResolver {
    /// Whether `ref` points outside the wiki and must be left to the system.
    ///
    /// Scheme detection follows RFC-3986's grammar rather than "contains a
    /// colon", which would wrongly reject the perfectly ordinary path
    /// `a/b:c`.
    ///
    /// Consequence worth knowing: a BARE ref whose first segment matches the
    /// grammar — `mailto:x`, but equally a page named `Q1:plan` — reads as
    /// external. Such a page is still reachable by writing `./Q1:plan`, which
    /// starts with a dot and so can never match.
    public static func isExternalRef(_ ref: String) -> Bool {
        if ref.isEmpty { return true }
        if ref.hasPrefix("#") { return true }
        if ref.hasPrefix("//") { return true }
        return ref.range(of: "^[A-Za-z][A-Za-z0-9+.-]*:", options: .regularExpression) != nil
    }

    /// The absolute page path `ref` names when written on `sourcePath`, or
    /// `nil` when `ref` leaves the wiki.
    public static func resolve(sourcePath: String, ref: String) -> String? {
        if isExternalRef(ref) { return nil }
        if ref.hasPrefix("/") { return ref }
        return applySegments(sourcePath: sourcePath, refSegments: ref.components(separatedBy: "/"))
    }

    /// The absolute page path a relative link URL names when it sits on
    /// `sourcePath`, or `nil` for absolute, external and undecodable URLs.
    ///
    /// The query and fragment are cut off before anything is decoded, so a
    /// `?return=/../c` cannot climb the path. The external check runs on the
    /// raw string for the same reason: an encoded `Q1%3Aplan` is a page named
    /// `Q1:plan`, not a URL with a scheme.
    public static func resolveRelativeHref(sourcePath: String, href: String) -> String? {
        if isExternalRef(href) || href.hasPrefix("/") { return nil }
        let pathPart = href.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false)[0]
            .split(separator: "#", maxSplits: 1, omittingEmptySubsequences: false)[0]
        if pathPart.isEmpty { return nil }
        guard let decoded = decodeRelativeRefPath(String(pathPart)) else { return nil }
        return applySegments(sourcePath: sourcePath, refSegments: decoded.components(separatedBy: "/"))
    }

    /// Decodes the path part of a relative URL one segment at a time.
    ///
    /// A `%` not followed by two hex digits is a literal `%`, so `50%-off`
    /// and `50%25-off` name the same page. `+` reads as a space, because a
    /// Crowi page path can never contain a `+`. A segment that decodes to
    /// something holding `/` (`%2Fnotes`) would change the page the link
    /// names, so it is refused.
    public static func decodeRelativeRefPath(_ pathPart: String) -> String? {
        var decoded: [String] = []
        for segment in pathPart.components(separatedBy: "/") {
            let escaped = segment.replacingOccurrences(of: "%(?![0-9A-Fa-f]{2})", with: "%25", options: .regularExpression)
            guard let value = escaped.removingPercentEncoding?.replacingOccurrences(of: "+", with: " ") else { return nil }
            if value.contains("/") { return nil }
            decoded.append(value)
        }
        return decoded.joined(separator: "/")
    }

    private static func applySegments(sourcePath: String, refSegments: [String]) -> String {
        var stack = directorySegments(of: sourcePath)
        for segment in refSegments {
            switch segment {
            case ".", "":
                continue
            case "..":
                // Climbing past the root stays at the root rather than
                // producing a path with nowhere to be.
                if !stack.isEmpty { stack.removeLast() }
            default:
                stack.append(segment)
            }
        }

        // A ref ENDING in `.`, `..` or a slash names a directory, and in Crowi
        // a directory is a portal page — whose stored path carries the
        // trailing slash. A ref ending in an ordinary segment names a leaf.
        let endsAtDirectory = refSegments.last.map { $0 == "." || $0 == ".." || $0.isEmpty } ?? true
        let joined = "/" + stack.joined(separator: "/")
        if endsAtDirectory {
            return joined.hasSuffix("/") ? joined : joined + "/"
        }
        return joined
    }

    /// The directory `sourcePath` sits in.
    ///
    /// A portal page's own path ends in a slash and IS its directory; taking
    /// the parent of `/X/logs/` would land a sibling reference one level too
    /// high.
    private static func directorySegments(of sourcePath: String) -> [String] {
        let segments = sourcePath.components(separatedBy: "/").filter { !$0.isEmpty }
        if sourcePath.hasSuffix("/") { return segments }
        return segments.isEmpty ? [] : Array(segments.dropLast())
    }
}
