import type { PageAutocompleteAnchor, PageAutocompleteCandidate, PageRepository } from 'src/repository/page-repository';
import { issuePageListScope, type PageListReadAuthorizer } from 'src/service/page-list-read-authorizer';
import { scoreCandidate } from 'src/util/autocomplete-match';

export type PageAutocompleteInput = Readonly<{
  actorId: string;
  q: string;
  anchor: PageAutocompleteAnchor;
  limit: number;
}>;

export type RankedPageAutocompleteCandidate = Readonly<{
  candidate: PageAutocompleteCandidate;
  leaf: string;
  score: number;
}>;

export type AutocompletePages = (input: PageAutocompleteInput) => Promise<readonly RankedPageAutocompleteCandidate[]>;

export type PageAutocompleteDependencies = Readonly<{
  authorizer: PageListReadAuthorizer;
  pages: Pick<PageRepository, 'findAutocompleteCandidates'>;
}>;

/** The last `/`-separated segment of a path (its title), ignoring trailing slashes; empty for the root. */
export const pathLeaf = (path: string): string => {
  let end = path.length;
  while (end > 0 && path[end - 1] === '/') end -= 1;
  return path.slice(path.lastIndexOf('/', end - 1) + 1, end);
};

/**
 * Candidates scored on the whole path (weight 30) and its leaf (weight 15), best first, ties by path; only a positive
 * score is kept. With several `forms` of the query, the best score counts.
 */
export const rankPageAutocompleteCandidates = (
  candidates: readonly PageAutocompleteCandidate[],
  q: string,
  limit: number,
  forms: readonly string[] = [q],
): readonly RankedPageAutocompleteCandidate[] =>
  candidates
    .map((candidate) => {
      const leaf = pathLeaf(candidate.path);
      return {
        candidate,
        leaf,
        score: Math.max(
          ...forms.map((form) =>
            scoreCandidate(
              [
                { text: candidate.path, weight: 30 },
                { text: leaf, weight: 15 },
              ],
              form,
            ),
          ),
        ),
      };
    })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.candidate.path.localeCompare(b.candidate.path))
    .slice(0, limit);

/** The pages the actor may read whose path matches `q`, ranked. The cap on candidates is applied by the repository after the actor's scope. */
export const createPageAutocompleteService =
  (deps: PageAutocompleteDependencies): AutocompletePages =>
  async ({ actorId, q, anchor, limit }) => {
    const scope = await issuePageListScope(deps.authorizer, { actorId, lifecycle: 'live' });
    // `docs/api` names `/docs/api`, except where the leading slash is typed out.
    const forms = anchor === 'prefix' || !q.includes('/') || q.startsWith('/') ? [q] : [q, `/${q}`];
    return rankPageAutocompleteCandidates(await deps.pages.findAutocompleteCandidates(q, anchor, scope, limit), q, limit, forms);
  };
