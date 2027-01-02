import { Types } from 'mongoose';
import { binding, collectionOf, insertRawPage, makeUser, newId, publishPolicy, resetNonRootPolicies } from 'src/test/authorization-fixtures';
import { crowi } from 'src/test/setup';
import { setRequestAuthorityForTests } from 'src/service/page-authorization-evaluator';

type Actor = { _id: Types.ObjectId };
type ReadName = 'findPageByIdAndGrantedUser' | 'authorizePageReadById';

/** What a by-id read answered, reduced to what a caller can tell apart: allowed, or the kind of error. */
const outcomeOf = async (name: ReadName, id: unknown, actor: Actor | null | undefined, options: { deniedRead?: 'forbidden' }) => {
  const Page = crowi.model('Page');
  try {
    const page = await Page[name](id as Types.ObjectId, actor as Actor, options);
    return { kind: 'allowed', pageId: String(page._id) };
  } catch (err) {
    const { name: errorName, message } = err as Error;
    return { kind: 'error', name: errorName, message };
  }
};

describe('Page.authorizePageReadById', () => {
  let creator: Actor;
  let granted: Actor;
  let outsider: Actor;
  let states: [string, Types.ObjectId | string][];
  let n = 0;

  beforeAll(async () => {
    [creator, granted, outsider] = await Promise.all([makeUser(crowi), makeUser(crowi), makeUser(crowi)]);
    const everyone = (await collectionOf('roles').findOne({ normalizedName: 'everyone' }))?._id as Types.ObjectId;
    // Under model authority the policy decides; one open and one closed policy give the matrix both answers.
    const open = await publishPolicy(crowi, [binding('role', everyone, 'read'), binding('user', creator._id, 'manage')]);
    const closed = await publishPolicy(crowi, [binding('user', creator._id, 'manage'), binding('user', granted._id, 'read')]);

    const row = async (fields: Record<string, unknown>, head = open) => {
      n += 1;
      return insertRawPage({
        path: `/authorize-read/${n}`,
        status: 'published',
        grant: 1,
        creator: creator._id,
        grantedUsers: [],
        redirectTo: null,
        revision: newId(),
        effectiveAccessPolicyId: head._id,
        accessGeneration: 1,
        ...fields,
      });
    };

    states = [];
    for (const [policy, head] of [
      ['open', open],
      ['closed', closed],
    ] as const) {
      const target = `/authorize-read/target-${policy}`;
      await row({ path: target }, head);
      const fixtures: [string, Record<string, unknown>][] = [
        ['public', {}],
        ['owner only', { grant: 4 }],
        ['specified users', { grant: 3, grantedUsers: [granted._id] }],
        ['anyone with the link, unclaimed', { grant: 2 }],
        ['anyone with the link, claimed', { grant: 2, grantedUsers: [granted._id] }],
        ['draft', { status: 'draft' }],
        ['trash', { status: 'deleted' }],
        ['trash, owner only', { status: 'deleted', grant: 4 }],
        ['mid-move', { status: 'renaming' }],
        ['mid access transition', { accessPolicyTransition: { operationId: newId(), kind: 'move', fence: 'f', sourceDigestInputs: {} } }],
        ['redirect', { redirectTo: target }],
        ['redirect without a target', { redirectTo: '/authorize-read/nowhere' }],
        ['creator who no longer exists', { grant: 2, creator: newId(), grantedUsers: [granted._id] }],
        ['malformed creator, public', { creator: 'not-an-object-id' }],
        ['malformed creator, private', { grant: 4, creator: 'not-an-object-id' }],
        ['malformed last update user', { lastUpdateUser: 'not-an-object-id' }],
        ['malformed revision', { revision: 'not-an-object-id' }],
        ['string grant', { grant: '1' }],
        ['single-valued granted users', { grant: 2, grantedUsers: granted._id }],
      ];
      for (const [label, fields] of fixtures) states.push([`${policy}: ${label}`, await row(fields, head)]);
    }
    states.push(['non-existent', newId()]);
    states.push(['invalid id', 'not-a-page-id']);
  });

  afterEach(() => setRequestAuthorityForTests(crowi, null));

  afterAll(async () => {
    await collectionOf('pages').deleteMany({ path: { $regex: '^/authorize-read/' } });
    await resetNonRootPolicies();
  });

  describe.each(['legacy', 'model'] as const)('AC-1: under %s authority', (authority) => {
    it.each([
      ['hidden', {}],
      ['forbidden', { deniedRead: 'forbidden' as const }],
    ])('answers every state and actor as findPageByIdAndGrantedUser does (deniedRead %s)', async (_label, options) => {
      setRequestAuthorityForTests(crowi, authority === 'model' ? { mode: 'model', version: 1 } : null);
      const actors = { creator, granted, outsider, 'no actor': null };
      const seen = new Set<string>();
      for (const [state, id] of states) {
        for (const [who, actor] of Object.entries(actors)) {
          const expected = await outcomeOf('findPageByIdAndGrantedUser', id, actor, options);
          const actual = await outcomeOf('authorizePageReadById', id, actor, options);
          expect({ state, who, outcome: actual }).toEqual({ state, who, outcome: expected });
          seen.add(expected.kind === 'allowed' ? 'allowed' : (expected.message ?? ''));
        }
      }
      // The matrix reaches an allow and a refusal of each kind, so equality is not agreement on one answer. Model
      // authority hides what it denies unless the read asks for `forbidden`.
      const refusals = authority === 'model' && !('deniedRead' in options) ? ['Page not found'] : ['Page not found', 'Page is not granted for the user'];
      expect([...seen]).toEqual(expect.arrayContaining(['allowed', ...refusals]));
    });
  });

  it('returns the Page row unpopulated', async () => {
    const Page = crowi.model('Page');
    const id = states.find(([state]) => state === 'open: public')?.[1] as Types.ObjectId;
    const row = await Page.authorizePageReadById(id, outsider);
    expect(row.creator).toBeInstanceOf(Types.ObjectId);
    expect(row.revision).toBeInstanceOf(Types.ObjectId);
  });
});
