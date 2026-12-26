// Hono-style route exports (RFC-0006 Phase 3+). Each resource exposes
// `createRoute(...)` objects; the package barrel surfaces them to both
// the `@crowi/api` handler chain and the OpenAPI generator.
export * from './app';
export * from './installer';
export * from './token-auth';
export * from './two-factor';
export * from './passkeys';
export * from './federated-auth';
export * from './federated-registration';
export * from './feed';
export * from './feed-notification';
export * from './feed-slack';
export * from './invite-accept';
export * from './password-reset';
export * from './activation';
export * from './email-change';
export * from './me';
export * from './me-two-factor';
export * from './access-token';
export * from './oauth-session';
export * from './mcp-connection';
export * from './oauth';
export * from './user';
export * from './bookmark';
export * from './backlink';
export * from './wiki-guidelines';
export * from './comment';
export * from './revision';
export * from './notification';
export * from './page';
export * from './page-read';
export * from './page-access';
export * from './access-change-plans';
export * from './access-change-approval';
export * from './access-change-restore';
export * from './access-roles';
export * from './self-access';
export * from './page-history';
export * from './page-preview';
export * from './artifact';
export * from './page-collab';
export * from './presence';
export * from './draft';
export * from './autocomplete';
export * from './attachment';
export * from './search';
export * from './admin-crypto';
export * from './admin';

// `auth` (legacy SSR) sub-contract was deleted in RFC-0006 Phase 4 Batch 1:
// frontend never called `apiClient.auth.*`, the actual login / register
// flow goes through the `tokenAuth` resource (`POST /api/auth/login`
// etc.), and the SSR pages at `/login` / `/register` are served by the
// Express root routes — not under `/api/`. The five legacy paths
// (`GET /api/login`, `POST /api/login`, `GET /api/register`,
// `POST /api/register`, `GET /api/login/error/:reason`) carried no
// production traffic, so we drop them in this phase rather than porting
// them.
//
// Batch 2 migrated `me` and `user` to Hono — both now expose
// `createRoute(...)` definitions via `./me` and `./user`. The legacy
// ts-rest `meContract` / `userContract` branches were dropped from the
// aggregator below.
//
// Batch 3 migrated `bookmark` / `backlink` / `comment` / `revision` /
// `notification` to Hono — their `createRoute(...)` objects live under
// `./bookmark` / `./backlink` / `./comment` / `./revision` /
// `./notification` and are re-exported above.
//
// Batch 4 migrated `page` (14 endpoints — the largest resource) and
// `pagePreview` (1 endpoint) to Hono. Their `createRoute(...)` objects
// live under `./page` / `./page-preview` and are re-exported above.
// The page handler does NOT install its own `createJwtAuth(crowi)` —
// the revision handler's broad apply on `/pages/*` is shared.
//
// Batch 5 migrated `pageCollab` (1 endpoint — RFC-0003 wsToken) and
// `presence` (2 endpoints — RFC-0005 presence token + likers) to Hono.
// Both reuse the revision handler's `/pages/*` jwtAuth apply (same
// dedupe-avoidance rationale as page / page-preview). The `createRoute(
// ...)` objects live under `./page-collab` / `./presence` and are
// re-exported above; the matching `apiContract` entries were dropped.
//
// Batch 6 migrated `draft` (3 endpoints), `autocomplete` (2 endpoints),
// and `attachment` (6 endpoints — multipart `addAttachment` /
// `uploadAttachment` are Hono-native via `c.req.parseBody()`) to Hono.
// `attachment` installs `createJwtAuth(crowi)` on `/attachments/*` itself
// (a path family OUTSIDE the revision-owned `/pages/*` apply);
// `autocomplete` installs jwtAuth on the bare `/users/autocomplete`
// path (its `/pages/autocomplete` sibling rides on the revision apply).
// `draft` rides on the revision apply entirely (`/pages/drafts*`). The
// rate-limit middleware (`hono/middleware/rate-limit.ts`) wraps both
// autocomplete routes (60/min) and `uploadAttachment` (20/min).
//
// Batch 7 migrated `search` (1 endpoint, `GET /search`) to Hono. The
// handler installs `createJwtAuth(crowi)` on the singleton literal path
// itself — same install pattern as `/users/autocomplete`. No rate
// limit (driver latency naturally throttles bursts). The 503
// `SERVICE_UNAVAILABLE` fallback when no `@crowi/plugin-search-*` is
// registered is preserved byte-identical with the ts-rest era.
//
// Batch 8 migrated `adminCrypto` (2 endpoints, `/admin/crypto/status` +
// `/admin/crypto/reencrypt`) to Hono. The handler installs
// `createJwtAdminRequired(crowi)` per-path (same single-route install
// pattern as `search`'s `/search` apply, but with the admin-required
// factory — first time `jwtAdminRequired` lands on Hono).
//
// Batch 9 migrated the remaining 9 admin sub-contracts (`app`, `auth`,
// `security`, `mail`, `share`, `storage`, `search`, `users`, `plugins`)
// to Hono — `createRoute(...)` definitions live under
// `./admin/<sub>.ts` and are re-exported via `./admin/index.ts`.
//
// Phase 6 cleanup removed the framework dependency entirely; nothing
// in this barrel touches the old c.router aggregator anymore.
