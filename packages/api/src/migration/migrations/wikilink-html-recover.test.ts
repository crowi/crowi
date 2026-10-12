import type { MigrationApplicationModel } from 'src/models/migration-application';
import type { UserDocument } from 'src/models/user';
import { seedStoredArtifactPage } from 'src/test/artifact-fixtures';
import { crowi, Fixture } from 'src/test/setup';

import { MigrationRunner } from '../runner';
import { rewriteWikilinks } from './wikilink-format';
import {
  detectRecoverable,
  detectRecoverableOutsideCode,
  formatCollisions,
  rewriteBody,
  shouldRecoverSegment,
  wikilinkHtmlRecover,
} from './wikilink-html-recover';
import { creationFor } from 'src/test/page-write-helpers';

/**
 * `wikilink-html-recover` preflight migration.
 *
 * Two halves:
 *   1. The pure recovery logic: `shouldRecoverSegment` / `detectRecoverable` /
 *      `rewriteBody` — the inverse gate of `wikilink-format`'s rewrite for the
 *      single-segment HTML-element case.
 *   2. The framework wiring: `isPending` / `detect` / `apply`, idempotency,
 *      and the same-named-page collision skip.
 */

const MigrationApplication = () => crowi.model('MigrationApplication') as MigrationApplicationModel;

