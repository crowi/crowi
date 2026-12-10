import 'server-only';
import { type ReleaseCard, toCards } from './release-notes.mjs';

const RELEASES_URL = 'https://api.github.com/repos/crowi/crowi/releases?per_page=30';
const TIMEOUT_MS = 10_000;

async function fetchReleaseCards(): Promise<ReleaseCard[]> {
  // The token only lifts GitHub's rate limit for anonymous requests; the releases are public either way.
  const token = process.env.GITHUB_TOKEN;
  try {
    // Next keeps fetch responses in .next/cache across builds, which would freeze the list at the first build that
    // filled it. A URL that differs per build misses that cache; GitHub ignores the extra parameter.
    const response = await fetch(`${RELEASES_URL}&build=${Date.now()}`, {
      headers: { Accept: 'application/vnd.github+json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`GitHub answered ${response.status}`);
    return toCards(await response.json());
  } catch (error) {
    // A site build must not fail because GitHub is unreachable; the section is left out instead.
    console.warn(`[releases] the recent-releases section is left out: ${error instanceof Error ? error.message : error}`);
    return [];
  }
}

let cards: Promise<ReleaseCard[]> | undefined;

/** Fetched once per build, however many pages ask for it. */
export const getRecentReleases = (): Promise<ReleaseCard[]> => {
  cards ??= fetchReleaseCards();
  return cards;
};
