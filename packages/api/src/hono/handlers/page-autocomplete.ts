import type { AutocompleteResponse } from '@crowi/api-contract';

import type { AutocompletePages, PageAutocompleteInput, RankedPageAutocompleteCandidate } from 'src/service/page-autocomplete';
import { toISOStringOrNull } from 'src/util/response-fields';

export const toPageAutocompleteResponse = (rows: readonly RankedPageAutocompleteCandidate[]): AutocompleteResponse => ({
  results: rows.map(({ candidate, leaf, score }) => ({
    id: candidate.id,
    label: candidate.path,
    // The leaf is shown only when it differs from the full path (a top-level page's leaf is its path).
    display: leaf && leaf !== candidate.path ? `${candidate.path} — ${leaf}` : candidate.path,
    modifiedAt: toISOStringOrNull(candidate.storedUpdatedAt as Date | string | null | undefined),
    score,
  })),
});

// Failures are deliberately not caught here: they reach the shared error handler.
export const handlePageAutocomplete = async (input: PageAutocompleteInput, autocomplete: AutocompletePages): Promise<AutocompleteResponse> =>
  toPageAutocompleteResponse(await autocomplete(input));
