import { applyMentions } from '@crowi/import-contract';
import type { UnifiedTransformPlugin } from './headings';

/**
 * Core renderer transform — detect `@username` inside text nodes,
 * replace each match with a link node (`/user/<username>`), and push
 * the username into `metadata.mentions`.
 *
 * The matcher is intentionally narrow:
 *   - username is `[A-Za-z0-9_-]{1,64}`
 *   - the `@` must be at start-of-string OR after a non-word char
 *     (so `me@example.com` does NOT mention `example`)
 *   - text inside `code` / `inlineCode` is skipped
 *   - text already inside a `link` is skipped (don't double-link)
 *
 * Phase 2 does NOT verify the user exists — that's left to Phase 3 if
 * we decide to add an existence check at all (open question in spec).
 */

export const remarkMentions: UnifiedTransformPlugin = (metadata) => (tree) => applyMentions(tree, metadata);
