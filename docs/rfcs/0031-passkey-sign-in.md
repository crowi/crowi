# RFC-0031: Passkey sign-in

- **Status**: Draft
- **Created**: 2026-12-23
- **Target**: Crowi 2.4, after two-factor authentication
- **Depends on**:
  - [RFC-0019](0019-totp-two-factor-auth.md) — Phase 1 authentication, session issuance, credential revocation, local security settings and operator recovery.
- **Related**:
  - [RFC-0014](0014-auth-provider-plugins.md) — trusted public URLs, external identities and their unlinking rules.
  - [RFC-0028](0028-discord-sign-in-role-sync.md) — external sign-in and role synchronization.
  - [RFC-0010](0010-oauth-and-api-access.md), [RFC-0012](0012-crowi-cli.md), [RFC-0016](0016-ios-native-app.md) and [RFC-0022](0022-mcp-oauth-connector.md) — browser authorization flows for clients.

## §0 Summary

A person with a local password can register multiple passkeys in their account security settings and sign in using a passkey alone. The authenticator must verify the person using its own mechanism, such as a PIN or biometric check. Possession of the credential together with this user verification satisfies Crowi's two-factor assurance. Signing in with a passkey requires neither the password nor an authenticator-app code, even on an account with TOTP enabled.

The password remains a recovery path, subject to the existing two-factor policy. Passkeys belong to a particular wiki hostname and account. Account recovery by email invalidates them all, and the existing operator recovery command gains the same ability. The browser's conditional autofill and an explicit passkey button share the same verification boundary, which also serves in-place editor reauthentication.

## §1 Motivation and current structure

The 2.4 roadmap promises support for authenticator-app codes and sign-in with passkeys (`apps/crowi-site/src/dictionaries/en.json:197`). Passkeys allow people to use the device's sign-in capabilities and avoid entering reusable secrets into a form. In a self-hosted wiki, the recovery path and the public hostname matter just as much as the browser interaction. A person must be able to regain access after losing a device or moving a wiki.

The following anchors refer to `dev-2.4` at `5dc90d4b1859f36d720e0780714baa31d471fbc6`, before the RFC-0019 implementation. The two-factor work establishes the shared architecture; this RFC adds one authentication method to it.

| Existing boundary | Consequence for passkeys |
| --- | --- |
| Password sign-in checks the account and issues Web tokens (`packages/api/src/hono/handlers/token-auth.ts:76-127`). The common authentication middleware reads the account and checks the session generation (`packages/api/src/hono/middleware/auth.ts:323-343`). | Use the central interactive session-issuance boundary introduced by RFC-0019, with the same account and revocation authority. |
| Identity linking requires a Web session (`packages/api/src/hono/handlers/federated-auth.ts:154-164`), and unlinking is anchored on the availability of password sign-in (`packages/api/src/auth/auth-provider-linking.ts:258-279`). | Account security settings are interactive operations, anchored on the same recovery path. |
| Password changes end other Web sessions and preserve integration credentials (`packages/api/src/hono/handlers/me.ts:488-574`). Administrator resets remove the password (`packages/api/src/service/password-reset-link.ts:18-31`). | Extend the existing credential transitions, including recovery that is initiated by an administrator. |
| The public URL resolver supplies trusted Web and API origins independently of request headers (`packages/api/src/crowi/index.ts:570-590`, `packages/api/src/util/env-schema.ts:874-905`). | Derive the WebAuthn relying party from the configured Web origin. |
| The shared login client stores tokens immediately (`packages/web/src/lib/auth-login.ts:19-33`), and the editor preserves its buffer while reauthenticating (`packages/web/src/lib/session-reauth-context.tsx:85-106,175-238`). | Extend the shared login path and make resumption depend on the original editor's identity. |

## §2 Goals and scope

- Offer optional passkey sign-in with explicit registration, account-level management, browser autofill and in-place reauthentication.
- Preserve password, TOTP, backup-code and external sign-in paths, including the existing recovery and integration credential contracts.
- Support platform authenticators, external security keys capable of user verification and synced passkeys, with consistent behavior on a small deployment of one or a few API replicas.
- Bind registration and authentication to the intended wiki, make credential removal authoritative on the server, and allow operators to reset authentication factors even when encryption or mail configuration is unavailable. Recovery of a lost password still requires working mail delivery.

Outside the scope of this RFC are passkeys as a second step of password sign-in, passwordless account enrollment, organization-wide enforcement or recent-MFA guards for arbitrary operations, native WebAuthn transports, automatic passkey creation, enterprise attestation, related-origin requests and synchronization of credential deletion to device providers. RFC-0019's later enforcement phase remains separate.

The implementation specs own record formats, function names, exact protocol adapters and interfaces, limits, detailed processing steps, screen copy and test cases. No new environment variables are introduced.

## §3 Accounts and authentication assurance

### §3.1 Eligibility

