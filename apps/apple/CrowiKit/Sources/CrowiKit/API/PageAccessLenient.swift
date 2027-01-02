import Foundation

public enum PageAccessLenientDecodeError: Error, Equatable {
    case notAnObject
    case httpError(status: Int)
}

/// One policy binding as the page-access read returns it and the plan
/// command takes it: every field a plain string, so a level this build does
/// not know is carried through unchanged.
public struct PageAccessBindingLenient: Sendable, Equatable, Hashable {
    public let principalType: String
    public let principalId: String
    public let level: String

    public init(principalType: String, principalId: String, level: String) {
        self.principalType = principalType
        self.principalId = principalId
        self.level = level
    }

    static func decodeList(_ raw: Any?) -> [PageAccessBindingLenient] {
        guard let list = raw as? [[String: Any]] else { return [] }
        return list.compactMap { entry in
            guard let type = entry["principalType"] as? String, let id = entry["principalId"] as? String, let level = entry["level"] as? String else { return nil }
            return PageAccessBindingLenient(principalType: type, principalId: id, level: level)
        }
    }
}

/// `GET /pages/{pageId}/access/summary`. Decoded leniently: a field the
/// host omits degrades to the value that shows the least (no entry, no
/// editing), never to a throw.
public struct PageAccessSummaryLenient: Sendable, Equatable {
    public let authorityMode: String?
    public let canManage: Bool
    /// `false` only for the top page, which always follows the wiki-wide
    /// default. Absent on a host that predates the field: treated as allowed.
    public let ownPolicyAllowed: Bool
    public let policyState: String?
    /// The page the policy is inherited from, when it is.
    public let inheritedFromPath: String?

    public var isModel: Bool { authorityMode == "model" }

    /// The page screen shows the "Access" item to every reader once the RBAC
    /// model is in force; a caller who cannot manage the page gets the
    /// read-only view of the policy.
    public var showsAccessEntry: Bool { isModel }

    /// Whether the caller may go on to change the policy.
    public var allowsManaging: Bool { isModel && canManage }

    public static func decode(_ data: Data) throws -> PageAccessSummaryLenient {
        guard let object = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw PageAccessLenientDecodeError.notAnObject
        }
        return PageAccessSummaryLenient(
            authorityMode: object["authorityMode"] as? String,
            canManage: object["canManage"] as? Bool ?? false,
            ownPolicyAllowed: object["ownPolicyAllowed"] as? Bool ?? true,
            policyState: object["policyState"] as? String,
            inheritedFromPath: (object["inheritedFrom"] as? [String: Any])?["path"] as? String
        )
    }

    /// The page a new child of `originPath` would inherit its access from:
    /// the page itself when it carries its own policy, otherwise the ancestor
    /// it inherits from. `nil` when that is not known (root default, or a
    /// path the caller may not see).
    public func inheritanceSourcePath(originPath: String) -> String? {
        guard isModel else { return nil }
        switch policyState {
        case "explicit": return originPath
        case "inherited": return inheritedFromPath
        default: return nil
        }
    }

    public static func fetch(pageId: String, using client: AuthenticatedAPIClient) async throws -> PageAccessSummaryLenient {
        let (data, status) = try await client.get("pages/\(pageId)/access/summary")
        guard status.isSuccessfulHTTPStatus else { throw PageAccessLenientDecodeError.httpError(status: status) }
        return try decode(data)
    }
}

/// `GET /pages/{pageId}/access/policy`. `isManager` is the `view: manager`
/// variant, the only one an edit may start from.
public struct PageAccessPolicyLenient: Sendable, Equatable {
    public struct UserName: Sendable, Equatable {
        public let name: String
        public let username: String
    }

    public let isManager: Bool
    public let policyState: String?
    public let bindings: [PageAccessBindingLenient]
    public let everyoneRoleId: String
    public let roleNames: [String: String]
    public let userNames: [String: UserName]

    public static func decode(_ data: Data) throws -> PageAccessPolicyLenient {
        guard let object = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw PageAccessLenientDecodeError.notAnObject
        }
        var users: [String: UserName] = [:]
        for (id, value) in object["userNames"] as? [String: Any] ?? [:] {
            guard let entry = value as? [String: Any], let name = entry["name"] as? String else { continue }
            users[id] = UserName(name: name, username: entry["username"] as? String ?? "")
        }
        return PageAccessPolicyLenient(
            isManager: object["view"] as? String == "manager",
            policyState: object["policyState"] as? String,
            bindings: PageAccessBindingLenient.decodeList(object["bindings"]),
            everyoneRoleId: object["everyoneRoleId"] as? String ?? "",
            roleNames: (object["roleNames"] as? [String: String]) ?? [:],
            userNames: users
        )
    }

    public static func fetch(pageId: String, using client: AuthenticatedAPIClient) async throws -> PageAccessPolicyLenient {
        let (data, status) = try await client.get("pages/\(pageId)/access/policy")
        guard status.isSuccessfulHTTPStatus else { throw PageAccessLenientDecodeError.httpError(status: status) }
        return try decode(data)
    }
}

/// A role as `GET /me/roles` names it.
public struct NamedRoleLenient: Sendable, Equatable, Hashable {
    public let id: String
    public let name: String
}

/// `GET /me/roles`: the caller's own active roles, plus the implicit
/// everyone role (whose id the everyone row of a policy is bound to).
public struct MyRolesLenient: Sendable, Equatable {
    public let roles: [NamedRoleLenient]
    public let implicitRoles: [NamedRoleLenient]

    public static func decode(_ data: Data) throws -> MyRolesLenient {
        guard let object = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw PageAccessLenientDecodeError.notAnObject
        }
        func roles(_ raw: Any?) -> [NamedRoleLenient] {
            (raw as? [[String: Any]] ?? []).compactMap { entry in
                guard let id = entry["id"] as? String, let name = entry["name"] as? String else { return nil }
                return NamedRoleLenient(id: id, name: name)
            }
        }
        return MyRolesLenient(roles: roles(object["roles"]), implicitRoles: roles(object["implicitRoles"]))
    }

    public static func fetch(using client: AuthenticatedAPIClient) async throws -> MyRolesLenient {
        let (data, status) = try await client.get("me/roles")
        guard status.isSuccessfulHTTPStatus else { throw PageAccessLenientDecodeError.httpError(status: status) }
        return try decode(data)
    }
}

/// One row of the member directory (`GET /users`).
public struct MemberLenient: Sendable, Equatable, Hashable, Identifiable {
    public let id: String
    public let name: String
    public let username: String
}

public struct MemberListLenient: Sendable, Equatable {
    public let users: [MemberLenient]

    public static func decode(_ data: Data) throws -> MemberListLenient {
        guard let object = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw PageAccessLenientDecodeError.notAnObject
        }
        let users = (object["users"] as? [[String: Any]] ?? []).compactMap { entry -> MemberLenient? in
            guard let id = entry["_id"] as? String, let username = entry["username"] as? String else { return nil }
            return MemberLenient(id: id, name: entry["name"] as? String ?? username, username: username)
        }
        return MemberListLenient(users: users)
    }

    public static func fetch(query: String, limit: Int = 20, using client: AuthenticatedAPIClient) async throws -> MemberListLenient {
        var items = [URLQueryItem(name: "limit", value: String(limit))]
        if !query.isEmpty { items.append(URLQueryItem(name: "q", value: query)) }
        let (data, status) = try await client.get("users", query: items)
        guard status.isSuccessfulHTTPStatus else { throw PageAccessLenientDecodeError.httpError(status: status) }
        return try decode(data)
    }
}
