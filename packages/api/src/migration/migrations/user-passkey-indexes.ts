/**
 * The indexes the passkey store depends on, built before the first request
 * rather than by the schema's background autoIndex. A conflicting index or a
 * duplicate value fails the migration (and so the boot) with the index named.
 */
import { PASSKEY_CREDENTIAL_INDEX, PASSKEY_USER_HANDLE_INDEX } from 'src/models/user';
import { WEBAUTHN_CHALLENGE_TTL_INDEX } from 'src/models/webauthn-challenge';

import { defineMigration, type MigrationDb, type MigrationStage } from '../types';

type IndexDefinition = readonly [
  Readonly<Record<string, number>>,
  Readonly<{ name: string; unique?: boolean; expireAfterSeconds?: number; partialFilterExpression?: object }> & Record<string, unknown>,
];

const INDEXES: { collection: string; definition: IndexDefinition }[] = [
  { collection: 'users', definition: PASSKEY_CREDENTIAL_INDEX },
  { collection: 'users', definition: PASSKEY_USER_HANDLE_INDEX },
  { collection: 'webauthnchallenges', definition: WEBAUTHN_CHALLENGE_TTL_INDEX },
];

interface StoredIndex {
  key: Record<string, unknown>;
  name?: string;
  unique?: boolean;
  expireAfterSeconds?: number;
  partialFilterExpression?: unknown;
  collation?: { locale?: string };
}

async function listIndexes(db: MigrationDb, collection: string): Promise<StoredIndex[]> {
  try {
    return (await db.collection(collection).indexes()) as StoredIndex[];
  } catch (error) {
    // A collection that does not exist yet has no indexes.
    if ((error as { codeName?: string }).codeName === 'NamespaceNotFound') return [];
    throw error;
  }
}

function matches(stored: StoredIndex, [key, options]: IndexDefinition): boolean {
  return (
    stored.name === options.name &&
    JSON.stringify(stored.key) === JSON.stringify(key) &&
    (stored.unique ?? false) === (options.unique ?? false) &&
    stored.expireAfterSeconds === options.expireAfterSeconds &&
    JSON.stringify(stored.partialFilterExpression) === JSON.stringify(options.partialFilterExpression) &&
    (stored.collation?.locale ?? 'simple') === 'simple'
  );
}

const isMissing = async (db: MigrationDb, { collection, definition }: (typeof INDEXES)[number]) =>
  !(await listIndexes(db, collection)).some((stored) => matches(stored, definition));

const stages: MigrationStage[] = INDEXES.map((index) => {
  const [key, options] = index.definition;
  const name = `create-${options.name}`;
  return {
    name,
    fn: async (ctx) => {
      if (ctx.dryRun || !(await isMissing(ctx.db, index))) return { name, transformed: 0 };
      try {
        await ctx.db.collection(index.collection).createIndex(key as Record<string, 1>, { ...options });
      } catch (error) {
        const { code, codeName } = error as { code?: number; codeName?: string };
        throw new Error(
          `user-passkey-indexes: could not create ${index.collection}.${options.name} (${codeName ?? code ?? 'unknown'}). ` +
            'Remove the conflicting index or the duplicate values, then start again.',
        );
      }
      ctx.logger.info(`user-passkey-indexes: created ${index.collection}.${options.name}`);
      return { name, transformed: 1 };
    },
  };
});

export const userPasskeyIndexes = defineMigration({
  id: 'user-passkey-indexes',
  fromVersion: '2.4',
  toVersion: '2.4',
  layer: 'boot',
  description: 'Create the passkey credential and user handle indexes and the challenge TTL index',

  isPending: async (ctx) => {
    for (const index of INDEXES) {
      if (await isMissing(ctx.db, index)) return true;
    }
    return false;
  },

  stages,
});