Only active accounts with a configured local password may enroll and authenticate with passkeys, and only while local sign-in is permitted by the wiki's authentication policy. Enrollment also requires a final Web session. The server checks eligibility when offering and completing a known-account registration and when verifying a sign-in assertion. The anonymous sign-in options reveal no account information (§8).

A person who originally joined through Google or Discord can use passkeys after setting a password through the existing account settings, if the wiki permits local sign-in. An external-only account remains dependent on its provider. Passkey sign-in performs local authentication, with the same relationship to Discord membership and role synchronization as password sign-in under RFC-0028. It grants no fresh provider authorization. The password requirement also preserves the current external identity unlinking guarantee.

The current administrative authentication settings reject enabling the legacy password-disable and third-party-required flags (`packages/api/src/hono/handlers/admin/auth.ts:61-90`). The passkey path must nonetheless respect both restrictions wherever stored or enforced. Changes to the general password sign-in policy and its existing administrative controls are outside this RFC. If local sign-in becomes prohibited, already enrolled keys cease to authorize sign-in, and an operator can remove them through §6.

### §3.2 The proof

A passkey is a discoverable WebAuthn public-key credential. Registration and authentication both require user presence and user verification (UV), including server-side enforcement of those flags. A credential that cannot perform UV is refused. Crowi requests no attestation and accepts both device-bound and backup-eligible credentials, including synced passkeys. Verification of possession and local identity is sufficient for Crowi's MFA assurance, without asserting hardware protection, authenticator provenance or conformance to a particular regulatory assurance level. [WebAuthn Level 3, §§5–7](https://www.w3.org/TR/webauthn-3/).

The RFC-0019 interactive issuance service is the sole path to a final Web session. A verified passkey assertion adds a server-recognized authentication source to that service, with an explicit WebAuthn method (`webauthn`) in the authentication-method claim and the shared MFA assurance predicate. It records the actual verification time. The reserved hardware/software-key classifications require evidence beyond the backup flags. The recorded method does not assert a password, TOTP or external-provider proof. The browser cannot select an assurance level or request exemption from TOTP.

| Sign-in or credential use | Completion |
| --- | --- |
| Passkey | Verified assertion for an eligible account produces a final Web session, regardless of TOTP enrollment. |
| Password | Existing RFC-0019 path, with TOTP or a backup code where enrolled. A passkey is unavailable as the second step. |
| External provider | Existing provider validation and external handoff. |
| Email reset | Existing staged recovery with TOTP or a backup code where enrolled, with the additional revocation in §6. |
| Web session refresh | Existing generation and status checks, preserving authentication methods and time. |
| PAT or OAuth credential | Existing API credential boundary and scope checks. |

TOTP remains independently configurable with its existing password and factor proofs. When enabling TOTP, the settings explain that registered passkeys remain usable and offer a way to review them.

## §4 Registration and credential management

Account security settings expose a person's own passkeys, with a name the person can change, creation and last-use times, and removal. Multiple keys are supported within a per-account limit. Registration is a deliberate action with a confirmation of the result. Removing a key revokes it at the wiki; the corresponding entry on the device may require separate removal through the device's credential manager.

Viewing and managing this list require a Web session. Adding a passkey always requires fresh local authentication specifically for that registration, even immediately after sign-in. The person either submits their current password (and, if enrolled in TOTP, a valid TOTP or backup code) or completes a fresh UV assertion with an already registered passkey belonging to the same account. This assertion uses a challenge dedicated to the registration intent. The server verifies the proof against the current account using the existing password and factor verification and replay protection. The proof also carries its own per-account attempt limit, which counts password guesses as well as TOTP and backup-code guesses. This limit is new: password verification inside a signed-in session has none today, and the two-factor self-service limit covers only its own operations. Reaching the limit refuses further proofs for a bounded time, changes no account state, and keeps counting when Redis is absent or unreachable. An existing session's authentication methods and time are insufficient to authorize an addition. The newly created credential cannot serve as this proof. The same requirement for a new proof of identity already applies to changing a password (`packages/api/src/hono/handlers/me.ts:506-535`) and starting TOTP enrollment.

The server binds the fresh proof to a single registration intent for the initiating account, Web session, generations and trusted origin. Only successful verification for that intent authorizes issuance of its registration options and an opaque, short-lived authorization held in the initiating browser's memory. Completion requires presenting this single-use authorization with its browser binding. It cannot be obtained or retrieved by replaying a session token, an unrelated sign-in result, external handoff, activation, invitation or email recovery. An expired or failed registration requires new proof. The operation-specific proof does not issue a new sign-in session. Requests use the existing protected request-origin and browser-binding rules.

Renaming and removal require server-verified local authentication for the same account within a short, bounded period. For a person without TOTP enrollment, a password or UV passkey sign-in suffices. For a person with TOTP enrollment, a password sign-in completed with a TOTP or backup code, or a UV passkey sign-in suffices. External handoff, activation, invitation and email recovery alone are insufficient, and session refresh preserves the original authentication time. The account settings offer reauthentication when needed, with the identity guard in §8. API credentials cannot obtain any of these proofs or access passkey management.

