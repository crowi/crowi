/** The `access` section of the mapping file: its shape, and which choice each page takes from it. */
import type { BundleRef } from '@crowi/import-contract';
import { z } from 'zod';
import type { AccessKind, ExpandedPageDecisions } from './access-types';
import type { AccessException, ImportAccessMapping } from './plan-access-types';
import { importIssue } from './plan-allocation';
import { bundleRef, type Contribution, type PlanIssue, type PlanRef, TargetIdSchema } from './plan-types';

export const ACCESS_KINDS: readonly AccessKind[] = ['unknownPages', 'publicPages', 'differentFiles', 'differentHistory', 'cannotExpress'];

const positive = z.enum(['read', 'comment', 'edit', 'manage']);

const readerSet = z.strictObject({
  everyone: positive.optional(),
  roles: z
    .array(z.strictObject({ id: TargetIdSchema, level: positive }))
    .refine((roles) => new Set(roles.map((role) => role.id)).size === roles.length)
    .optional(),
});

const choices = {
  unknownPages: z.union([readerSet, z.literal('use-recorded-access')]),
  publicPages: readerSet,
  differentFiles: z.enum(['like-page', 'narrow-page']),
  differentHistory: z.enum(['current-only', 'like-page', 'narrow-page']),
  cannotExpress: z.enum(['narrow-page', 'allow-when-activated']),
};

const defaults = Object.fromEntries(Object.entries(choices).map(([kind, schema]) => [kind, schema.optional()]));
const exceptionChoices = Object.fromEntries(Object.entries(choices).map(([kind, schema]) => [kind, z.union([schema, z.literal('stop')]).optional()]));

const mapping = z.strictObject({
  steward: TargetIdSchema,
  ...defaults,
  except: z
    .array(
      z
        .strictObject({ page: bundleRef('page'), scope: z.enum(['page', 'subtree']), ...exceptionChoices })
        .refine((entry) => ACCESS_KINDS.some((kind) => (entry as Record<string, unknown>)[kind] !== undefined)),
    )
    .optional(),
});

const invalid = (field: string): PlanIssue => importIssue('mapping-invalid', { reason: 'schema', field });

export function parseImportAccessMapping(value: unknown): Contribution<ImportAccessMapping> {
  if (value === null || (typeof value === 'object' && !Array.isArray(value) && !Object.hasOwn(value as object, 'steward'))) {
    return { kind: 'issues', issues: [importIssue('decision-missing', { field: 'steward' })], complete: true };
  }
  const result = mapping.safeParse(value);
  if (!result.success) {
    const [first] = result.error.issues;
    const at = first.path.map(String).join('.');
    return { kind: 'issues', issues: [invalid(at === '' ? 'access' : `access.${at}`)], complete: true };
  }
  const parsed = result.data as unknown as ImportAccessMapping;
  const seen = new Set<string>();
  const issues: PlanIssue[] = [];
  parsed.except?.forEach((entry, i) => {
    for (const kind of ACCESS_KINDS) {
      if (entry[kind] === undefined) continue;
      const key = `${entry.page}\0${entry.scope}\0${kind}`;
      if (seen.has(key)) issues.push(importIssue('decision-invalid', { field: `access.except.${i}`, reason: 'duplicate' }));
      seen.add(key);
    }
  });
  return issues.length > 0 ? { kind: 'issues', issues, complete: true } : { kind: 'complete', value: parsed };
}

/** Which exception, if any, gave a page its choice of each kind. */
export type ExceptionWinners = ReadonlyMap<AccessKind, number>;

export type PageChoices = Readonly<{ decisions: ExpandedPageDecisions; winners: ExceptionWinners }>;

export type AccessExpander = (page: BundleRef<'page'>) => PageChoices;

/**
 * The choice of each kind for a page: the exception naming the page, else the one of its nearest subtree (the page
 * itself included), else the default of the kind. `stop` leaves the kind undecided.
 */
export function createAccessExpander(value: ImportAccessMapping, parentOf: ReadonlyMap<PlanRef, PlanRef | null>): AccessExpander {
  const exceptions = value.except ?? [];
  const index = new Map<string, number>();
  exceptions.forEach((entry, i) => {
    for (const kind of ACCESS_KINDS) if (entry[kind] !== undefined) index.set(`${entry.page}\0${entry.scope}\0${kind}`, i);
  });

  return (page) => {
    const chain: PlanRef[] = [];
    const visited = new Set<PlanRef>();
    for (let ref: PlanRef | null = page; ref !== null && !visited.has(ref); ref = parentOf.get(ref) ?? null) {
      visited.add(ref);
      chain.push(ref);
    }
    const decisions: Record<string, unknown> = {};
    const winners = new Map<AccessKind, number>();
    for (const kind of ACCESS_KINDS) {
      let winner = index.get(`${page}\0page\0${kind}`);
      for (let i = 0; winner === undefined && i < chain.length; i++) winner = index.get(`${chain[i]}\0subtree\0${kind}`);
      const choice = winner === undefined ? value[kind] : (exceptions[winner] as AccessException)[kind];
      if (winner !== undefined) winners.set(kind, winner);
      if (choice === undefined || choice === 'stop') continue;
      decisions[kind] = kind === 'unknownPages' ? { choice, from: winner === undefined ? 'default' : 'exception' } : choice;
    }
    return { decisions: decisions as ExpandedPageDecisions, winners };
  };
}
