import Foundation

/// The one command a plan carries, as the app proposes it. Only the two page
/// commands exist here: the app never proposes a role or membership change.
public enum AccessChangeCommand: Sendable, Equatable, Encodable {
    case replace(pageId: String, bindings: [PageAccessBindingLenient])
    case inherit(pageId: String)

    private enum CodingKeys: String, CodingKey { case kind, pageId, bindings }
    private enum BindingKeys: String, CodingKey { case principalType, principalId, level }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .replace(let pageId, let bindings):
            try container.encode("page-policy.replace", forKey: .kind)
            try container.encode(pageId, forKey: .pageId)
            var list = container.nestedUnkeyedContainer(forKey: .bindings)
            for binding in bindings {
                var entry = list.nestedContainer(keyedBy: BindingKeys.self)
                try entry.encode(binding.principalType, forKey: .principalType)
                try entry.encode(binding.principalId, forKey: .principalId)
                try entry.encode(binding.level, forKey: .level)
            }
        case .inherit(let pageId):
            try container.encode("page-policy.inherit", forKey: .kind)
            try container.encode(pageId, forKey: .pageId)
        }
    }
}

/// The body of `POST /access-change-plans/preview` and `POST /access-change-plans`.
struct AccessChangeProposeBody: Encodable, Sendable {
    let command: AccessChangeCommand
    let previewDigest: String?
}

/// A non-2xx answer of a plan route, thrown so a flow can branch on the
/// status and code without every call site re-reading the envelope.
public struct AccessChangeFailure: Error, Sendable, Equatable {
    public let status: Int
    public let code: String?
    public let message: String?
    public let requiredScope: String?
    public let retryAt: String?
    public let blockers: [AccessChangeBlockerLenient]

    static func from(status: Int, data: Data) -> AccessChangeFailure {
        let envelope = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
        let error = envelope?["error"] as? [String: Any]
        let details = error?["details"] as? [String: Any]
        return AccessChangeFailure(
            status: status,
            code: error?["code"] as? String,
            message: error?["message"] as? String,
            requiredScope: details?["requiredScope"] as? String,
            retryAt: details?["retryAt"] as? String,
            blockers: AccessChangeBlockerLenient.decodeList(details?["blockers"])
        )
    }
}

public struct AccessChangeBlockerLenient: Sendable, Equatable {
    public let code: String?
    public let reason: String?

    static func decodeList(_ raw: Any?) -> [AccessChangeBlockerLenient] {
        (raw as? [[String: Any]] ?? []).map { AccessChangeBlockerLenient(code: $0["code"] as? String, reason: $0["reason"] as? String) }
    }
}

/// The evaluation of a command (`POST /access-change-plans/preview`): who
/// gains or loses read, how many pages it reaches, whether it widens access.
/// `expands` and `linkShareChange` are the server's words; the app never
/// derives them itself.
public struct AccessChangePreviewLenient: Sendable, Equatable {
    public struct Counts: Sendable, Equatable {
        public let usersLosingRead: Int?
        public let usersGainingRead: Int?
        public let usersLosingManage: Int?
        public let governedPageCount: Int?
        public let descendantPageCount: Int?
    }

    public let hasChanges: Bool
    public let approvable: Bool
    public let previewDigest: String
    public let expands: Bool
    public let contracts: Bool
    public let changesInheritance: Bool
    public let proposerLosesManage: Bool?
    /// `enabled` / `raised` / `lowered` / `disabled` / `unchanged`.
    public let linkShareChange: String?
    public let linkShareExplanation: String?
    public let counts: Counts
    public let blockers: [AccessChangeBlockerLenient]
    public let affectedPagePaths: [String]
    public let hiddenPageCount: Int