```mermaid
sequenceDiagram
    actor Person
    participant Browser
    participant API as Crowi API
    participant Key as Authenticator
    participant DB as Account in MongoDB
    Person->>Browser: Add passkey
    Browser->>API: Begin an account-bound registration intent
    API-->>Browser: Request fresh local proof for this intent
    Browser->>API: Submit current password and required factor or existing UV assertion
    API->>API: Verify and consume operation-specific proof
    API-->>Browser: Account-bound options with existing credentials excluded
    Browser->>Key: Create discoverable credential with UV
    Key-->>Browser: Registration response
    Browser->>API: Complete registration
    API->>DB: Commit verified credential if account state still matches
    DB-->>API: Committed account
    API-->>Browser: Updated session and registration result
```

The account-bound ceremony is valid only for the initiating account, Web session, session generation, security state, purpose and trusted origin. Eligibility, the unused registration authorization and its expiry must be checked again at completion. The authorization is consumed on the first completion attempt. Only successful verification can append a new credential, with eligibility and the bound security state checked in the conditional account update. A failed or abandoned ceremony cannot authorize a new sign-in method or discard an existing usable key.

Every registration options response must include `excludeCredentials` containing all credentials already registered by that account for the current RP ID (§5.1). Each entry carries the credential ID only, with no `transports` hints, even though the library's registration example passes them: a browser may skip an excluded entry whose hints do not name the transport the authenticator is connected over, so inaccurate stored hints let the exclusion lapse ([WebAuthn Level 3, §5.1.3](https://www.w3.org/TR/webauthn-3/#sctn-createCredential)). A credential provider may otherwise replace its existing discoverable credential for the same RP and user handle before Crowi commits the new registration. If the selected authenticator already holds an excluded credential, guide the person to choose another authenticator or credential provider. Existing credentials stay usable even if an additional registration is rejected, cancelled or fails to commit. Crowi allows only one active registration ceremony per account, bounds its lifetime and aborts outstanding browser creation on cancellation or expiry. A subsequent ceremony obtains new exclusions from the authoritative account. [WebAuthn Level 3, §5.4](https://www.w3.org/TR/webauthn-3/#dictionary-makecredentialoptions).

Addition and removal atomically advance the shared Web-session and pending-authentication generations. The initiating Web session receives replacement tokens with its original assurance and authentication time. Other Web sessions expire, and existing API credentials survive ordinary self-service changes. Renaming is metadata and has no revocation effect. These are the same boundaries established by the preceding two-factor implementation. Recovery that revokes all credentials is a distinct operation (§6).

## §5 Durable verification and trust boundaries

### §5.1 Account ownership and storage

```mermaid
erDiagram
    USERS {
        ObjectId _id PK "Existing identity"
        object mfa "Extended with embedded passkeys"
    }
    EMBEDDED_PASSKEY {
        string credentialId "New, globally unique"
    }
    WEBAUTHN_CHALLENGES {
        ObjectId expectedUserId FK "New, optional for a known-account intent"
    }
    USERS ||--o{ EMBEDDED_PASSKEY : contains
    USERS o|--o{ WEBAUTHN_CHALLENGES : binds_known_intent
```

The passkey list lives inside the account so enrollment, removal, security generations and recovery can be made authoritative in one MongoDB document update. A globally unique, case-sensitive credential identity is enforced across accounts and within each bounded list, including concurrent registration. A duplicate credential ID is rejected and the server never replaces verification material of an existing entry during registration. The registration commit also checks that the credential set used to generate the exclusions still agrees with the current account. A stable opaque WebAuthn user handle is assigned to each account and survives removal of its last passkey. It contains no email address, username or other personal data, and cannot identify a different account when a name is reused.

The new challenge collection supports sign-in before the account is known. A known-account registration may use the existing bounded account challenge mechanism, or the same collection with account binding. In either case it must satisfy §4. Crowi's default MongoDB deployment is standalone (`docker-compose.yml:30-39`), so the design requires single-document atomic writes and works without Redis or multi-document transactions.

The authenticator retains private material and performs the local identity check. Crowi stores public verification material and account-management metadata, including the registered RP ID, and does not depend on the encryption key to verify a passkey. Credential internals are excluded from ordinary User representations and public API responses.

### §5.2 Authentication ceremony

```mermaid
sequenceDiagram
    participant Browser
    participant API as Crowi API
    participant DB as MongoDB
    participant Key as Authenticator
    Browser->>API: Request account-independent options
    API->>DB: Persist expiring browser-bound challenge
    API-->>Browser: Options
    Browser->>Key: Select credential and verify person
    Key-->>Browser: Signed assertion
    Browser->>API: Complete authentication
    API->>DB: Consume challenge once and resolve credential owner
    API->>API: Verify assertion against trusted expectations
    API->>DB: Confirm current eligibility and credential, commit verified state
    DB-->>API: Authorized account generation
    API-->>Browser: Final Web session through shared issuance
```

