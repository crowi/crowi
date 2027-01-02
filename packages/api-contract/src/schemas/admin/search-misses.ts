import { z } from '@hono/zod-openapi';

/** Longest query (in code points) kept in a search record and shown on the admin screen. */
export const SEARCH_QUERY_MAX_LENGTH = 200;
export const SEARCH_MISS_RETENTION_DAYS_DEFAULT = 90;
export const SEARCH_MISS_RETENTION_DAYS_MIN = 1;
export const SEARCH_MISS_RETENTION_DAYS_MAX = 3650;

/** Response of `GET` / `PUT /admin/search-misses`. */
export const AdminSearchMissSettingsSchema = z.object({
  enabled: z.boolean(),
  retentionDays: z.number(),
  storedCount: z.number(),
});
export type AdminSearchMissSettings = z.infer<typeof AdminSearchMissSettingsSchema>;

/** Body of `PUT /admin/search-misses`: only the given fields are written. */
export const UpdateAdminSearchMissSettingsRequestSchema = z.object({
  enabled: z.boolean().optional(),
  retentionDays: z.number().int().min(SEARCH_MISS_RETENTION_DAYS_MIN).max(SEARCH_MISS_RETENTION_DAYS_MAX).optional(),
});
export type UpdateAdminSearchMissSettingsRequest = z.infer<typeof UpdateAdminSearchMissSettingsRequestSchema>;

export const AdminSearchMissQueryGroupSchema = z.object({
  query: z.string(),
  count: z.number(),
  lastAt: z.string(),
});
export type AdminSearchMissQueryGroup = z.infer<typeof AdminSearchMissQueryGroupSchema>;

export const AdminSearchMissQueryListSchema = z.object({
  meta: z.object({
    groups: z.number(),
    truncated: z.boolean(),
  }),
  data: z.array(AdminSearchMissQueryGroupSchema),
});
export type AdminSearchMissQueryList = z.infer<typeof AdminSearchMissQueryListSchema>;

export const AdminSearchMissQueriesRequestSchema = z.object({
  // Same explicit string parsing as `include_deleted`: `z.coerce.boolean()` would turn "false" into true.
  zeroOnly: z
    .preprocess((v) => (v === undefined ? undefined : v === true || v === 'true' || v === '1'), z.boolean().optional())
    .optional()
    .default(true)
    .describe('Only queries whose most recent search returned no result.'),
  limit: z.coerce.number().int().min(1).max(200).default(100),
});
export type AdminSearchMissQueriesRequest = z.infer<typeof AdminSearchMissQueriesRequestSchema>;

export const DeleteAdminSearchMissQueriesResponseSchema = z.object({
  deleted: z.number(),
});
export type DeleteAdminSearchMissQueriesResponse = z.infer<typeof DeleteAdminSearchMissQueriesResponseSchema>;
