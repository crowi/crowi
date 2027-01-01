import Foundation

/// A link in a page body that belongs to this app rather than to the browser.
public enum WorkspaceInternalLink: Equatable, Sendable {
    case pagePath(String)
    /// Crowi's "copy link" writes the page's id, not its path, so most links
    /// pasted between pages arrive in this shape.
    /// `accessKey` is the `?access=` value of a link-share join link
    /// (`/<page id>?access=<key>`). It is only ever carried to the browser
    /// URL: the app cannot join a share, so it never sends the key to the API.
    case pageId(String, accessKey: String? = nil)
}

/// Which links in a page body the app opens itself.
///
/// Mirrors the web's own `toInternalHref`: a link written as a FULL URL to
/// the workspace's origin is the same link as the relative one — the address
/// bar is where people copy links from — and following it into Safari drops
/// the reader, the session and the back stack for a page the app can show.
public enum WorkspaceLinkRouter {
    /// `nil` when the URL belongs to some other site.
    public static func internalLink(for url: URL, workspaceOrigin: URL) -> WorkspaceInternalLink? {
        guard isSameOrigin(url, as: workspaceOrigin) else { return nil }
        // `https://wiki.example.com` names the top page, as it does in a browser.
        let path = url.path.isEmpty ? "/" : url.path
        let accessKey = URLComponents(url: url, resolvingAgainstBaseURL: false)?
            .queryItems?.first(where: { $0.name == "access" })?.value
        return internalLink(forPath: path, accessKey: accessKey)
    }

    /// The attachment id a URL refers to, or `nil`.
    ///
    /// Checked BEFORE a link is treated as a page: an attachment path is
    /// same-origin, so without this it classifies as a page path and the
    /// reader goes looking for a page called `/api/attachments/<id>`.
    ///
    /// Mirrors the web's `extractAttachmentId` — the current prefix, the
    /// legacy `/api/v2/` and `/files/` ones, an optional `/original`, and a
    /// trailing query or fragment. Anything deeper (`…/<id>/extra`) is not an
    /// attachment reference.
    public static func attachmentId(in url: String) -> String? {
        let pattern = "(?:/api/attachments/|/api/v2/attachments/|/files/)([0-9a-fA-F]{24})(?:/original)?(?:[?#].*)?$"
        guard let match = url.range(of: pattern, options: [.regularExpression]) else { return nil }
        let matched = String(url[match])
        guard let idRange = matched.range(of: "[0-9a-fA-F]{24}", options: .regularExpression) else { return nil }
        return String(matched[idRange]).lowercased()
    }

    /// The destination for a link that is already workspace-relative.
    public static func internalLink(forPath path: String) -> WorkspaceInternalLink {
        internalLink(forPath: path, accessKey: nil)
    }

    private static func internalLink(forPath path: String, accessKey: String?) -> WorkspaceInternalLink {
        let segments = path.split(separator: "/", omittingEmptySubsequences: true)
        if segments.count == 1, isObjectId(String(segments[0])) {
            return .pageId(String(segments[0]), accessKey: accessKey?.isEmpty == false ? accessKey : nil)
        }
        return .pagePath(path)
    }

    /// The browser URL for a page named by id: `/<id>`, plus `?access=<key>`
    /// for a link-share join link, so that following it in Safari performs
    /// the join the app cannot.
    public static func browserURL(workspaceOrigin: URL, pageId: String, accessKey: String?) -> URL {
        let base = workspaceOrigin.appendingPathComponent(pageId)
        guard let accessKey, !accessKey.isEmpty,
              var components = URLComponents(url: base, resolvingAgainstBaseURL: false)
        else { return base }
        components.queryItems = [URLQueryItem(name: "access", value: accessKey)]
        return components.url ?? base
    }

    /// A 24-character hex string — a Mongo `ObjectId`, which is the only
    /// thing a single-segment path can be that is not a top-level page (the
    /// web's `isObjectId`, same rule).
    static func isObjectId(_ value: String) -> Bool {
        value.count == 24 && value.allSatisfy(\.isHexDigit)
    }

    /// Scheme, host and port, with the default port filled in — `https://a.b`
    /// and `https://a.b:443` are one origin, and a host differing only in
    /// case is the same host.
    static func isSameOrigin(_ url: URL, as origin: URL) -> Bool {
        guard let lhs = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let rhs = URLComponents(url: origin, resolvingAgainstBaseURL: false),
              let lhsScheme = lhs.scheme?.lowercased(),
              let rhsScheme = rhs.scheme?.lowercased(),
              let lhsHost = lhs.host?.lowercased(),
              let rhsHost = rhs.host?.lowercased()
        else { return false }
        return lhsScheme == rhsScheme && lhsHost == rhsHost && port(of: lhs) == port(of: rhs)
    }

    private static func port(of components: URLComponents) -> Int? {
        if let port = components.port { return port }
        switch components.scheme?.lowercased() {
        case "https": return 443
        case "http": return 80
        default: return nil
        }
    }
}