describe('migration/wikilink-html-recover — recovery rules (pure)', () => {
  describe('shouldRecoverSegment', () => {
    it.each([['font'], ['center'], ['marquee'], ['blink'], ['applet']])('recovers the deprecated tag %s', (segment) => {
      expect(shouldRecoverSegment(segment)).toBe(true);
    });

    // `section` / `div` / `br` / `img` / `span` / `h1` were ALWAYS in
    // KNOWN_HTML_ELEMENTS, so wikilink-format never rewrote `</section>` etc.
    // A `[[/section]]` in real data is therefore a GENUINE wikilink and must
    // be preserved — recovery is scoped to the 5 deprecated tags only.
    it.each([['div'], ['section'], ['br'], ['img'], ['span'], ['h1']])('does NOT recover the always-known element %s', (segment) => {
      expect(shouldRecoverSegment(segment)).toBe(false);
    });

    it.each([['foo'], ['wiki'], ['docs'], ['home'], ['page']])('does NOT recover non-HTML name %s', (segment) => {
      expect(shouldRecoverSegment(segment)).toBe(false);
    });

    it('does NOT recover uppercase (case-sensitive page) names', () => {
      expect(shouldRecoverSegment('Font')).toBe(false);
      expect(shouldRecoverSegment('Section')).toBe(false);
    });
  });

  describe('detectRecoverable', () => {
    it('finds single-segment deprecated-tag occurrences', () => {
      expect(detectRecoverable('a [[/font]] b [[/center]] c')).toEqual([
        { raw: '[[/font]]', element: 'font' },
        { raw: '[[/center]]', element: 'center' },
      ]);
    });

    it('ignores multi-segment wikilinks', () => {
      expect(detectRecoverable('[[/foo/bar]] [[/font/sub]]')).toEqual([]);
    });

    it('ignores aliased wikilinks', () => {
      expect(detectRecoverable('[[/font|My Font Page]]')).toEqual([]);
    });

    it('ignores non-deprecated element names and uppercase names', () => {
      expect(detectRecoverable('[[/section]] [[/div]] [[/wiki]] [[/Font]] [[/Section]]')).toEqual([]);
    });
  });

  describe('rewriteBody', () => {
    it('reverts [[/font]] to </font>', () => {
      expect(rewriteBody('see [[/font]] here', new Set())).toBe('see </font> here');
    });

    it('reverts multiple deprecated tags', () => {
      expect(rewriteBody('[[/font]][[/center]][[/marquee]][[/blink]][[/applet]]', new Set())).toBe('</font></center></marquee></blink></applet>');
    });

    it('preserves genuine wikilinks', () => {
      const body = '[[/foo/bar]] and [[/font|alias]] and [[/Section]] and [[/wiki-page]]';
      expect(rewriteBody(body, new Set())).toBe(body);
    });

    it('preserves a genuine [[/section]] / [[/div]] (always-known elements were never rewritten)', () => {
      const body = 'see [[/section]] and [[/div]] and [[/br]]';
      expect(rewriteBody(body, new Set())).toBe(body);
    });

    it('returns the input by reference when nothing changes', () => {
      const body = 'no recoverable markup [[/foo/bar]]';
      expect(rewriteBody(body, new Set())).toBe(body);
    });

    it('skips elements named in the collision set', () => {
      expect(rewriteBody('[[/font]] and [[/center]]', new Set(['font']))).toBe('[[/font]] and </center>');
    });

    it('is idempotent — reverted </font> is not re-detected', () => {
      const once = rewriteBody('see [[/font]] here', new Set());
      expect(detectRecoverable(once)).toEqual([]);
      expect(rewriteBody(once, new Set())).toBe(once);
    });

    describe('code-region exclusion (via rewriteOutsideCode)', () => {
      it('does NOT revert a [[/font]] written inside a fenced code block (byte-identical)', () => {
        const body = 'This migration reverts:\n```\n[[/font]]\n```\n';
        expect(rewriteBody(body, new Set())).toBe(body); // by reference
      });

      it('does NOT revert a [[/font]] written inside an inline code span', () => {
        const body = 'the token `[[/font]]` is recovered';
        expect(rewriteBody(body, new Set())).toBe(body);
      });

      it('reverts a genuine [[/font]] while leaving a fenced [[/font]] byte-identical (mixed)', () => {
        const fence = '```\n[[/font]]\n```';
        const body = `see [[/font]] then\n${fence}\n`;
        expect(rewriteBody(body, new Set())).toBe(`see </font> then\n${fence}\n`);
      });

      it('preserves adjacent code regions and rejoins byte-identically', () => {
        const inline = '`[[/center]]`';
        const fence = '```\n[[/font]]\n```';
        const body = `${inline} then [[/font]] then\n${fence}\n`;
        expect(rewriteBody(body, new Set())).toBe(`${inline} then </font> then\n${fence}\n`);
      });
    });
  });

  describe('detectRecoverableOutsideCode', () => {
    it('finds a genuine [[/font]] outside code', () => {
      expect(detectRecoverableOutsideCode('a [[/font]] b')).toEqual([{ raw: '[[/font]]', element: 'font' }]);
    });

    it('does NOT detect a [[/font]] inside a fenced code block', () => {
      expect(detectRecoverableOutsideCode('```\n[[/font]]\n```\n')).toEqual([]);
    });

    it('does NOT detect a [[/font]] inside an inline code span', () => {
      expect(detectRecoverableOutsideCode('use `[[/font]]` here')).toEqual([]);
    });

    it('detects only the out-of-code occurrence in a mixed body', () => {
      expect(detectRecoverableOutsideCode('[[/font]] and `[[/center]]`')).toEqual([{ raw: '[[/font]]', element: 'font' }]);
    });

    // AD-1 (accepted divergence, documented in
    // .feature-state/specs/feature-migration-rewrite-outside-code.md §"AD-1"):
    // a stray backtick acting as an inline-span opener, followed by a closing
    // backtick after the token, makes `splitInlineCode` absorb `[[/font]]` into
    // a code span — so per-segment detection misses it. The whole-body
    // `detectRecoverable` WOULD find it, so this is a behaviour change. It is a
    // false-negative (a genuine [[/font]] is left as-is, never corrupted), so it
    // is accepted; pinned here so the change is intentional.
    it('accepted divergence: stray backtick straddles [[/font]] — token absorbed into code span, not detected', () => {
      const body = '`text [[/font]]`';
      // Whole-body detection finds it; the code-aware version does not.
      expect(detectRecoverable(body)).toEqual([{ raw: '[[/font]]', element: 'font' }]);
      expect(detectRecoverableOutsideCode(body)).toEqual([]);
    });
  });

  describe('formatCollisions', () => {
    it('names the holding page path per element (section F)', () => {
      expect(
        formatCollisions([
          { element: 'font', pageId: 'p1', pagePath: '/docs/setup' },
          { element: 'center', pageId: 'p2', pagePath: '/notes' },
        ]),
      ).toBe('/center (in /notes); /font (in /docs/setup)');
    });

    it('groups multiple holding pages under one element and dedupes them', () => {
      expect(
        formatCollisions([
          { element: 'font', pageId: 'p1', pagePath: '/a' },
          { element: 'font', pageId: 'p2', pagePath: '/b' },
          { element: 'font', pageId: 'p3', pagePath: '/a' },
        ]),
      ).toBe('/font (in /a, /b)');
    });

    it('falls back to the page id when no path is available', () => {
      expect(formatCollisions([{ element: 'font', pageId: 'abc123' }])).toBe('/font (in abc123)');
    });
  });

  describe('round-trips with wikilink-format', () => {
    it('reverting then re-running wikilink-format leaves the close tag alone (no double misfire)', () => {
      // The 5 deprecated tags are now in KNOWN_HTML_ELEMENTS, so a re-run of
      // the forward rewrite leaves </font> as-is — the corruption cannot recur.
      const recovered = rewriteBody('### [[/font]]Title[[/font]]', new Set());
      expect(recovered).toBe('### </font>Title</font>');
      expect(rewriteWikilinks(recovered)).toBe(recovered);
    });
  });
});