The challenge is a single-use proof of freshness, independent of the existing TOTP challenge purposes. Reusing RFC-0019's browser binding and pending transport preserves host-only, strict same-site cookies, independent tab attempts, protected request origins and non-cacheable responses. The WebAuthn nonce and the pending-transport secret serve distinct purposes. A pending challenge grants no authenticated access. Every options issuance resets the binding cookie's 300-second lifetime, retaining its existing value when present, and returns the challenge lifetime for client scheduling (§8). The challenge expires no later than that binding window. Expiry is enforced at verification independently of eventual database cleanup. A consumed challenge is unusable after failure or interruption, so retrying starts a fresh ceremony with a new nonce and pending token.

Crowi requires the returned discoverable user handle to match the credential's owning account and verifies the ceremony type, RP ID, exact origin, challenge, flags and signature against server-owned expectations. It refuses cross-origin embedded ceremonies. A known-account intent can further constrain the owner and its security generation, but cannot confer authority. The verification library is responsible for the protocol and cryptographic checks.

Anonymous options cannot snapshot a user's generation. Authority comes from the current credential and eligible account at verification time. The final conditional account update must establish that the verified credential, account status and relevant generations still agree with the verification snapshot, including concurrent counter changes. On a conflicting change the attempt fails and the person may start a fresh challenge. An intervening deletion or recovery cannot mint a usable session from stale proof. If a generation advances after the commit, issuance still uses the generation that was authorized, so the issued token is already stale and the normal token check rejects it.

### §5.3 Counters and backup state

A zero-only counter is valid. A non-increasing counter where either value is nonzero may indicate a cloned or malfunctioning authenticator or out-of-order requests. WebAuthn leaves the response to the relying party's risk assessment. SimpleWebAuthn's server documentation recommends using the persisted counter in verification, and its current verifier rejects such responses. Crowi uses the library's check with the stored counter. It records the anomaly as a failed attempt, without automatically deleting the key or suspending the account. The person can retry with a fresh challenge, use another key or use the existing recovery path. The event describes a rejected counter, since the library can reject it before verifying the signature. [WebAuthn §6.1.1](https://www.w3.org/TR/webauthn-3/#sctn-sign-counter), [SimpleWebAuthn server documentation](https://simplewebauthn.dev/docs/packages/server), [verifier source](https://github.com/MasterKale/SimpleWebAuthn/blob/v14.2.1/packages/server/src/authentication/verifyAuthenticationResponse.ts).

Backup eligibility and current backup state are distinct. Crowi accepts backup-eligible credentials and checks state consistency according to the WebAuthn verification rules, retaining the verified state and counter with the credential. The server does not infer an authenticator's protection level from these values.

## §6 Recovery and revocation

The existing two-factor implementation separates Web-session, API-credential, pending authentication and mail-link generations. A completed recovery is authoritative in the account update, including when cleanup of token records or auditing fails. All passkey removal effects below apply to keys registered under an earlier RP ID as well.

| Operation | Effect |
| --- | --- |
| Lose one or all passkeys | Sign in with a remaining key or the existing password path, including TOTP or a backup code when enrolled. Use §4 to remove lost keys and register replacements. |
| Change one's own password while signed in | Require the current password as today and keep every passkey. Preserve the existing password-change revocation rules, including retention of API credentials. Invalidate any in-progress passkey registration under the previous security generation. The success screen offers a review of registered passkeys. |
| Request a reset email, open the link or fail factor verification | Preserve credentials. Where TOTP is enabled, the new password remains staged pending successful factor verification. |
| Complete password reset by email | Remove every passkey atomically with the new password and the existing Web/API, pending-authentication and reset-link revocation. Keep TOTP and remaining backup codes under the established staged recovery rules. Explain the effect before confirmation. |
| Administrator initiates password reset (including the reset after provider unlink) | Remove all passkeys in the same update that removes the password, before sending mail. Keep TOTP and the existing administrator-reset generation rules (API credentials are revoked upon completed email recovery). If delivery fails, restore mail delivery, then resend the reset from the admin panel or have the person request a new reset email from the sign-in screen. Until email recovery succeeds, local sign-in is unavailable. |
| Ordinary logout or Web-session-only revocation | Registered keys remain valid for fresh authentication. |
| Operator resets authentication factors | Remove TOTP, backup codes and every passkey with the existing all-credential recovery operation, including Web/API credentials, bound pending challenges and mail links. |
| Suspend an account | Reject authentication and credential management while suspended and prevent pre-suspension sessions or bound intents from reviving. Retain keys for fresh authentication after reactivation. |
| Delete an account | Remove its passkeys with the account's credential state. A reused name or email conveys no ownership of an old key. |

