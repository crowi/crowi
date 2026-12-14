// Turns GitHub release data into the cards of the landing page's recent-releases section. Plain JS so that the
// node test of scripts/site-lp.test.mjs can import it without a build step.

/** Distribution releases are tagged `v<semver>`; the per-package releases are tagged `@crowi/<name>@<version>`. */
const DISTRIBUTION_TAG = /^v\d+\.\d+\.\d+/;
const MAX_SUMMARY_LENGTH = 200;
const MIN_CLAUSE_LENGTH = 30;

/**
 * @typedef {{ tag_name: string, html_url: string, published_at: string | null, draft: boolean, prerelease: boolean, body: string | null }} GithubRelease
 * @typedef {{ version: string, date: string, url: string, summary: string | null, prerelease: boolean }} ReleaseCard
 */

const stripMarkdown = (text) =>
  text
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

/** The first sentence of a Markdown fragment, without internal references, cut to a length a card can hold. */
export function firstSentence(markdown) {
  const text = stripMarkdown(markdown).replace(/\s*\(RFC-\d+\)/g, '');
  const end = text.search(/\.(\s|$)/);
  const sentence = end === -1 ? text : text.slice(0, end + 1);
  if (sentence.length <= MAX_SUMMARY_LENGTH) return sentence;
  // A long sentence that introduces a detail after a colon reads well as the part before it.
  const colon = sentence.indexOf(': ');
  if (colon >= MIN_CLAUSE_LENGTH) return `${sentence.slice(0, colon)}.`;
  return `${sentence.slice(0, MAX_SUMMARY_LENGTH).replace(/\s+\S*$/, '')}…`;
}

/**
 * One sentence about a distribution release: the security notice when there is one, otherwise the first feature
 * entry of the release notes. Null when the release only has fixes and dependency updates.
 * @param {string | null} body
 */
export function summarize(body) {
  if (!body) return null;
  const security = body.match(/^## Security\s*\n+([^\n]+)/m);
  if (security) return firstSentence(security[1]);
  const heading = body.match(/^### (?:Major|Minor) Changes\s*\n+- (?:[0-9a-f]{7}: )?([^\n]+)/m);
  return heading ? firstSentence(heading[1]) : null;
}

/**
 * The newest distribution releases, newest first.
 * @param {GithubRelease[]} releases
 * @returns {ReleaseCard[]}
 */
export function toCards(releases, count = 3) {
  return releases
    .filter((release) => !release.draft && release.published_at && DISTRIBUTION_TAG.test(release.tag_name))
    .sort((a, b) => Date.parse(b.published_at) - Date.parse(a.published_at))
    .slice(0, count)
    .map((release) => ({
      version: release.tag_name.replace(/^v/, ''),
      date: release.published_at.slice(0, 10),
      url: release.html_url,
      summary: summarize(release.body),
      prerelease: release.prerelease,
    }));
}
