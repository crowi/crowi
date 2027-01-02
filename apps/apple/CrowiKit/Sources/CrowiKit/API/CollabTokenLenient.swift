import Foundation

public enum CollabTokenDecodeError: Error, Equatable, Sendable {
    case invalidPageId
    case notFound
    case unauthorized
    case insufficientScope
    case unavailable
}

/// `GET /pages/{id}/yjs-token` — the short-lived token the editor's web view connects with.
public struct CollabTokenLenient: Sendable, Equatable {
    public let wsToken: String
    public let readonly: Bool

    public static func decode(_ data: Data) throws -> CollabTokenLenient {
        guard let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
            let wsToken = object["wsToken"] as? String, !wsToken.isEmpty
        else {
            throw CollabTokenDecodeError.unavailable
        }
        return CollabTokenLenient(wsToken: wsToken, readonly: CollabWire.bool(object["readonly"]) ?? false)
    }

    public static func fetch(pageId: String, using client: AuthenticatedAPIClient) async throws -> CollabTokenLenient {
        // The id goes into the request path: nothing but an ObjectId may reach it.
        guard WorkspaceLinkRouter.isObjectId(pageId) else { throw CollabTokenDecodeError.invalidPageId }
        let data: Data
        let status: Int
        do {
            (data, status) = try await client.get("pages/\(pageId)/yjs-token")
        } catch is RefreshCoordinator.RefreshError {
            throw CollabTokenDecodeError.unauthorized
        } catch {
            throw CollabTokenDecodeError.unavailable
        }
        switch status {
        case 200..<300:
            return try decode(data)
        case 401:
            throw CollabTokenDecodeError.unauthorized
        case 403 where APIErrorEnvelopeLenient.decode(data).code == "INSUFFICIENT_SCOPE":
            throw CollabTokenDecodeError.insufficientScope
        case 404:
            throw CollabTokenDecodeError.notFound
        default:
            throw CollabTokenDecodeError.unavailable
        }
    }
}
