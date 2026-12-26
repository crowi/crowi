/**
 * Test files that need no database and nothing from `setup.ts`: `jest.config.js` runs them in the `unit` project, so
 * they skip the per-file Crowi boot. A new file of that kind can simply be named `*.unit.test.ts` instead.
 *
 * Paths are relative to `packages/api`.
 */
const NO_DB_TEST_FILES = [
  'src/artifact/ingest.test.ts',
  'src/hono/handlers/attachment-save.test.ts',
  'src/hono/handlers/page-hierarchy-responses.test.ts',
  'src/mcp/result.test.ts',
  'src/migration/migrations/code-mask.test.ts',
  'src/models/user-authentication-state.test.ts',
  'src/plugin/mail-smtp.test.ts',
  'src/plugin/schema-serializer.test.ts',
  'src/plugin/storage-aws-s3.test.ts',
  'src/renderer/cache/reservation.test.ts',
  'src/renderer/core/break-normalization.test.ts',
  'src/renderer/core/frontmatter.test.ts',
  'src/renderer/core/github-alerts.test.ts',
  'src/renderer/core/image-attrs.test.ts',
  'src/renderer/core/link-card/fetch-og.test.ts',
  'src/renderer/core/link-card/ssrf-guard.test.ts',
  'src/renderer/core/mention-resolve.test.ts',
  'src/renderer/core/render-admission.test.ts',
  'src/renderer/core/syntax-highlight.test.ts',
  'src/renderer/payload-measurement.test.ts',
  'src/renderer/serialize.test.ts',
  'src/service/page-access/effective-binding-level.test.ts',
  'src/service/page-access/hierarchy-readiness.test.ts',
  'src/service/page-caller-access.test.ts',
  'src/service/preauth-binding.test.ts',
  'src/test/failure-taxonomy-channel.test.ts',
  'src/test/failure-taxonomy-reporter.test.ts',
  'src/test/op-ring-buffer.test.ts',
  'src/test/token-issuance.test.ts',
  'src/util/attachment-upload-token.test.ts',
  'src/util/auth-origin.test.ts',
  'src/util/autocomplete-match.test.ts',
  'src/util/backup-code.test.ts',
  'src/util/client-ip.test.ts',
  'src/util/crypto.test.ts',
  'src/util/oauth-refresh-grace.test.ts',
  'src/util/pkce.test.ts',
  'src/util/request-lang.test.ts',
  'src/util/revision-size-guard.test.ts',
  'src/util/scope.test.ts',
  'src/util/user-code.test.ts',
  'src/util/ws-token.test.ts',
  'src/ws/attach-namespace.test.ts',
];

module.exports = { NO_DB_TEST_FILES };