describe('migration/wikilink-html-recover — framework wiring', () => {
  let Page;
  let Revision;
  let admin: UserDocument;

  const PATH_PREFIX = '/__wikilink-recover';

  beforeAll(async () => {
    Page = crowi.model('Page');
    Revision = crowi.model('Revision');
    const [user] = (await Fixture.generate('User', [
      { name: 'Recover Admin', username: 'recover-admin', email: 'recover-admin@example.com', admin: true },
    ])) as UserDocument[];
    admin = user;
  });

  const SAMENAME_PATHS = ['/font', '/section'];

  beforeEach(async () => {
    await Page.deleteMany({ path: { $regex: `^${PATH_PREFIX}` } });
    await Revision.deleteMany({ path: { $regex: `^${PATH_PREFIX}` } });
    await Page.deleteMany({ path: { $in: SAMENAME_PATHS } });
    await Revision.deleteMany({ path: { $in: SAMENAME_PATHS } });
    await MigrationApplication().deleteMany({ migrationId: 'wikilink-html-recover' });
  });

  afterAll(async () => {
    await Page.deleteMany({ path: { $regex: `^${PATH_PREFIX}` } });
    await Revision.deleteMany({ path: { $regex: `^${PATH_PREFIX}` } });
    await Page.deleteMany({ path: { $in: SAMENAME_PATHS } });
    await Revision.deleteMany({ path: { $in: SAMENAME_PATHS } });
    await crowi.model('User').deleteOne({ _id: admin._id });
  });

  it('registry exposes wikilink-html-recover as a preflight migration ordered after wikilink-format', () => {
    expect(wikilinkHtmlRecover.id).toBe('wikilink-html-recover');
    expect(wikilinkHtmlRecover.layer).toBe('preflight');
    expect((wikilinkHtmlRecover.order ?? 0) > 0).toBe(true);
  });

  it('isPending detects a corrupted [[/font]], clears after apply', async () => {
    await Page.createPage(`${PATH_PREFIX}/a`, 'see [[/font]] here', admin, { creation: creationFor(admin) });

    const runner = new MigrationRunner(crowi);
    expect(await runner.isPending(wikilinkHtmlRecover)).toBe(true);

    await runner.apply(wikilinkHtmlRecover);
    expect(await runner.isPending(wikilinkHtmlRecover)).toBe(false);
  });

  it('isPending is false when only genuine wikilinks are present', async () => {
    await Page.createPage(`${PATH_PREFIX}/b`, '[[/foo/bar]] and [[/font|alias]]', admin, { creation: creationFor(admin) });
    const runner = new MigrationRunner(crowi);
    expect(await runner.isPending(wikilinkHtmlRecover)).toBe(false);
  });

  it('leaves a genuine [[/section]] to an absent page untouched (always-known element, never rewritten)', async () => {
    // `section` was always in KNOWN_HTML_ELEMENTS, so wikilink-format never
    // produced `[[/section]]`. A `[[/section]]` in real data is a genuine
    // (possibly dangling) wikilink and must not be reverted, even with no page.
    const created = await Page.createPage(`${PATH_PREFIX}/sec`, 'see [[/section]] here', admin, { creation: creationFor(admin) });
    const runner = new MigrationRunner(crowi);

    expect(await runner.isPending(wikilinkHtmlRecover)).toBe(false);
    await runner.apply(wikilinkHtmlRecover);

    const page = await Page.findById(created._id).populate('revision');
    expect(page.revision.body).toBe('see [[/section]] here');
  });

  it('recovers [[/font]] even when a redirect stub (not a live page) sits at /font', async () => {
    // Deleting /font leaves a published `redirect ...` stub at /font with
    // redirectTo set. The collision probe restricts to live pages
    // (redirectTo: null), so the stub does NOT shadow a real corrupted [[/font]].
    await Page.createPage('/font', 'redirect /trash/font', admin, { creation: creationFor(admin), redirectTo: '/trash/font', allowNonExistentUserPage: true });
    const created = await Page.createPage(`${PATH_PREFIX}/stub`, 'see [[/font]] here', admin, { creation: creationFor(admin) });
    const runner = new MigrationRunner(crowi);

    expect(await runner.isPending(wikilinkHtmlRecover)).toBe(true);
    await runner.apply(wikilinkHtmlRecover);

    const page = await Page.findById(created._id).populate('revision');
    expect(page.revision.body).toBe('see </font> here');
  });

  it('reverts the body via the updatePage path and records the application', async () => {
    const created = await Page.createPage(`${PATH_PREFIX}/c`, '### [[/font]]Workspace[[/font]]', admin, { creation: creationFor(admin) });
    const pageId = created._id;

    const runner = new MigrationRunner(crowi);
    const outcome = await runner.apply(wikilinkHtmlRecover);
    expect(outcome.result).toBe('applied');
    expect((outcome.stats['recover-html-close-tags'] as { transformed: number }).transformed).toBe(1);

    const page = await Page.findById(pageId).populate('revision');
    expect(page.revision.body).toBe('### </font>Workspace</font>');

    const recorded = await MigrationApplication().latestFor('wikilink-html-recover');
    expect(recorded?.result).toBe('applied');
    expect(recorded?.layer).toBe('preflight');
  });

  it('nulls yjsState / yjsCheckpointAt on the reverted page (Yjs invalidation)', async () => {
    const created = await Page.createPage(`${PATH_PREFIX}/yjs`, 'has [[/font]] tag', admin, { creation: creationFor(admin) });
    const pageId = created._id;
    await Page.updateOne({ _id: pageId }, { $set: { yjsState: Buffer.from([1, 2, 3]), yjsCheckpointAt: new Date() } });

    await new MigrationRunner(crowi).apply(wikilinkHtmlRecover);

    const after = await Page.findById(pageId).select('yjsState yjsCheckpointAt');
    expect(after.yjsState).toBeNull();
    expect(after.yjsCheckpointAt).toBeNull();
  });

  it('skips an occurrence that collides with a same-named real page and reports it in detect', async () => {
    // A real page literally at /font exists, so [[/font]] is ambiguous and
    // must NOT be auto-reverted; it is reported for manual review instead.
    await Page.createPage('/font', 'this is a genuine page about fonts', admin, { creation: creationFor(admin) });
    const corrupted = await Page.createPage(`${PATH_PREFIX}/coll`, 'link to [[/font]] page', admin, { creation: creationFor(admin) });

    const runner = new MigrationRunner(crowi);

    const report = await runner.detect(wikilinkHtmlRecover);
    expect(report?.counts?.pages).toBe(0);
    expect(report?.counts?.occurrences).toBe(0);
    expect(report?.counts?.collisions).toBe(1);
    expect(report?.summary).toContain('/font');

    // Not pending (the only occurrence collides → never reverted).
    expect(await runner.isPending(wikilinkHtmlRecover)).toBe(false);

    await runner.apply(wikilinkHtmlRecover);
    const page = await Page.findById(corrupted._id).populate('revision');
    // Left untouched.
    expect(page.revision.body).toBe('link to [[/font]] page');
  });

  it('detect names the holding page path of a collision (section F)', async () => {
    // The report must be actionable: it has to tell the operator WHICH page
    // holds the ambiguous `[[/font]]`, not just the element name.
    await Page.createPage('/font', 'this is a genuine page about fonts', admin, { creation: creationFor(admin) });
    await Page.createPage(`${PATH_PREFIX}/holds-it`, 'link to [[/font]] page', admin, { creation: creationFor(admin) });

    const runner = new MigrationRunner(crowi);
    const report = await runner.detect(wikilinkHtmlRecover);
    expect(report?.counts?.collisions).toBe(1);
    // Element AND the holding page path appear in the summary.
    expect(report?.summary).toContain('/font');
    expect(report?.summary).toContain(`${PATH_PREFIX}/holds-it`);
  });

  it('detects a collision against a legacy same-named page with status: null (section A)', async () => {
    // PREFLIGHT against a raw v1 DB: a genuine /font page still carries
    // `status: null` (v2 boot has not normalised it yet). The collision probe
    // mirrors the walk (`status: published` OR `null`), so the ambiguous
    // [[/font]] must be detected as a collision and left untouched — NOT
    // destroyed by a revert.
    const live = await Page.createPage('/font', 'genuine legacy font page', admin, { creation: creationFor(admin) });
    await Page.updateOne({ _id: live._id }, { $set: { status: null } });
    const corrupted = await Page.createPage(`${PATH_PREFIX}/legacy-coll`, 'see [[/font]] here', admin, { creation: creationFor(admin) });

    const runner = new MigrationRunner(crowi);

    const report = await runner.detect(wikilinkHtmlRecover);
    expect(report?.counts?.collisions).toBe(1);
    expect(report?.counts?.pages).toBe(0);
    // Not pending — the only occurrence collides.
    expect(await runner.isPending(wikilinkHtmlRecover)).toBe(false);

    await runner.apply(wikilinkHtmlRecover);
    const page = await Page.findById(corrupted._id).populate('revision');
    // Left untouched — the legacy /font page shadowed the revert.
    expect(page.revision.body).toBe('see [[/font]] here');
  });

  it('detect reports affected page + occurrence counts', async () => {
    await Page.createPage(`${PATH_PREFIX}/d1`, 'a [[/font]] b [[/center]]', admin, { creation: creationFor(admin) });
    await Page.createPage(`${PATH_PREFIX}/d2`, 'just [[/foo/bar]]', admin, { creation: creationFor(admin) });

    const runner = new MigrationRunner(crowi);
    const report = await runner.detect(wikilinkHtmlRecover);
    expect(report?.counts?.pages).toBe(1);
    expect(report?.counts?.occurrences).toBe(2);
    expect(report?.counts?.collisions).toBe(0);
  });

  it('AC-SC-10 (RFC-0020 §1): an artifact Page with a [[/tag]] candidate is excluded from isPending / detect / apply, and a co-existing Markdown page is still recovered', async () => {
    await seedStoredArtifactPage({ path: `${PATH_PREFIX}/artifact-with-candidate`, body: 'see [[/font]] here', userId: admin._id });
    const markdownPage = await Page.createPage(`${PATH_PREFIX}/markdown-with-candidate`, 'see [[/font]] here', admin, { creation: creationFor(admin) });
    // A legacy row that predates the contentType field (missing-kind, not
    // explicit 'markdown') — the walker must still treat it as Markdown.
    await Revision.updateOne({ _id: markdownPage.revision._id }, { $unset: { contentType: '' } });
    await Page.updateOne({ _id: markdownPage._id }, { $unset: { contentType: '' } });

    const runner = new MigrationRunner(crowi);
    expect(await runner.isPending(wikilinkHtmlRecover)).toBe(true);

    const report = await runner.detect(wikilinkHtmlRecover);
    expect(report?.counts?.pages).toBe(1);

    const revisionCountBefore = await Revision.countDocuments({ path: { $regex: `^${PATH_PREFIX}/artifact-with-candidate` } });
    await runner.apply(wikilinkHtmlRecover);
    const revisionCountAfter = await Revision.countDocuments({ path: { $regex: `^${PATH_PREFIX}/artifact-with-candidate` } });
    expect(revisionCountAfter).toBe(revisionCountBefore);

    const artifactReloaded = await Page.findOne({ path: `${PATH_PREFIX}/artifact-with-candidate` }).populate('revision');
    expect(artifactReloaded.revision.body).toBe('see [[/font]] here');
    expect(await runner.isPending(wikilinkHtmlRecover)).toBe(false);
  });

  it('apply is idempotent — a second run is a no-op (not pending)', async () => {
    await Page.createPage(`${PATH_PREFIX}/idem`, 'has [[/marquee]] tag', admin, { creation: creationFor(admin) });
    const runner = new MigrationRunner(crowi);

    await runner.apply(wikilinkHtmlRecover);
    expect(await runner.isPending(wikilinkHtmlRecover)).toBe(false);

    const second = await runner.apply(wikilinkHtmlRecover);
    // Second apply: not pending + already applied → consistent no-op.
    expect(second.stats['recover-html-close-tags']).toBeUndefined();
  });

  it('dry-run reverts nothing and records nothing', async () => {
    const created = await Page.createPage(`${PATH_PREFIX}/dry`, 'see [[/font]] here', admin, { creation: creationFor(admin) });
    const pageId = created._id;

    const runner = new MigrationRunner(crowi, { dryRun: true });
    await runner.apply(wikilinkHtmlRecover);

    const page = await Page.findById(pageId).populate('revision');
    expect(page.revision.body).toBe('see [[/font]] here');
    expect(await MigrationApplication().countDocuments({ migrationId: 'wikilink-html-recover' })).toBe(0);
  });

  describe('code-region exclusion (Mongo wiring)', () => {
    it('a page whose only [[/font]] is inside a fenced block is NOT pending and applies clean', async () => {
      await Page.createPage(`${PATH_PREFIX}/fence-only`, 'reverts:\n```\n[[/font]]\n```\n', admin, { creation: creationFor(admin) });
      const runner = new MigrationRunner(crowi);
      expect(await runner.isPending(wikilinkHtmlRecover)).toBe(false);

      const report = await runner.detect(wikilinkHtmlRecover);
      expect(report?.counts?.pages).toBe(0);
    });

    it('a page whose only [[/font]] is inside an inline span is NOT pending', async () => {
      await Page.createPage(`${PATH_PREFIX}/inline-only`, 'the token `[[/font]]` is recovered', admin, { creation: creationFor(admin) });
      const runner = new MigrationRunner(crowi);
      expect(await runner.isPending(wikilinkHtmlRecover)).toBe(false);
    });

    it('apply leaves a fenced-only [[/font]] page byte-identical', async () => {
      const body = '```\n[[/font]]\n```\n';
      const created = await Page.createPage(`${PATH_PREFIX}/fence-noop`, body, admin, { creation: creationFor(admin) });
      await new MigrationRunner(crowi).apply(wikilinkHtmlRecover);
      const page = await Page.findById(created._id).populate('revision');
      expect(page.revision.body).toBe(body);
    });

    it('reverts only the out-of-code [[/font]] and keeps the fence byte-identical (mixed page)', async () => {
      const fence = '```\n[[/font]]\n```';
      const body = `see [[/font]] then\n${fence}\n`;
      const created = await Page.createPage(`${PATH_PREFIX}/mixed-code`, body, admin, { creation: creationFor(admin) });

      const runner = new MigrationRunner(crowi);
      expect(await runner.isPending(wikilinkHtmlRecover)).toBe(true);
      await runner.apply(wikilinkHtmlRecover);

      const page = await Page.findById(created._id).populate('revision');
      expect(page.revision.body).toBe(`see </font> then\n${fence}\n`);
      expect(page.revision.body).toContain(fence);
    });

    it('does NOT call the pageExists probe for a fenced-only [[/font]] (detect skips code regions)', async () => {
      // The collision probe is `Page.exists`. A [[/font]] confined to a fence
      // must never reach detect → so `Page.exists` is never queried for it.
      await Page.createPage(`${PATH_PREFIX}/no-probe`, 'doc:\n```\n[[/font]]\n```\n', admin, { creation: creationFor(admin) });

      const existsSpy = jest.spyOn(Page, 'exists');
      try {
        const runner = new MigrationRunner(crowi);
        await runner.isPending(wikilinkHtmlRecover);
        const probedFont = existsSpy.mock.calls.some(([filter]) => (filter as { path?: string })?.path === '/font');
        expect(probedFont).toBe(false);
      } finally {
        existsSpy.mockRestore();
      }
    });
  });

  describe('isPending collision × code-region matrix', () => {
    it('genuine [[/font]] + no /font page → pending', async () => {
      await Page.createPage(`${PATH_PREFIX}/m1`, 'see [[/font]] here', admin, { creation: creationFor(admin) });
      const runner = new MigrationRunner(crowi);
      expect(await runner.isPending(wikilinkHtmlRecover)).toBe(true);
    });

    it('genuine [[/font]] + live /font page → not pending (collision)', async () => {
      await Page.createPage('/font', 'genuine font page', admin, { creation: creationFor(admin) });
      await Page.createPage(`${PATH_PREFIX}/m2`, 'see [[/font]] here', admin, { creation: creationFor(admin) });
      const runner = new MigrationRunner(crowi);
      expect(await runner.isPending(wikilinkHtmlRecover)).toBe(false);
    });

    it('code-only [[/font]] + no /font page → not pending (code excluded)', async () => {
      await Page.createPage(`${PATH_PREFIX}/m3`, '```\n[[/font]]\n```\n', admin, { creation: creationFor(admin) });
      const runner = new MigrationRunner(crowi);
      expect(await runner.isPending(wikilinkHtmlRecover)).toBe(false);
    });

    it('code-only [[/font]] + live /font page → not pending (code excluded; collision irrelevant)', async () => {
      await Page.createPage('/font', 'genuine font page', admin, { creation: creationFor(admin) });
      await Page.createPage(`${PATH_PREFIX}/m4`, '```\n[[/font]]\n```\n', admin, { creation: creationFor(admin) });
      const runner = new MigrationRunner(crowi);
      expect(await runner.isPending(wikilinkHtmlRecover)).toBe(false);
    });
  });
});
