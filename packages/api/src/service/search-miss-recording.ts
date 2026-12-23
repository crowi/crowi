/**
 * Records searches so administrators can see what people looked for and did
 * not find. Recording is off unless an administrator turns it on, and a row
 * holds only the query text, the result count the searcher was allowed to see,
 * the kind of client and two timestamps.
 */
import {
  SEARCH_MISS_RETENTION_DAYS_DEFAULT,
  SEARCH_MISS_RETENTION_DAYS_MAX,
  SEARCH_MISS_RETENTION_DAYS_MIN,
  SEARCH_QUERY_MAX_LENGTH,
} from '@crowi/api-contract';
import Debug from 'debug';
import type Crowi from 'src/crowi';
import type { SearchQuerySource } from 'src/models/search-query-record';
import { coerceBoolean, coerceNumber, getCrowiConfigNamespace } from 'src/util/admin-config';

const debug = Debug('crowi:service:search-miss-recording');

const DAY_MS = 86_400_000;

export const SEARCH_RECORDING_ENABLED_KEY = 'search:recordingEnabled';
export const SEARCH_RECORDING_RETENTION_DAYS_KEY = 'search:recordingRetentionDays';

export interface SearchQueryGroup {
  query: string;
  count: number;
  lastAt: Date;
}

export interface RecordSearchInput {
  query: string;
  resultCount: number;
  source: SearchQuerySource;
  preview: boolean;
  page: number;
  tree?: string;
  type?: string;
}

export const normalizeSearchQuery = (query: string): string => query.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();

/** Trim and cut to the stored length, counting code points so a surrogate pair is never split. */
export const capSearchQuery = (query: string): string => Array.from(query.trim()).slice(0, SEARCH_QUERY_MAX_LENGTH).join('');

export const resolveRetentionDays = (value: unknown): number => {
  const days = Math.floor(coerceNumber(value, SEARCH_MISS_RETENTION_DAYS_DEFAULT));
  return Math.min(SEARCH_MISS_RETENTION_DAYS_MAX, Math.max(SEARCH_MISS_RETENTION_DAYS_MIN, days));
};

export const resolveSearchRecordingSettings = (crowi: Crowi): { enabled: boolean; retentionDays: number } => {
  const config = getCrowiConfigNamespace(crowi);
  return {
    enabled: coerceBoolean(config[SEARCH_RECORDING_ENABLED_KEY]),
    retentionDays: resolveRetentionDays(config[SEARCH_RECORDING_RETENTION_DAYS_KEY]),
  };
};

/** The oldest `createdAt` still inside the retention period. */
export const retentionWindowStart = (crowi: Crowi): Date => new Date(Date.now() - resolveSearchRecordingSettings(crowi).retentionDays * DAY_MS);

/** Never rejects: a failure to record must not reach the search that triggered it. */
export async function recordSearch(crowi: Crowi, input: RecordSearchInput): Promise<void> {
  try {
    const { enabled, retentionDays } = resolveSearchRecordingSettings(crowi);
    if (!enabled || input.preview || input.page !== 1 || input.tree || input.type) return;

    const query = capSearchQuery(input.query);
    if (query === '') return;

    const createdAt = new Date();
    await crowi.model('SearchQueryRecord').insertOne({
      query,
      normalized: capSearchQuery(normalizeSearchQuery(query)),
      resultCount: Math.max(0, input.resultCount),
      source: input.source,
      createdAt,
      expiresAt: new Date(createdAt.getTime() + retentionDays * DAY_MS),
    });
  } catch (err) {
    // The error name only: the message can echo the query text.
    debug('Failed to record a search: %s', (err as Error).name);
  }
}

/**
 * Recorded queries grouped by normalized text, most recent first.
 * `zeroResultOnly` keeps only the groups whose latest search found nothing;
 * `count` and `lastAt` always cover every search of the group.
 */
export async function readSearchQueryGroups(
  crowi: Crowi,
  opts: { zeroResultOnly?: boolean; since?: Date; limit?: number } = {},
): Promise<{ groups: SearchQueryGroup[]; truncated: boolean }> {
  const { zeroResultOnly = false, since, limit = 100 } = opts;
  const windowStart = retentionWindowStart(crowi);
  const from = since && since > windowStart ? since : windowStart;

  const rows = await crowi
    .model('SearchQueryRecord')
    .aggregate<{ _id: string; count: number; lastAt: Date }>([
      { $match: { createdAt: { $gte: from } } },
      { $sort: { createdAt: 1, _id: 1 } },
      { $group: { _id: '$normalized', count: { $sum: 1 }, lastAt: { $max: '$createdAt' }, lastResultCount: { $last: '$resultCount' } } },
      ...(zeroResultOnly ? [{ $match: { lastResultCount: 0 } }] : []),
      { $sort: { lastAt: -1, _id: 1 } },
      { $limit: limit + 1 },
    ]);

  return {
    groups: rows.slice(0, limit).map((row) => ({ query: row._id, count: row.count, lastAt: row.lastAt })),
    truncated: rows.length > limit,
  };
}

export async function countSearchRecords(crowi: Crowi): Promise<number> {
  return crowi.model('SearchQueryRecord').countDocuments({ createdAt: { $gte: retentionWindowStart(crowi) } });
}

export async function deleteSearchRecords(crowi: Crowi): Promise<number> {
  const result = await crowi.model('SearchQueryRecord').deleteMany({});
  return result.deletedCount;
}

/** Move every row's expiry to `createdAt + retentionDays`. Throws when the write fails. */
export async function rescheduleSearchRecordsExpiry(crowi: Crowi, retentionDays: number): Promise<void> {
  await crowi.model('SearchQueryRecord').updateMany({}, [{ $set: { expiresAt: { $add: ['$createdAt', retentionDays * DAY_MS] } } }], { updatePipeline: true });
}
