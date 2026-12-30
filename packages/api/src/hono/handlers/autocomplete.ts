/**
 * RFC-0006 Phase 4 Batch 6 — `autocomplete` resource Hono port.
 *
 * Replaces `packages/api/src/routes/ts-rest/autocomplete.ts`. Two
 * endpoints (RFC-0004 Phase 5):
 *
 *   GET /users/autocomplete  — suggest users for an @mention
 *   GET /pages/autocomplete  — suggest pages for a [[wikilink]]
 *
 * Auth split:
 *  - `/pages/autocomplete` rides the `revision` handler's broad
 *    `createJwtAuth(crowi)` apply on `/pages/*` (same shared-middleware
 *    pattern as `page` / `page-preview` / `pageCollab` / `presence` /
 *    `draft`).
 *  - `/users/autocomplete` is OUTSIDE that prefix. We install jwtAuth
 *    on the single literal path here — no other handler owns `/users/*`
 *    so there is no risk of double-apply.
 *
 * Rate limiting:
 *  - 60 req/min/user, name `'autocomplete'`. Same shared
 *    `createRateLimiter(...)` instance for both endpoints (the limiter
 *    keys on `userId` so cross-endpoint usage still counts against the
 *    same budget — matches the ts-rest era).
 *  - Applied AFTER jwtAuth so `c.get('user')` is populated.
 *  - 429 envelope: `{ error: 'rate_limited', message,
 *    retryAfterSeconds }` (`AutocompleteRateLimitErrorSchema`).
 */
import { type AutocompleteResult, autocompletePagesRoute, autocompleteUsersRoute } from '@crowi/api-contract';
import Debug from 'debug';

import type Crowi from 'src/crowi';
import { readViewer } from 'src/service/page-authorization-read';
import { scoreCandidate } from 'src/util/autocomplete-match';
import { createRateLimiter } from 'src/util/rate-limit';
import { resolveRedisKeyspaceIfEnabled } from 'src/util/redis-keyspace';
import { escapeRegExp } from 'src/util/regex';
import { toISOStringOrNull } from 'src/util/ts-rest-helpers';

import type { CrowiRouteApp } from '../app';
import { createJwtAuth } from '../middleware/auth';
import { withRateLimit } from '../middleware/rate-limit';
import { applyScope } from '../middleware/require-scope';

const debug = Debug('crowi:hono:handlers:autocomplete');

/** Per-user budget for the autocomplete endpoints — RFC §"Rate limit". */
const RATE_LIMIT = 60;
const RATE_WINDOW_MS = 60_000;

/**
 * Build the case-insensitive matcher for a candidate query. `'prefix'`
 * anchors at the start (`^…`) so only true prefixes match — the "create
 * page" modal needs this so cycling through completions of a `/`-rooted
 * path never surfaces a deep page that merely *contains* the typed text.
 * `'substring'` (the default) keeps the historical anywhere-in-string
 * match used by the editor pickers.
 */
const buildMatcher = (q: string, anchor: 'substring' | 'prefix'): RegExp => {
  const escaped = escapeRegExp(q);
  return new RegExp(anchor === 'prefix' ? `^${escaped}` : escaped, 'i');
};

/**
 * Matchers for the page candidates, best score first (see `scoreCandidate`): the query as a whole path or leaf, then
 * as the start of one, then anywhere. A query with a `/` can only match a path, one without only a leaf. The leading
 * `/` of a path may be left out (`docs/api` for `/docs/api`), except in the `'prefix'` mode, which types it out.
 */
const pageMatcherTiers = (q: string, anchor: 'substring' | 'prefix'): RegExp[] => {
  const escaped = escapeRegExp(q);
  const start = anchor === 'prefix' ? '^' : '^/?';
  const wholeOrStart =
    anchor === 'prefix' || q.includes('/') ? [`${start}${escaped}$`, `${start}${escaped}`] : [`(?:^|/)${escaped}/*$`, `(?:^|/)${escaped}[^/]*/*$`];
  return [...wholeOrStart.map((source) => new RegExp(source, 'i')), ...(anchor === 'prefix' ? [] : [buildMatcher(q, anchor)])];
};

/** Last `/`-separated segment of a wiki path — the page's "title". */
const pathLeaf = (path: string): string => {
  const trimmed = path.replace(/\/+$/, '');
  const idx = trimmed.lastIndexOf('/');
  return idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
};