Password recovery by email is a compromise-recovery operation. Keeping an attacker-enrolled key would enable the attacker to return after the password is restored. Conversely, an attacker controlling the mailbox of a person without TOTP can already recover the local password and will now also remove the person's keys. The normal password and mail recovery assumptions therefore remain part of account security. For an enrolled account, email alone still cannot bypass TOTP. The operator recovery path addresses loss of both the authenticator and backup codes.

The existing `crowi-admin mfa disable` command is widened, including for accounts whose only enrolled additional credential is a passkey. The command retains the established confirmation, reason and audit contract. The confirmation identifies the factors that will be removed and the credentials that will be revoked, and directs the operator to check whether the person knows their password, can recover it through mail, or has an eligible external sign-in path. If their only working sign-in is a passkey and their password is lost, removing that key can lock them out until mail is restored. An account with neither an enabled TOTP factor nor any registered passkey produces the existing no-change result. A pending enrollment alone does not count as a registered factor. A single atomic update performs this reset and preserves the password and external identities. It can be run on a live wiki of compatible replicas using direct database access, even by an operator whose sole administrator account is locked out. The reset does not depend on HTTP, Redis, configuration decryption or mail. Existing credential checks, including periodic checks on realtime connections, enforce the revocation.

The factor reset cannot set or restore a password. After an administrator-initiated password reset, password and passkeys remain absent if email delivery fails. The supported password recovery steps are the mail repair and new email request described above (`apps/crowi-site/content/docs/en/operations/admin.mdx:244`). Where an enrolled TOTP factor is also lost, operator factor reset may be needed to finish email recovery. With a missing or forgotten password and unavailable mail, local access cannot be recovered through `mfa disable` alone. The administration UI and operator documentation explain these limits before destructive resets. No operator password-setting interface is introduced.

## §7 Relying party, origins and operations