    public static func decode(_ data: Data) throws -> AccessChangePreviewLenient {
        guard let object = try JSONSerialization.jsonObject(with: data) as? [String: Any],
            let digest = object["previewDigest"] as? String
        else {
            throw PageAccessLenientDecodeError.notAnObject
        }
        let risk = object["risk"] as? [String: Any] ?? [:]
        let impact = object["impact"] as? [String: Any] ?? [:]
        let counts = impact["counts"] as? [String: Any] ?? [:]
        let diff = object["diff"] as? [String: Any] ?? [:]
        let linkShare = diff["linkShare"] as? [String: Any]
        return AccessChangePreviewLenient(
            hasChanges: object["hasChanges"] as? Bool ?? true,
            // A missing flag must not let a proposal through.
            approvable: object["approvable"] as? Bool ?? false,
            previewDigest: digest,
            expands: risk["expands"] as? Bool ?? false,
            contracts: risk["contracts"] as? Bool ?? false,
            changesInheritance: risk["changesInheritance"] as? Bool ?? false,
            proposerLosesManage: risk["proposerLosesManage"] as? Bool,
            linkShareChange: linkShare?["change"] as? String,
            linkShareExplanation: linkShare?["explanation"] as? String,
            counts: Counts(
                usersLosingRead: counts["usersLosingRead"] as? Int,
                usersGainingRead: counts["usersGainingRead"] as? Int,
                usersLosingManage: counts["usersLosingManage"] as? Int,
                governedPageCount: counts["governedPageCount"] as? Int,
                descendantPageCount: counts["descendantPageCount"] as? Int
            ),
            blockers: AccessChangeBlockerLenient.decodeList(impact["blockers"]),
            affectedPagePaths: (impact["pages"] as? [[String: Any]] ?? []).compactMap { $0["path"] as? String },
            hiddenPageCount: impact["hiddenCount"] as? Int ?? 0
        )
    }
}

public enum AccessChangePlanState: Sendable, Equatable {
    case proposed, stale, rejected, expired, executing, completed, failed
    /// A state this build does not know; shown as unreadable.
    case unknown(String)

    init(raw: String?) {
        switch raw {
        case "proposed": self = .proposed
        case "stale": self = .stale
        case "rejected": self = .rejected
        case "expired": self = .expired
        case "executing": self = .executing
        case "completed": self = .completed
        case "failed": self = .failed
        default: self = .unknown(raw ?? "")
        }
    }
}

/// A stored plan (`POST /access-change-plans`, `GET /access-change-plans/{planId}`).
public struct AccessChangePlanLenient: Sendable, Equatable {
    public let planId: String
    public let state: AccessChangePlanState
    /// The Web approval screen. `nil` when the server has no trusted base URL;
    /// the app never builds one from the workspace URL.
    public let reviewUrl: String?
    public let expiresAt: String?
    /// The server's own wait before a running plan is worth reading again.
    public let retryAt: String?

    public static func decode(_ data: Data) throws -> AccessChangePlanLenient {
        guard let object = try JSONSerialization.jsonObject(with: data) as? [String: Any],
            let planId = object["planId"] as? String
        else {
            throw PageAccessLenientDecodeError.notAnObject
        }
        let execution = object["execution"] as? [String: Any]
        return AccessChangePlanLenient(
            planId: planId,
            state: AccessChangePlanState(raw: object["state"] as? String),
            reviewUrl: object["reviewUrl"] as? String,
            expiresAt: object["expiresAt"] as? String,
            retryAt: execution?["retryAt"] as? String
        )
    }
}

/// The three plan calls. A non-2xx answer throws `AccessChangeFailure`; a
/// transport failure propagates as the underlying error.
public enum AccessChangeAPI {
    public static func preview(command: AccessChangeCommand, using client: AuthenticatedAPIClient) async throws -> AccessChangePreviewLenient {
        let (data, status) = try await client.post("access-change-plans/preview", json: AccessChangeProposeBody(command: command, previewDigest: nil))
        guard status.isSuccessfulHTTPStatus else { throw AccessChangeFailure.from(status: status, data: data) }
        return try AccessChangePreviewLenient.decode(data)
    }

    public static func create(command: AccessChangeCommand, previewDigest: String, idempotencyKey: String, using client: AuthenticatedAPIClient) async throws -> AccessChangePlanLenient {
        let (data, status) = try await client.post(
            "access-change-plans",
            json: AccessChangeProposeBody(command: command, previewDigest: previewDigest),
            headers: ["Idempotency-Key": idempotencyKey]
        )
        guard status.isSuccessfulHTTPStatus else { throw AccessChangeFailure.from(status: status, data: data) }
        return try AccessChangePlanLenient.decode(data)
    }

    public static func read(planId: String, using client: AuthenticatedAPIClient) async throws -> AccessChangePlanLenient {
        let (data, status) = try await client.get("access-change-plans/\(planId)")
        guard status.isSuccessfulHTTPStatus else { throw AccessChangeFailure.from(status: status, data: data) }
        return try AccessChangePlanLenient.decode(data)
    }
}