export const registerAutocompleteRoutes = (app: CrowiRouteApp, crowi: Crowi) => {
  const User = crowi.model('User');
  const Page = crowi.model('Page');

  // One shared limiter per process. `crowi.redis` is `null` in
  // single-instance dev, which selects the in-memory fallback.
  const limiter = createRateLimiter({
    name: 'autocomplete',
    limit: RATE_LIMIT,
    windowMs: RATE_WINDOW_MS,
    redisClient: crowi.redis ?? null,
    keyspace: resolveRedisKeyspaceIfEnabled(crowi),
  });

  const rateLimitMiddleware = withRateLimit({
    limiter,
    wireShape: 'autocomplete-envelope',
    message: () => 'Autocomplete rate limit exceeded. Try again shortly.',
  });

  // `/users/autocomplete` is OUTSIDE the revision-owned `/pages/*`
  // apply — install jwtAuth on the literal path here.
  app.use('/users/autocomplete', createJwtAuth(crowi));
  // Rate limit (both endpoints share the bucket; apply per literal
  // path AFTER jwtAuth so `c.get('user')` is populated).
  app.use('/users/autocomplete', rateLimitMiddleware);
  app.use('/pages/autocomplete', rateLimitMiddleware);

  // RFC-0010 — autocomplete (page + mention pickers) is a page read.
  applyScope(app, autocompleteUsersRoute, 'pages:read');
  applyScope(app, autocompletePagesRoute, 'pages:read');

  return (
    app
      // --------------------------------------------------------------
      // GET /users/autocomplete
      // --------------------------------------------------------------
      .openapi(autocompleteUsersRoute, async (c) => {
        const user = c.get('user');
        const { q, limit, anchor } = c.req.valid('query');

        debug('autocompleteUsers', { q, limit, anchor, userId: user._id.toString() });

        // Widest cheap filter: case-insensitive substring on any of
        // the three fields. Fuzzy hits that are *not* substrings are
        // intentionally not surfaced — username typo tolerance is
        // low-value and the substring net already covers prefixes.
        const re = buildMatcher(q, anchor);
        const candidates = (await User.find({
          status: User.STATUS_ACTIVE,
          $or: [{ username: re }, { name: re }, { email: re }],
        })
          .select('_id username name email image')
          .limit(200)
          .lean()
          .exec()) as Array<{ _id: { toString(): string }; username?: string; name?: string; email?: string; image?: string | null }>;

        const results: AutocompleteResult[] = candidates
          .map((cand) => {
            const username = cand.username ?? '';
            const name = cand.name ?? '';
            const emailLocal = (cand.email ?? '').split('@')[0] ?? '';
            const score = scoreCandidate(
              [
                { text: username, weight: 30 },
                { text: name, weight: 20 },
                { text: emailLocal, weight: 10 },
              ],
              q,
            );
            return { cand, username, name, score };
          })
          .filter((entry) => entry.score > 0)
          .sort((a, b) => b.score - a.score || a.username.localeCompare(b.username))
          .slice(0, limit)
          .map((entry) => ({
            id: entry.cand._id.toString(),
            label: entry.username,
            display: entry.name ? `${entry.name} (@${entry.username})` : `@${entry.username}`,
            avatar: entry.cand.image ?? null,
            score: entry.score,
          }));

        return c.json({ results }, 200);
      })
      // --------------------------------------------------------------
      // GET /pages/autocomplete
      // --------------------------------------------------------------
      .openapi(autocompletePagesRoute, async (c) => {
        const user = c.get('user');
        const { q, limit, anchor } = c.req.valid('query');

        debug('autocompletePages', { q, limit, anchor, userId: user._id.toString() });

        // The same live read filter the page listings use.
        const viewer = await readViewer(crowi, user._id, 'read', { lifecycle: 'live' });
        // Each read is capped, so the best tier is read first: a better match can then never be cut off by worse ones.
        const found = new Map<string, { _id: { toString(): string }; path: string; updatedAt?: Date }>();
        for (const tier of pageMatcherTiers(q, anchor)) {
          const rows = (await Page.find({
            path: tier,
            $and: [viewer.readFilter],
          })
            .select('_id path updatedAt')
            .sort({ path: 1 })
            .limit(200)
            .lean()
            .exec()) as Array<{ _id: { toString(): string }; path: string; updatedAt?: Date }>;
          for (const row of rows) found.set(row._id.toString(), row);
          if (found.size >= limit) break;
        }
        const candidates = [...found.values()];
        const queryForms = anchor === 'prefix' || !q.includes('/') || q.startsWith('/') ? [q] : [q, `/${q}`];

        const results: AutocompleteResult[] = candidates
          .map((cand) => {
            const leaf = pathLeaf(cand.path);
            const fields = [
              { text: cand.path, weight: 30 },
              { text: leaf, weight: 15 },
            ];
            const score = Math.max(...queryForms.map((query) => scoreCandidate(fields, query)));
            return { cand, leaf, score };
          })
          .filter((entry) => entry.score > 0)
          .sort((a, b) => b.score - a.score || a.cand.path.localeCompare(b.cand.path))
          .slice(0, limit)
          .map((entry) => ({
            id: entry.cand._id.toString(),
            label: entry.cand.path,
            // Show the leaf only when it differs from the full path
            // (a top-level page's leaf *is* its path).
            display: entry.leaf && entry.leaf !== entry.cand.path ? `${entry.cand.path} — ${entry.leaf}` : entry.cand.path,
            modifiedAt: toISOStringOrNull(entry.cand.updatedAt),
            score: entry.score,
          }));

        return c.json({ results }, 200);
      })
  );
};
