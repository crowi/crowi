import type { SearchDriver } from '@crowi/plugin-api';
import { setRequestAuthorityForTests } from 'src/service/page-authorization-evaluator';
import { resetCutover, withCutoverSnapshot } from 'src/test/cutover-fixtures';
import { enableArmsForTest, resetArmsForTest } from 'src/test/page-write-helpers';
import { crowi } from 'src/test/setup';

/** Run `fn` with the policy model as the request authority, then back to the shipped state. */
export const asModelAuthority = async <T>(fn: () => Promise<T>): Promise<T> => {
  await enableArmsForTest('model-authority');
  setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
  try {
    return await withCutoverSnapshot(crowi, { mode: 'model' }, fn);
  } finally {
    setRequestAuthorityForTests(crowi, null);
    await resetCutover(crowi);
    await resetArmsForTest();
  }
};

/** Run `fn` with `driver` (or none) as the active search driver, then restore the registry. */
export const withSearchDriver = async <T>(driver: Partial<SearchDriver> | null, fn: () => Promise<T>): Promise<T> => {
  const original = crowi.pluginRegistries;
  crowi.pluginRegistries = { ...(original ?? ({} as never)), active: { ...original?.active, search: driver } } as never;
  try {
    return await fn();
  } finally {
    crowi.pluginRegistries = original;
  }
};
