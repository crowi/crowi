import { remarkFixV1Headings } from '@crowi/import-contract';
import type { CrowiPlugin } from '@crowi/plugin-api';

/**
 * Crowi v1 compatibility quirks aggregator.
 *
 * Phase 5 of RFC-0002 narrowed this plugin's scope: the single-newline
 * → `<br>` behaviour (originally implemented here via remark-breaks)
 * moved into the core pipeline as a Crowi default because it matches
 * GitHub-Flavored Markdown's own rendering — every modern markdown
 * surface users land on (GitHub, GitLab, Slack, etc.) treats single
 * newlines as `<br>`, and CommonMark's pure soft-break behaviour
 * surprises authors more often than it helps.
 *
 * What this plugin still does is fix *actual* v1 idiosyncrasies that
 * are NOT standard markdown:
 *
 *   - `##hoge` (heading hashes without the spec-required space)
 *     → rewrite as a proper `## hoge` heading. v1 accepted this form
 *     because non-engineer authors often skipped the space; CommonMark
 *     treats it as a plain paragraph.
 *
 * Future v1 quirks (H1 → page title, `</path>` angle-bracket internal
 * links, PHP-style includes, etc.) may be added here as individual
 * mdast transforms with their own opt-in config.
 *
 * The plugin is **off by default** in the runner's `crowi.config.json`
 * so fresh v2 installs get strict-modern semantics. Operators
 * migrating from Crowi 1.x add it to `plugins` to keep their pages
 * rendering the way authors expect.
 */
const plugin: CrowiPlugin = {
  name: '@crowi/plugin-renderer-crowi-legacy',
  version: '0.1.0-dev',

  adminPlacement: {
    section: 'renderer',
    label: 'Crowi v1 compatibility',
    icon: 'wand-2',
  },

  registerRenderer: (registry, ctx) => {
    registry.addUnifiedPlugin(remarkFixV1Headings, { phase: 'transform' });
    ctx.log.debug('registered v1-heading-fix on the transform phase (##hoge → ## hoge)');
  },
};

export { remarkFixV1Headings };

export default plugin;