The relying party ID (RP ID) is the normalized hostname of the configured public Web origin, with no port or parent-domain override. The expected origin includes scheme, hostname and port and is taken from the existing trusted public URL resolution (`AUTH_PUBLIC_WEB_URL`, falling back to an origin-only `CLIENT_URL`). A separate `AUTH_PUBLIC_API_URL` is the API address. Host, Origin and forwarded request headers cannot establish the expected values. WebAuthn associates credentials with an RP ID, and Crowi deliberately selects the exact wiki hostname. [WebAuthn, RP ID definition](https://www.w3.org/TR/webauthn-3/#relying-party-identifier).

| Deployment or change | Who is affected and what fails |
| --- | --- |
| Stable HTTPS DNS name | Passkeys are available in compatible browsers. |
| Plain HTTP in production | Registration and passkey sign-in are unavailable for everyone. Under RFC-0019, people with TOTP enabled also cannot complete password sign-in, email password reset, or second-factor verification (including backup codes). Restore HTTPS or use operator factor reset as described below. HTTP localhost is allowed for development only. |
| IP literal (IPv4 or IPv6), unresolved trusted origin or unsuitable DNS name | Registration and passkey sign-in are unavailable for everyone on that address. Existing sign-in methods remain subject to their own origin and deployment requirements. |
| Browser-facing hostname changes, including a reverse proxy changing the public hostname | Every key enrolled under the previous hostname is unusable on the new one. Users need their existing recovery path and must enroll keys for the new RP. |
| Proxy changes only its upstream hostname, leaving public origin unchanged | Key binding is unaffected. The new proxy still has to serve the configured public Web origin and preserve the existing authentication transport. |
| Scheme or port changes while the hostname stays fixed | Verification at the changed origin fails until the trusted origin is updated. HTTPS with a different port can use the existing keys once configured. Production HTTP remains unsupported. |
| Database copied to another hostname | The copied credentials still belong to the old RP, so every copied key is unusable on the new hostname. |
| API served from a different origin | Same-site deployments can use the existing CORS and browser-binding cookie contract. Cross-site cookie restrictions can prevent ceremonies. Use a same-site reverse proxy or the existing same-origin deployment arrangement. |

WebAuthn is a secure-context API, and its Web RP ID is a domain. Crowi's production requirements above are its own deployment policy, even when a browser grants additional local exceptions. Intranet DNS names need to be accepted by the deployed browsers. The passkey feature being unavailable does not itself prevent Crowi from booting or using existing sign-in methods under their own rules. [MDN Web Authentication API](https://developer.mozilla.org/en-US/docs/Web/API/Web_Authentication_API), [MDN secure contexts](https://developer.mozilla.org/en-US/docs/Web/Security/Defenses/Secure_Contexts).

Before enrollment, account settings explain the hostname binding. A stored credential for a different RP is displayed as unusable here and can be removed after signing in another way and completing the removal proof in §4. Operators see the effective RP ID, public Web origin and availability or reason in startup diagnostics. Before a planned change, the documented preflight directs the operator to compare that logged RP ID with the proposed public hostname and warns that a difference will invalidate sign-in with every key registered for the current hostname. It also explains the HTTP and IP-address restrictions and directs the operator to confirm password, TOTP, backup-code and mail recovery before applying the change. For a move from HTTPS to production HTTP, the advance notice explicitly identifies TOTP-enrolled users as losing both passkey access and the usual local password and email recovery paths, even with valid TOTP or backup codes (the RFC-0019 sign-in gate rejects those HTTP origins). The operator must restore HTTPS for those paths to work or reset the person's factors with `crowi-admin mfa disable` to permit local authentication on HTTP under the existing password-only rules. The reset removes all passkeys as well and requires a known password or working mail recovery to regain local access (§6). People with a passkey and no TOTP enrollment still need their password or working mail on HTTP. On startup at the new hostname, diagnostics warn if existing keys are bound to a different RP, without disclosing individual accounts. The deployment and account-security documentation include this guidance in both languages. Runtime mismatches receive generic authentication errors with separate operator diagnostics. Public capability information describes the wiki and browser only.

For a hostname migration, announce the loss of passkey access, verify the recovery paths, stop the replicas, update the public URLs and proxy configuration, and start the new deployment. People sign in through their existing recovery path, enroll at the new hostname and remove obsolete keys from their settings. There is no automatic conversion of an existing key to another RP.

The 2.4 upgrade likewise takes a maintenance window. Stop all API replicas, apply any required migrations and indexes, then start replicas of the same build before making passkey enrollment available. Old accounts begin with no registered passkeys. An operator leaving incompatible replicas running risks old recovery paths that fail to revoke new passkeys. The maintenance procedure closes that window.

Rolling back to a build without this passkey revocation contract requires permanently invalidating every registered passkey before starting the old build. Announce the loss of passkey access, confirm the alternative sign-in and recovery paths, and stop all replicas. Using a documented, passkey-aware maintenance procedure that runs while every replica is stopped, remove all stored passkeys for all accounts and all RP IDs (including suspended accounts), advance the Web-session and pending-authentication generations for affected accounts, and discard all outstanding passkey registration and authentication intents, including their operation-specific authorizations. Preserve passwords, TOTP, backup codes and external identities. Verify that there are no stored passkeys or outstanding passkey ceremonies before starting the old replicas. The release must supply this procedure in its rollback instructions, with a way to resume and verify completion if interrupted. If the purge cannot be completed, keep the wiki stopped until a compatible build or the completed purge is available.

The older password-reset and operator factor-reset paths cannot remove passkeys. Thus a rollback that leaves dormant keys in storage would resurrect a compromised credential on the next upgrade, even if the person recovered their account while using the old build. Re-upgrading after rollback must start with an empty passkey list for every account. Backups or data imports that restore pre-rollback passkey records must undergo the same purge before passkey sign-in is enabled again. Users must enroll new keys. A stale entry in a device's credential manager cannot authenticate against a wiki that has removed it. This maintenance contract also covers the absence of an encryption key or working mail in the stopped deployment.

## §8 Browser and client behavior

The public sign-in form offers an explicit passkey sign-in action and, when supported, conditional mediation (browser autofill alongside the existing username/password input). It uses discoverable credentials and account-independent authentication options, with an empty allowed-credential list. Neither an entered email address nor the availability of a passkey in the database changes the options, the public capability response or the failure information. Browser autofill presents credentials it holds for the RP. Error responses for unknown accounts, unavailable credentials, rejected signatures and policy failures are indistinguishable to an unauthenticated caller, with practical attention to response timing. [MDN conditional mediation](https://developer.mozilla.org/en-US/docs/Web/API/PublicKeyCredential/isConditionalMediationAvailable_static), [Sign in with a passkey through form autofill](https://web.dev/articles/passkey-form-autofill).

Only the currently selected authentication attempt can persist final tokens. Switching to password sign-in, an explicit passkey ceremony, leaving the form or receiving an applicable session from another tab cancels the pending conditional request. For a supported browser, the sign-in form starts conditional mediation once when opened, including when the shared editor reauthentication dialog opens. The browser can keep a conditional request pending for the entire lifetime of the document, so Crowi tracks the server-provided challenge lifetime (§5.2) and aborts its pending browser request at expiry. Expiry alone never triggers another issuance. The next user-initiated focus or deliberate interaction with the sign-in field (including a field that already has focus) starts conditional mediation with fresh options when no valid attempt remains. The explicit passkey button cancels any conditional attempt and obtains fresh options for its own ceremony. Repeated interactions while an options request or valid conditional attempt is pending do not issue more challenges. [WebAuthn Level 3, authenticator assertion algorithm](https://www.w3.org/TR/webauthn-3/#sctn-getAssertion).

If the browser was suspended or the challenge or binding expires during credential selection or delivery, the server still rejects the assertion through the generic failure path. The client discards the completed or failed attempt, offers a visible retry and obtains a new challenge on the next deliberate retry, field interaction or passkey button action. It cannot distinguish expiry from credential or account failure based on the server response. Cancellation likewise permits a new deliberate attempt. No challenge is renewed continuously or automatically after failure, and all replacements spend the same account-independent budgets (§9). A rate-limit response leaves password and external sign-in available and permits a later deliberate passkey retry when the budget permits. There is no silent fallback to another method.

The browser and authenticator provide their own verification and selection UI. Crowi preserves accessible form labels, keyboard and password-manager interaction, paste and code entry support, and clear cancellation and recovery actions. Browser support is detected at runtime, with the explicit action and existing sign-in methods available as appropriate. [SimpleWebAuthn browser documentation](https://simplewebauthn.dev/docs/packages/browser), [WCAG 2.2 accessible authentication](https://www.w3.org/WAI/WCAG22/Understanding/accessible-authentication-minimum.html).

### §8.1 In-place reauthentication

The editor's reauthentication dialog offers the shared login experience, including passkeys. The original editor's immutable account ID is captured before token loss. Only a final session for that account may resume the editor, regardless of authentication method. Reauthentication must verify that the returned account matches before persisting the returned tokens. A session received from another tab must pass the same identity check before resuming the editor, and reauthentication in account security settings is subject to the same guard.

Selecting another account, cancelling or experiencing an error preserves the unsaved buffer. A different account or an unverifiable identity prevents saves, editing requests and reconnection of realtime sessions for that buffer. Only subsequent authentication as the original account, with the normal access checks, can resume those operations. The explicit discard action remains available. This protects authorship and disclosure even if another tab changes the browser's shared credentials while an editor remains open.

### §8.2 Browser-based OAuth clients

The CLI browser PKCE and device authorization flows already use Crowi's login page (`packages/cli/src/commands/login.ts:88-151`). MCP OAuth authorization (RFC-0022) and the iOS system browser session (RFC-0016) inherit the same Web path and preserve their redirect, callback and grant contracts. The iOS architecture uses the system authentication session, which supports WebAuthn in the context of the site being visited. The native app need not maintain an association with every self-hosted wiki domain to use this browser flow. [iOS and iPadOS passkey support](https://passkeys.dev/docs/reference/ios/).

## §9 Security, privacy and dependencies

Anonymous authentication challenge issuance is a new public resource cost. The server enforces short expiry, bounded request and credential sizes, per-browser issuance and submission budgets, network limits when the existing trusted-proxy configuration supports a reliable client address, and a wiki-wide anonymous issuance budget stored in MongoDB. The global budget limits abuse through fresh browser bindings. Every initial conditional request spends that budget, even on a page view or dialog open that ends in password or external sign-in or no sign-in at all. Each explicit ceremony and each replacement or retry consumes the same budget, without inspecting accounts or credentials. Size the limits for ordinary sign-in page views, editor dialog openings and deliberate retries across the deployment, including users with no registered passkeys, and verify that expected concurrent sign-ins can complete under those limits. A flood can exhaust the passkey budget temporarily for everyone, so these limits are independent of password and external sign-in. The next budget window restores availability. Challenge issuance and submission are excluded from the API client's automatic token refresh and request replay.

Use the existing append-only security event stream for registration, revocation, renaming, recovery and anomalous authentication attempts. Events and operator diagnostics carry only allow-listed context. Raw credential IDs, public keys, signatures, challenges, cookies, tokens, user-supplied key names and biometric data are excluded from logs. When a passkey is added or removed, including bulk removal during recovery, send a security notice to the account's email if mail is configured. Delivery is best-effort after the authoritative update and cannot block or roll back any operation. Operator recovery keeps its configuration-independent database path even if subsequent notification delivery is unavailable.

The browser origin is a trust boundary. A script executing on the wiki origin can act with the person's current authority and interfere with fresh authentication. Web access and refresh tokens are stored in local storage (`packages/web/src/lib/auth-token.ts:80-83`), so theft of even freshly issued tokens must not be enough, by itself, to enroll a passkey. The registration-specific proof in §4 protects this boundary while allowing ordinary password changes to retain previously registered passkeys. The proof cannot protect more than the password it asks for, and two existing paths let the holder of a stolen Web session obtain a password. An account without a password can set a first one without being asked for a current one (`packages/api/src/hono/handlers/me.ts:504-535`). An account without a linked external identity can move its email address without the current password, with the confirmation sent only to the new address (`me.ts:197-324`, `packages/api/src/hono/handlers/email-change.ts:149-169`), and then use a password reset by email; two-factor authentication still stands in the way of that reset. In both cases the holder can already sign in with the password they obtained, so a passkey gives them nothing new, and closing those paths is a change to account settings outside this RFC. A person whose address was not moved recovers by a password reset by email, which replaces the password, removes every passkey and revokes the sessions (§6). If the address was moved, an administrator restores it first and then resets the password: that removes the password and every passkey at once, and completing the emailed reset revokes the remaining credentials (§6). Both the notices and the reset by email need mail to be configured. The restrictive CSP and sanitization work assumed by RFC-0019 is a prerequisite here too. Passkeys reduce exposure of reusable secrets at sign-in, while the available password and recovery paths still determine overall account security.

Crowi chooses `@simplewebauthn/server` and `@simplewebauthn/browser` for option creation, browser interaction and protocol verification. The 14.2 series provides typed interfaces and supports Crowi's Node 24 runtime (`package.json:17`). Crowi owns durable credential storage, challenge binding and consumption, authentication policy and session issuance. The implementation spec pins reviewed versions and selects supported credential algorithms after checking current security advisories and compatibility, preserving verification of already registered keys across upgrades. [Server documentation](https://simplewebauthn.dev/docs/packages/server), [browser documentation](https://simplewebauthn.dev/docs/packages/browser), [release history](https://github.com/MasterKale/SimpleWebAuthn/releases).

## §10 Alternatives considered

| Alternative | Why rejected |
| --- | --- |
| Passkeys as a second factor after password entry, in addition to standalone sign-in | The standalone method already satisfies the assurance goal. Adding a method-selection step to pending password authentication increases the state and opportunities for factor or recovery confusion. |
| Passkeys for accounts with no password, including external-only accounts | Requires a new recovery and provider reauthentication contract, and can circumvent a provider's membership or sign-in restriction. The retained password path gives a known recovery boundary. |
| UV preferred or optional | A successful assertion might prove possession alone. Crowi needs verified user identity as part of the assurance decision. |
| Mandatory attestation or device-bound keys only | Limits compatible authenticators and synced keys without a requirement for device provenance in this deployment. |
| RP ID derived from request Host, parent domain or configurable related origins | A proxy or attacker could influence the selected trust boundary, or a broader RP could bind credentials across wiki installations. The configured exact hostname is predictable for operators. |
| Separate credential collection with independent account mutation | Complicates atomic whole-account revocation on standalone MongoDB. A bounded embedded list fits the deployment and recovery model. |
| Memory-only or Redis-only challenges | Memory-local state cannot reliably support multiple API replicas; Redis is optional. MongoDB already provides durable single-consumption primitives. |
| Preserve keys after a completed email reset, or remove them when mail is requested | Preservation leaves an attacker's credential valid. Removal on request enables anonymous denial of access. |
| Separate operator command for passkeys | Splits account recovery across different factor types and risks leaving a usable credential behind during an emergency. |
| Native WebAuthn transport, automatic registration or the browser Signal API in the first release | Each adds platform or lifecycle behavior outside the existing browser and server-revocation contract. Server-side removal must be sufficient by itself. |
| Lower-level WebAuthn library, handwritten verifier, or a replacement authentication framework | A complementary server/browser package covers the protocol boundary while preserving Crowi's authentication framework and limiting bespoke cryptographic code. |

## §11 Open questions and implementation gates

The product and recovery decisions are settled above. The implementation specs must resolve the technical choices that depend on the integrated two-factor code and client environments.

- Confirm the concrete registration challenge storage choice against the shared two-factor primitives, preserving account-bound completion and standalone MongoDB atomicity.
- Confirm the supported device/browser combinations for intranet hostnames and the iOS system authentication session, including conditional autofill and the OAuth return path. Browser documentation establishes the capability; actual Crowi compatibility must be demonstrated before claiming support.
- Confirm how optional mail delivery after the database-only operator reset can use the existing mail service while preserving its independent recovery boot. Unavailable mail configuration or a lost encryption key cannot prevent the reset.

Before enabling registration in slice 2, verify that even a recently minted stolen Web session cannot obtain registration options or complete an addition without the dedicated proof, and that a failed attempt to add a second credential on an already registered authenticator leaves the first usable. Exercise the stopped-deployment rollback and re-upgrade after a password or factor reset on the old build, the HTTPS-to-HTTP recovery procedure for TOTP-enrolled users, and recovery after failed administrator-reset mail delivery.

## §12 Phased implementation plan

The first slice strengthens the existing editor reauthentication. The first slice that offers registration also provides sign-in, removal and recovery. Internal server and Web specs in that slice may land separately only while registration is unavailable to users. Slices are ordered after RFC-0019 Phase 1 and its credential-generation and CSP prerequisites.

| Slice | Useful on its own | Depends on |
| --- | --- | --- |
| 1. Bind editor reauthentication to the original account | Password and TOTP users can safely resume unsaved editing even when another account signs in in a different tab. | RFC-0019 |
| 2. Explicit passkey sign-in | Account security settings, explicit registration with operation-bound proof and existing credential protection, sign-in in the browser and editor, shared server verification, revocation, notices, operator recovery and upgrade, migration and rollback guidance form a usable end-to-end feature. Browser OAuth clients use the same login path. | 1 |
| 3. Conditional autofill and client compatibility | Supported browsers offer passkeys in the existing sign-in field, including renewal on deliberate interaction after expiry, generic failure and retry, and bounded challenge issuance. Verify these paths on idle sign-in pages and editor dialogs, including binding expiry and budget exhaustion, and verify browser OAuth client behavior. This completes the 2.4 roadmap delivery, including the TOTP work and passkey sign-in. | 2 |
