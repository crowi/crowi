/**
 * RFC-0006 Phase 4 Batch 9 — `admin.*` sub-contracts ported to
 * `@hono/zod-openapi` route definitions.
 *
 * The legacy ts-rest `adminContract` aggregator (a `c.router({ app, auth,
 * security, mail, storage, search, users, plugins })`) is gone.
 * Each sub-contract now exports a `createRoute(...)` set under
 * `adminXxxRoutes`, mirrored on the runtime side by an
 * `hono/handlers/admin/<sub>.ts` register function.
 *
 * Every admin route path begins with `/admin/` — asserted by the unit
 * test in `admin/index.test.ts` (RFC open question 4).
 */
export * from './access';
export * from './ai-integrations';
export * from './app';
export * from './artifact';
export * from './auth-providers';
export * from './auth-test-sign-in';
export * from './feed';
export * from './mail';
export * from './page-deletion';
export * from './password-sign-in';
export * from './plugins';
export * from './roles';
export * from './search';
export * from './search-misses';
export * from './security';
export * from './storage';
export * from './users';
export * from './wiki-guidelines';
