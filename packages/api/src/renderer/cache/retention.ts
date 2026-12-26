// How long render-cache rows stay useful. Kept apart from `./index` so the model can size its TTL index from the same
// numbers the reader uses, without loading the renderer.

/**
 * Default `staleAfterSec` multiplier — entries stay revalidate-in-
 * background until `ttlSec * 4`, after which a read blocks on the
 * re-render.
 */
export const DEFAULT_STALE_MULTIPLIER = 4;

/**
 * How long a stale-if-error entry is allowed to keep showing its
 * last-good `html` while revalidation keeps failing. Once the last-good
 * render is older than this, `renderAndStore` degrades to
 * `errorHtml ?? errorPlaceholder(...)` instead — a dead URL/upstream
 * doesn't keep showing an ancient card/diagram forever.
 */
export const STALE_IF_ERROR_MAX_AGE_SEC = 24 * 60 * 60; // 24h

/**
 * Upper bound for any plugin/upstream-supplied TTL (`RenderResult.ttlSec`,
 * `RenderError.retryAfterSec`). Plugin values are untrusted at this
 * boundary — operator-installed third-party plugins, or an upstream's
 * attacker-controlled `Retry-After` header, could otherwise produce an
 * `Invalid Date` `expiresAt` (failing the cache write and losing the
 * fallback rendering) or an effectively-permanent entry.
 */
export const MAX_TTL_SEC = 24 * 60 * 60; // 24h

/**
 * How long a row stays on disk after its `expiresAt`: the longest either reader can still use it. The stale window
 * scales with an entry's own TTL, and core clamps every TTL to `MAX_TTL_SEC`, so the window of the longest TTL covers
 * them all. The last-good window is counted from a render no later than `fetchedAt`, so it ends sooner. A plugin that
 * writes its own entry through `RenderContext.cache` with a longer TTL gets this much past expiry and no more: the
 * collection has to stay bounded.
 */
export const RETENTION_AFTER_EXPIRY_SEC = Math.max(MAX_TTL_SEC * DEFAULT_STALE_MULTIPLIER, STALE_IF_ERROR_MAX_AGE_SEC);
