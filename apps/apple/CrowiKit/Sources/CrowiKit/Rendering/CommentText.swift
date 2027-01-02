import Foundation

/// A comment's text with its `http(s)` URLs made tappable.
///
/// A comment is plain text: nothing in it is read as Markdown, so every
/// character the author typed stays on screen, line breaks included.
public enum CommentText {
    public static func attributed(_ text: String) -> AttributedString {
        var result = AttributedString()
        var cursor = text.startIndex
        for link in links(in: text) {
            result += AttributedString(String(text[cursor..<link.range.lowerBound]))
            var run = AttributedString(String(text[link.range]))
            run.link = link.url
            result += run
            cursor = link.range.upperBound
        }
        result += AttributedString(String(text[cursor...]))
        return result
    }

    /// The URLs in `text`, cut out the same way as the web's `splitUrls`
    /// (`packages/web/src/lib/split-urls.ts`), so that one comment has the same
    /// links in both; `CommentTextTests` holds the same input/output table.
    ///
    /// A URL is ASCII only: Japanese is often written right after one with no
    /// space, and a URL copied from the address bar is percent-encoded.
    static func links(in text: String) -> [(range: Range<String.Index>, url: URL)] {
        let scalars = text.unicodeScalars
        var found: [(range: Range<String.Index>, url: URL)] = []
        var searchStart = text.startIndex
        while let separator = scalars[searchStart...].firstRange(of: "://".unicodeScalars) {
            let hostStart = separator.upperBound
            searchStart = hostStart
            guard let start = schemeStart(in: scalars, before: separator.lowerBound),
                  hostStart < scalars.endIndex,
                  isAlphanumeric(scalars[hostStart]) || scalars[hostStart] == "["
            else { continue }
            let end = urlEnd(in: scalars, from: hostStart)
            // Past the whole run even when it turns out not to be a URL:
            // looking inside it again makes a long one quadratic.
            searchStart = end
            guard let url = URL(string: String(scalars[start..<end])),
                  url.host?.isEmpty == false,
                  (url.port ?? 0) <= Int(UInt16.max)
            else { continue }
            found.append((start..<end, url))
        }
        return found
    }

    /// Where the `http`/`https` ending at `end` starts, unless it is only the
    /// tail of a longer word.
    private static func schemeStart(in scalars: String.UnicodeScalarView, before end: String.Index) -> String.Index? {
        var start = end
        while start > scalars.startIndex, isAlphanumeric(scalars[scalars.index(before: start)]) {
            start = scalars.index(before: start)
            // Longer than "https": some other word, however long it runs.
            if scalars.distance(from: start, to: end) > 5 { return nil }
        }
        return ["http", "https"].contains(String(scalars[start..<end]).lowercased()) ? start : nil
    }

    private static func urlEnd(in scalars: String.UnicodeScalarView, from hostStart: String.Index) -> String.Index {
        var end = hostStart
        var parens = 0
        var brackets = 0
        scan: while end < scalars.endIndex {
            let scalar = scalars[end]
            guard isAlphanumeric(scalar) || "-._~:/?#[]@!$&'()*+,;=%".unicodeScalars.contains(scalar) else { break }
            switch scalar {
            case "(": parens += 1
            case "[": brackets += 1
            case ")":
                if parens == 0 { break scan }
                parens -= 1
            case "]":
                if brackets == 0 { break scan }
                brackets -= 1
            default: break
            }
            end = scalars.index(after: end)
        }
        while end > hostStart {
            let last = scalars.index(before: end)
            guard ".,:;!?'*_~".unicodeScalars.contains(scalars[last]) else { break }
            end = last
        }
        return end
    }

    private static func isAlphanumeric(_ scalar: Unicode.Scalar) -> Bool {
        switch scalar {
        case "a"..."z", "A"..."Z", "0"..."9": true
        default: false
        }
    }
}
