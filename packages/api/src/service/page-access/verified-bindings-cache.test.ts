import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import type { CanonicalPageAccessBinding, LowercaseObjectIdHex, PrincipalKey } from 'src/models/page-access-canonical';
import type { PolicySnapshotHead } from 'src/models/page-access-policy';
import { clearVerifiedBindingsForTests, readVerifiedBindings, rememberVerifiedBindings, VERIFIED_BINDINGS_MAX_ROWS } from './verified-bindings-cache';

const hex = () => new Types.ObjectId().toHexString() as LowercaseObjectIdHex;

const headOf = (): PolicySnapshotHead => ({
  _id: new Types.ObjectId(),
  scopeKey: 'root',
  anchorPageId: null,
  headRevision: hex(),
  authorizationEpoch: 1,
  headPrincipals: [`user:${hex()}` as PrincipalKey],
});

const rows = (count: number): readonly CanonicalPageAccessBinding[] =>
  new Array<CanonicalPageAccessBinding>(count).fill({ principalType: 'user', principalId: hex(), level: 'read' });

describe('verified bindings cache', () => {
  // The cache is keyed by the instance, so a stand-in object gives each case an empty one.
  const instance = () => ({}) as Crowi;

  it('drops the least recently used snapshot once the total rows pass the limit', () => {
    const crowi = instance();
    const [a, b, c] = [headOf(), headOf(), headOf()];
    const bindings = rows(40_000);
    rememberVerifiedBindings(crowi, a, bindings);
    rememberVerifiedBindings(crowi, b, bindings);
    expect(readVerifiedBindings(crowi, a)).toBe(bindings);

    rememberVerifiedBindings(crowi, c, bindings);

    expect(readVerifiedBindings(crowi, b)).toBeNull();
    expect(readVerifiedBindings(crowi, a)).toBe(bindings);
    expect(readVerifiedBindings(crowi, c)).toBe(bindings);
  });

  it('does not keep a snapshot larger than the limit, and keeps what it already holds', () => {
    const crowi = instance();
    const [small, huge] = [headOf(), headOf()];
    rememberVerifiedBindings(crowi, small, rows(1));

    rememberVerifiedBindings(crowi, huge, rows(VERIFIED_BINDINGS_MAX_ROWS + 1));

    expect(readVerifiedBindings(crowi, huge)).toBeNull();
    expect(readVerifiedBindings(crowi, small)).toHaveLength(1);
  });

  it('refuses to be cleared outside a test process', () => {
    const original = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      expect(() => clearVerifiedBindingsForTests(instance())).toThrow('only available under test');
    } finally {
      process.env.NODE_ENV = original;
    }
  });
});
