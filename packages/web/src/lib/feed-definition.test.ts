import { FEED_LIMITS, type FeedResponseDefinition } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { afterEach, describe, expect, it } from 'vitest';

import {
  buildCreateFeedPayload,
  buildOverwriteFeedPayload,
  buildUpdateFeedPayload,
  describeDegradedClauses,
  describeFeedDefinition,
  type FeedFormCondition,
  type FeedFormDefinition,
  feedFormHasRoles,
  feedFormKey,
  fromLocalDateTimeInput,
  hasUnsendableAudience,
  isUnsendableFeedRow,
  keywordFailureMessage,
  keywordStateOf,
  keywordUnavailableReason,
  localizeFeedValidationErrors,
  newConditionId,
  parseFeedValidationDetails,
  serializeFeedDefinition,
  toFeedFormDefinition,
  toFeedRequestDefinition,
  toLocalDateTimeInput,
  validateFeedForm,
} from './feed-definition';
import {
  DELETED_FEED_USER,
  FEED_OWNER,
  FEED_ROLES,
  makeFeedResponseDefinition,
  makeFeedSchemaResponse,
  makeRoleSchemaResponse,
} from './test-utils/feed-factories';

const catalog = makeRoleSchemaResponse();
const { limits, conditions } = catalog;
const [DESIGN, PLATFORM] = FEED_ROLES;
const PATH = { field: 'path', op: 'prefix', values: ['/projects'] } as const;
const NO_AUDIENCE = { users: [], roles: [] };
const FIELDS = { name: 'Daily', description: '', visibility: 'private' as const, audience: NO_AUDIENCE };

const definitionOf = (match: unknown[], rest: Partial<FeedResponseDefinition> = {}) =>
  makeFeedResponseDefinition({ match: match as FeedResponseDefinition['match'], ...rest });
const formOf = (match: unknown[], rest: Partial<FeedResponseDefinition> = {}) => toFeedFormDefinition(definitionOf(match, rest)).definition;
const initialOf = (definition: FeedResponseDefinition) => ({
  name: 'Daily',
  description: null,
  visibility: 'private' as const,
  audience: NO_AUDIENCE,
  definition,
});
const check = (form: FeedFormDefinition) => validateFeedForm(form, limits, conditions, catalog);

const pathRow = (values: string[], op: 'prefix' | 'exact' | 'glob' = 'prefix'): FeedFormCondition => ({ id: newConditionId(), kind: 'path', op, values });
const formWith = (match: FeedFormCondition[], exclude: FeedFormCondition[] = []): FeedFormDefinition => ({
  schemaVersion: 1,
  sort: { by: 'updatedAt', dir: 'desc' },
  match,
  exclude,
  lockedDefinition: false,
});
const timeRow = (patch: Partial<Extract<FeedFormCondition, { kind: 'createdAt' | 'updatedAt' }>>): FeedFormCondition => ({
  id: newConditionId(),
  kind: 'updatedAt',
  start: 'none',
  within: { n: '', unit: 'd' },
  after: '',
  before: '',
  ...patch,
});

describe('toFeedFormDefinition / toFeedRequestDefinition', () => {
  it('turns every supported condition into an editable row and writes it back unchanged', () => {
    const definition = definitionOf(
      [
        PATH,
        { field: 'depth', min: 1, max: 4 },
        { field: 'author', users: [FEED_OWNER], viewer: true },
        { field: 'lastUpdater', viewer: true },
        { field: 'createdAt', after: { within: '7d' } },
        { field: 'updatedAt', before: '2026-01-01T00:00:00Z' },
        { field: 'type', in: ['portal', 'user'] },
      ],
      { exclude: [{ field: 'path', op: 'glob', values: ['/user/*/memo'] }] },
    );
    const { definition: form, lockedCount } = toFeedFormDefinition(definition);

    expect(lockedCount).toBe(0);
    expect(form.match.map((row) => row.kind)).toEqual(['path', 'depth', 'author', 'lastUpdater', 'createdAt', 'updatedAt', 'type']);
    expect(toFeedRequestDefinition(form, catalog).definition).toEqual({
      ...definition,
      match: definition.match.map((clause) => ('users' in clause ? { ...clause, users: ['alice'] } : clause)),
    });
    expect(check(form).valid).toBe(true);
  });

  it('keeps unknown, unsupported and extended clauses as locked rows, mapping only the refs', () => {
    const clauses = [
      { field: 'commenter', users: [FEED_OWNER], weight: 2 },
      { field: 'author', roles: [DESIGN], extra: true },
      { field: 'summary', query: 'release' },
      { ...PATH, caseInsensitive: true },
      { field: 'path', op: 'regex', values: ['/a'] },
    ];
    const { definition: form, lockedCount, hasDeletedUser, hasHiddenRole } = toFeedFormDefinition(definitionOf(clauses));

    expect(lockedCount).toBe(5);
    expect(form.match.map((row) => (row.kind === 'locked' ? row.reason : row.kind))).toEqual([
      'unknown',
      'unsupported',
      'unknown',
      'unsupported',
      'unsupported',
    ]);
    expect([hasDeletedUser, hasHiddenRole]).toEqual([false, false]);
    expect(toFeedRequestDefinition(form, catalog).definition.match).toEqual([
      { field: 'commenter', users: ['alice'], weight: 2 },
      { field: 'author', roles: ['Design'], expectedRoleIds: [DESIGN.id], extra: true },
      { field: 'summary', query: 'release' },
      { ...PATH, caseInsensitive: true },
      { field: 'path', op: 'regex', values: ['/a'] },
    ]);
  });

  it('does not let an old build reject a locked clause, but still checks the editable rows', () => {
    const form = formOf([{ field: 'commenter' }, PATH]);
    expect(check(form).valid).toBe(true);

    const row = form.match[1];
    if (row.kind !== 'path') throw new Error('expected a path row');
    row.values = ['no-slash'];
    expect(check(form).rowErrors).toEqual({ [row.id]: m['feeds.validation.path']({ max: limits.maxPathValueLength }) });
  });

  it('blocks on a deleted user or a hidden role, wherever it is', () => {
    const editable = toFeedFormDefinition(definitionOf([{ field: 'author', users: [DELETED_FEED_USER] }]));
    expect(editable.definition.match[0].kind).toBe('author');
    expect(editable.hasDeletedUser).toBe(true);
    expect(toFeedRequestDefinition(editable.definition, catalog).blockedByDeletedUser).toBe(true);
    // The banner reports it; the values themselves are not invalid.
    expect(check(editable.definition).valid).toBe(true);

    const locked = toFeedFormDefinition(definitionOf([{ field: 'author', users: [DELETED_FEED_USER], roles: [{ hidden: true }], extra: true }]));
    expect(locked.definition.match[0].kind).toBe('locked');
    expect([locked.hasDeletedUser, locked.hasHiddenRole]).toEqual([true, true]);
    const request = toFeedRequestDefinition(locked.definition, catalog);
    expect([request.blockedByDeletedUser, request.blockedByHiddenRole]).toEqual([true, true]);
  });

  it('locks the whole definition for another schema version or sort order', () => {
    for (const rest of [{ schemaVersion: 2 }, { sort: { by: 'createdAt', dir: 'asc' } }] as unknown as Partial<FeedResponseDefinition>[]) {
      const form = formOf([PATH], rest);
      expect(form.lockedDefinition).toBe(true);
      expect(form.match).toEqual([]);
      expect(check(form).valid).toBe(true);
      expect(buildUpdateFeedPayload(initialOf(definitionOf([PATH], rest)), form, { ...FIELDS, name: 'New' }, limits, catalog)).toEqual({ name: 'New' });
    }
  });

  it('serializes independently of key order', () => {
    const a = toFeedRequestDefinition(formOf([PATH]), catalog).definition;
    const b = JSON.parse('{"sort":{"dir":"desc","by":"updatedAt"},"match":[{"values":["/projects"],"op":"prefix","field":"path"}],"schemaVersion":1}');
    expect(serializeFeedDefinition(a)).toBe(serializeFeedDefinition(b));
  });
});

describe('date and time conditions', () => {
  const originalTz = process.env.TZ;
  afterEach(() => {
    process.env.TZ = originalTz;
  });

  it('keeps an untouched instant as written, whatever its offset', () => {
    process.env.TZ = 'Asia/Tokyo';
    for (const after of ['2026-01-01T00:00:00Z', '2026-01-01T09:00:00+09:00']) {
      const definition = definitionOf([{ field: 'updatedAt', after }]);
      const form = toFeedFormDefinition(definition).definition;
      expect(form.match[0]).toMatchObject({ kind: 'updatedAt', start: 'after', after });
      expect(toFeedRequestDefinition(form, catalog).definition.match[0]).toEqual({ field: 'updatedAt', after });
      expect(buildUpdateFeedPayload(initialOf(definition), form, FIELDS, limits, catalog)).toBeNull();
      expect(toLocalDateTimeInput(after)).toBe('2026-01-01T09:00:00');
    }
    expect(fromLocalDateTimeInput('2026-01-01T09:00:30')).toBe('2026-01-01T00:00:30Z');
    expect(fromLocalDateTimeInput('2026-01-01T09:00')).toBe('2026-01-01T00:00:00Z');
    expect(fromLocalDateTimeInput('2026-02-30T09:00:00')).toBe('');
    expect(fromLocalDateTimeInput('2026-01-01')).toBe('');
  });

  it('locks an instant with a fraction of a second', () => {
    const form = formOf([{ field: 'updatedAt', after: '2026-01-01T00:00:00.500Z' }]);
    expect(form.match[0].kind).toBe('locked');
  });
});

describe('payloads', () => {
  it('creates without an empty description', () => {
    const payload = buildCreateFeedPayload(formWith([pathRow(['/a', ''])]), { ...FIELDS, description: '  ', visibility: 'workspace' }, limits, catalog);
    expect(payload).toEqual({
      name: 'Daily',
      visibility: 'workspace',
      definition: { schemaVersion: 1, match: [{ field: 'path', op: 'prefix', values: ['/a'] }], sort: { by: 'updatedAt', dir: 'desc' } },
    });
  });

  it('updates only what changed, and clears the description with null', () => {
    const definition = definitionOf([PATH]);
    const initial = { ...initialOf(definition), description: 'old' };
    const form = toFeedFormDefinition(definition).definition;

    expect(buildUpdateFeedPayload(initial, form, { ...FIELDS, description: 'old' }, limits, catalog)).toBeNull();
    expect(buildUpdateFeedPayload(initial, form, FIELDS, limits, catalog)).toEqual({ description: null });
    expect(buildUpdateFeedPayload(initial, formWith([pathRow(['/b'])]), { ...FIELDS, description: 'old' }, limits, catalog)).toEqual({
      definition: expect.objectContaining({ match: [{ field: 'path', op: 'prefix', values: ['/b'] }] }),
    });
  });

  it('overwrites with everything the form shows, changed or not', () => {
    const definition = definitionOf([PATH]);
    const form = toFeedFormDefinition(definition).definition;

    expect(buildOverwriteFeedPayload(form, FIELDS, limits, catalog)).toEqual({
      name: 'Daily',
      description: null,
      visibility: 'private',
      definition: toFeedRequestDefinition(form, catalog).definition,
    });
  });

  it.each([
    ['a deleted user is named', toFeedFormDefinition(definitionOf([{ field: 'author', users: [DELETED_FEED_USER] }])).definition, false],
    ['the keyword cannot be evaluated', formOf([{ field: 'text', query: 'release' }]), true],
    ['the definition is from a newer version', formOf([PATH], { schemaVersion: 2 } as unknown as Partial<FeedResponseDefinition>), false],
  ])('overwrites only the details while %s', (_label, form, keywordBlocked) => {
    expect(buildOverwriteFeedPayload(form, FIELDS, limits, catalog, keywordBlocked)).toEqual({ name: 'Daily', description: null, visibility: 'private' });
  });

  it('saves only the details while a deleted user blocks the definition, until the user is replaced', () => {
    const definition = definitionOf([{ field: 'author', users: [DELETED_FEED_USER] }]);
    const form = toFeedFormDefinition(definition).definition;
    const row = form.match[0];
    if (row.kind !== 'author') throw new Error('expected an author row');
    const changed = formWith([row, pathRow(['/b'])]);

    expect(buildUpdateFeedPayload(initialOf(definition), changed, { ...FIELDS, name: 'New' }, limits, catalog)).toEqual({ name: 'New' });
    const broken = formWith([pathRow(['bad'])]);
    expect(validateFeedForm(broken, limits, conditions, catalog, { detailsOnly: true, fields: FIELDS }).valid).toBe(true);
    expect(validateFeedForm(broken, limits, conditions, catalog, { detailsOnly: true, fields: { ...FIELDS, name: ' ' } }).fieldErrors).toEqual({
      name: m['feeds.builder.required'](),
    });

    row.users = [{ id: newConditionId(), user: { id: 'u2', username: 'bob', name: 'Bob' } }];
    expect(toFeedRequestDefinition(form, catalog).blockedByDeletedUser).toBe(false);
    expect(buildUpdateFeedPayload(initialOf(definition), form, FIELDS, limits, catalog)).toEqual({
      definition: expect.objectContaining({ match: [{ field: 'author', users: ['bob'] }] }),
    });
  });
});

describe('validateFeedForm limits', () => {
  it('accepts the boundaries', () => {
    const rows = [
      pathRow([`/${'p'.repeat(limits.maxPathValueLength - 1)}`]),
      pathRow([`/${Array.from({ length: limits.maxPathSegments }, () => 'a').join('/')}`]),
      pathRow(Array.from({ length: limits.maxValuesPerCondition }, (_, i) => `/v${i}`)),
      { id: newConditionId(), kind: 'depth', min: '0', max: String(limits.maxDepth) } as FeedFormCondition,
      timeRow({ start: 'within', within: { n: '1', unit: 'h' } }),
      timeRow({ start: 'within', within: { n: String(limits.maxWithinDays), unit: 'w' } }),
    ];
    const filler = Array.from({ length: limits.maxConditions - rows.length }, () => pathRow(['/a']));
    expect(check(formWith([...rows, ...filler])).valid).toBe(true);
    const fields = { ...FIELDS, name: 'n'.repeat(limits.maxNameLength), description: 'd'.repeat(limits.maxDescriptionLength) };
    expect(validateFeedForm(formWith([pathRow(['/a'])]), limits, conditions, catalog, { fields }).valid).toBe(true);
  });

  it.each([
    ['path too long', pathRow([`/${'p'.repeat(FEED_LIMITS.maxPathValueLength)}`])],
    ['too many segments', pathRow([`/${Array.from({ length: FEED_LIMITS.maxPathSegments + 1 }, () => 'a').join('/')}`])],
    ['too many values', pathRow(Array.from({ length: FEED_LIMITS.maxValuesPerCondition + 1 }, (_, i) => `/v${i}`))],
    ['no value', pathRow([''])],
    ['star outside a pattern', pathRow(['/a/*'])],
    ['depth above the limit', { id: newConditionId(), kind: 'depth', min: '', max: String(FEED_LIMITS.maxDepth + 1) } as FeedFormCondition],
    ['minimum of zero alone', { id: newConditionId(), kind: 'depth', min: '0', max: '' } as FeedFormCondition],
    ['no depth', { id: newConditionId(), kind: 'depth', min: '', max: '' } as FeedFormCondition],
    ['period of zero', timeRow({ start: 'within', within: { n: '0', unit: 'd' } })],
    ['period above the limit', timeRow({ start: 'within', within: { n: String(FEED_LIMITS.maxWithinDays + 1), unit: 'd' } })],
    ['no time', timeRow({})],
    ['start without a value', timeRow({ start: 'after' })],
    ['start not before end', timeRow({ start: 'after', after: '2026-01-02T00:00:00Z', before: '2026-01-02T00:00:00Z' })],
    ['no kind of page', { id: newConditionId(), kind: 'type', in: [] } as FeedFormCondition],
    ['nobody chosen', { id: newConditionId(), kind: 'author', users: [], viewer: false, roles: [] } as FeedFormCondition],
  ])('rejects a row with %s', (_name, row) => {
    expect(Object.keys(check(formWith([row])).rowErrors)).toEqual([row.id]);
  });

  it('rejects too many conditions, none at all, an oversized definition and long names', () => {
    const many = Array.from({ length: limits.maxConditions + 1 }, () => pathRow(['/a']));
    expect(check(formWith(many)).formErrors).toContain(m['feeds.builder.condition_too_many']({ max: limits.maxConditions }));
    expect(check(formWith([])).formErrors).toContain(m['feeds.builder.condition_required']());

    const huge = Array.from({ length: 2 }, () => pathRow(Array.from({ length: 30 }, (_, i) => `/${i}${'p'.repeat(400)}`)));
    expect(check(formWith(huge)).formErrors).toContain(m['feeds.validation.definition_size']());

    const fields = { ...FIELDS, name: 'n'.repeat(limits.maxNameLength + 1), description: 'd'.repeat(limits.maxDescriptionLength + 1) };
    expect(validateFeedForm(formWith([pathRow(['/a'])]), limits, conditions, catalog, { fields }).fieldErrors).toEqual({
      name: m['feeds.builder.max_length']({ max: limits.maxNameLength }),
      description: m['feeds.builder.max_length']({ max: limits.maxDescriptionLength }),
    });
  });
});

describe('server validation errors', () => {
  it('splits the clause path off each message and marks form-level messages with an empty path', () => {
    expect(
      parseFeedValidationDetails({
        fieldErrors: { definition: ['definition.match.0.users.0: no user named "a: b"'], name: ['name: too long'] },
        formErrors: ['You can own at most 50 feeds'],
      }),
    ).toEqual([
      { topKey: 'definition', path: ['definition', 'match', '0', 'users', '0'], message: 'no user named "a: b"' },
      { topKey: 'name', path: ['name'], message: 'too long' },
      { topKey: '', path: [], message: 'You can own at most 50 feeds' },
    ]);
  });

  it('writes its own copy on the field or row each issue names', () => {
    const form = formWith([pathRow(['/a'])], [timeRow({ start: 'within', within: { n: '1', unit: 'd' } })]);
    const issues = parseFeedValidationDetails({
      fieldErrors: {
        name: ['name: x'],
        description: ['description: x'],
        visibility: ['visibility: x'],
        definition: ['definition.match.0.values.0: x', 'definition.exclude.0.after: x', 'definition: x'],
        other: ['other: x'],
      },
      formErrors: [],
    });

    expect(localizeFeedValidationErrors(issues, form, limits, 0, catalog)).toEqual({
      fieldErrors: {
        name: m['feeds.validation.name']({ max: limits.maxNameLength }),
        description: m['feeds.validation.description']({ max: limits.maxDescriptionLength }),
        visibility: m['feeds.validation.visibility'](),
        definition: m['feeds.validation.generic'](),
      },
      rowErrors: {
        [form.match[0].id]: m['feeds.validation.path']({ max: limits.maxPathValueLength }),
        [form.exclude[0].id]: m['feeds.validation.time'](),
      },
      formErrors: [m['feeds.validation.generic']()],
    });
  });

  it('reads a form-level error as the feed cap only when the owner is at it', () => {
    const issues = parseFeedValidationDetails({ fieldErrors: {}, formErrors: ['You can own at most 50 feeds'] });
    const form = formWith([pathRow(['/a'])]);
    expect(localizeFeedValidationErrors(issues, form, limits, limits.maxFeedsPerOwner, catalog).formErrors).toEqual([
      m['feeds.validation.too_many_feeds']({ max: limits.maxFeedsPerOwner }),
    ]);
    expect(localizeFeedValidationErrors(issues, form, limits, 1, catalog).formErrors).toEqual([m['feeds.validation.generic']()]);
  });
});

describe('describeFeedDefinition', () => {
  it('describes known clauses with their user refs and marks the others locked', () => {
    const view = describeFeedDefinition(
      definitionOf([{ field: 'author', users: [FEED_OWNER], viewer: true }, { field: 'updatedAt', after: { within: '7d' } }, { field: 'commenter' }], {
        exclude: [{ field: 'type', in: ['user'] }],
      }),
    );
    expect(view).toEqual({
      match: [{ kind: 'author', users: [FEED_OWNER], viewer: true }, { kind: 'updatedAt', after: { within: '7d' } }, { kind: 'locked' }],
      exclude: [{ kind: 'type', in: ['user'] }],
      lockedDefinition: false,
    });
  });
});

describe('role conditions', () => {
  const authorWith = (roles: unknown[], extra: Record<string, unknown> = {}) => ({ field: 'author', roles, ...extra });
  const rowOf = (form: FeedFormDefinition) => {
    const row = form.match[0];
    if (row.kind !== 'author') throw new Error('expected an author row');
    return row;
  };

  it('turns role refs into an editable row and sends current names with the picked ids', () => {
    const definition = definitionOf([authorWith([{ id: DESIGN.id, name: 'Old name' }, PLATFORM])]);
    const form = toFeedFormDefinition(definition).definition;

    expect(form.match[0]).toMatchObject({ kind: 'author', roles: [{ id: DESIGN.id }, PLATFORM], viewer: false });
    expect(toFeedRequestDefinition(form, catalog).definition.match[0]).toEqual({
      field: 'author',
      roles: ['Design', 'Platform'],
      expectedRoleIds: [DESIGN.id, PLATFORM.id],
    });
    expect(check(form).valid).toBe(true);
    // A rename is not a change of conditions, so only the description goes out.
    expect(buildUpdateFeedPayload(initialOf(definition), form, { ...FIELDS, description: 'new' }, limits, catalog)).toEqual({ description: 'new' });
    expect(buildUpdateFeedPayload(initialOf(definition), form, FIELDS, limits, undefined)).toBeNull();
  });

  it.each([
    ['hidden', { hidden: true }, catalog],
    ['not listed', { id: 'c'.repeat(24), name: 'Gone' }, catalog],
    ['unreadable', DESIGN, undefined],
    ['unsupported here', DESIGN, makeFeedSchemaResponse()],
  ])('blocks a role that is %s until it is removed or replaced', (_label, ref, current) => {
    const definition = definitionOf([authorWith([ref])]);
    const form = toFeedFormDefinition(definition).definition;
    const request = toFeedRequestDefinition(form, current);

    expect([request.blockedByHiddenRole, request.blockedInLockedRow]).toEqual([true, false]);
    expect(validateFeedForm(form, limits, conditions, current).rowErrors).toEqual({ [form.match[0].id]: m['feeds.validation.role_unavailable']() });
    expect(buildUpdateFeedPayload(initialOf(definition), form, { ...FIELDS, name: 'New' }, limits, current)).toEqual({ name: 'New' });

    rowOf(form).roles = [PLATFORM];
    expect(buildUpdateFeedPayload(initialOf(definition), form, FIELDS, limits, catalog)).toEqual({
      definition: expect.objectContaining({ match: [{ field: 'author', roles: ['Platform'], expectedRoleIds: [PLATFORM.id] }] }),
    });
  });

  it('sends a path-only definition once the last role is removed', () => {
    const definition = definitionOf([authorWith([DESIGN]), PATH]);
    const form = toFeedFormDefinition(definition).definition;

    expect(buildUpdateFeedPayload(initialOf(definition), formWith([form.match[1]]), FIELDS, limits, catalog)).toEqual({
      definition: expect.objectContaining({ match: [PATH] }),
    });
  });

  it('accepts a role alone, asks for one selector, and caps the roles', () => {
    const row = (roles: { id: string; name: string }[]): FeedFormCondition => ({ id: newConditionId(), kind: 'author', users: [], viewer: false, roles });
    expect(check(formWith([row([DESIGN])])).valid).toBe(true);

    const empty = row([]);
    expect(check(formWith([empty])).rowErrors).toEqual({ [empty.id]: m['feeds.builder.condition_author_required']() });
    const lastUpdater: FeedFormCondition = { id: newConditionId(), kind: 'lastUpdater', users: [], viewer: false };
    expect(check(formWith([lastUpdater])).rowErrors).toEqual({ [lastUpdater.id]: m['feeds.builder.condition_users_required']() });

    const many = row(Array.from({ length: limits.maxValuesPerCondition + 1 }, () => DESIGN));
    expect(Object.keys(check(formWith([many])).rowErrors)).toEqual([many.id]);
  });

  it('writes its own copy for a refused role', () => {
    const form = formWith([pathRow(['/a'])]);
    const messageFor = (line: string) =>
      localizeFeedValidationErrors(parseFeedValidationDetails({ fieldErrors: { definition: [line] }, formErrors: [] }), form, limits, 0, catalog).rowErrors[
        form.match[0].id
      ];

    expect(messageFor('definition.match.0.roles.0: Role is not available to the caller.')).toBe(m['feeds.validation.role_unavailable']());
    expect(messageFor('definition.match.0.roles: Role conditions require page access policies.')).toBe(m['feeds.view.degraded_role_legacy']());
  });

  it('describes roles and words degraded paths by whether this wiki supports them', () => {
    const definition = definitionOf([authorWith([DESIGN, { hidden: true }])]);
    expect(describeFeedDefinition(definition).match).toEqual([{ kind: 'author', users: [], roles: [DESIGN, { hidden: true }] }]);
    expect(describeDegradedClauses(definition, ['match.0.roles'])).toEqual([m['feeds.view.degraded_role']()]);
    expect(describeDegradedClauses(definition, ['match.0.roles'], true)).toEqual([m['feeds.view.degraded_role_legacy']()]);
  });
});

describe('keyword conditions', () => {
  const keyword = (query: string): FeedFormCondition => ({ id: newConditionId(), kind: 'text', query });
  const available = conditions.map((doc) => (doc.field === 'text' ? { field: doc.field, available: true, indexLagMs: 10_000 } : doc));
  const rebuild = conditions.map((doc) =>
    doc.field === 'text' ? { field: doc.field, available: false, unavailableReason: 'server', unavailableCode: 'rebuild-required' as const } : doc,
  );
  const validate = (form: FeedFormDefinition, docs = available) => validateFeedForm(form, limits, docs, catalog);

  it('round-trips a saved keyword as an editable row', () => {
    const form = formOf([{ field: 'text', query: 'release' }, PATH]);

    expect(form.match[0]).toMatchObject({ kind: 'text', query: 'release' });
    expect(toFeedRequestDefinition(form, catalog).definition.match[0]).toEqual({ field: 'text', query: 'release' });
    expect(describeFeedDefinition(definitionOf([{ field: 'text', query: 'release' }])).match).toEqual([{ kind: 'text', query: 'release' }]);
    expect(validate(form).valid).toBe(true);
  });

  it.each([
    ['blank', '  ', () => m['feeds.builder.condition_values_required']()],
    ['over the limit', 'a'.repeat(201), () => m['feeds.validation.keyword']({ max: limits.maxTextQueryLength })],
    ['holding a control character', 'a\tb', () => m['feeds.validation.keyword']({ max: limits.maxTextQueryLength })],
  ])('refuses a keyword that is %s', (_label, query, message) => {
    const row = keyword(query);

    expect(validate(formWith([row])).rowErrors[row.id]).toBe(message());
  });

  it('allows one keyword, among the conditions pages must meet', () => {
    const [first, second, excluded] = [keyword('a'), keyword('b'), keyword('c')];

    expect(validate(formWith([first, second], [excluded])).rowErrors).toEqual({
      [second.id]: m['feeds.builder.keyword_duplicate'](),
      [excluded.id]: m['feeds.builder.keyword_duplicate'](),
    });
  });

  it('gives the wiki reason for a keyword it cannot evaluate, and says nothing new for an unknown code', () => {
    const row = keyword('a');

    expect(validate(formWith([row]), rebuild).rowErrors[row.id]).toBe(m['feeds.view.keyword_unavailable_rebuild_required']());
    expect(keywordStateOf(rebuild).unavailableReason).toContain('crowi-admin rebuild search');
    expect(keywordStateOf(conditions).unavailableReason).toBe(m['feeds.view.degraded_keyword']());
    expect(keywordStateOf(available)).toEqual({ lagMs: 10_000 });
    expect(keywordUnavailableReason('later-code')).toBeUndefined();
    expect(keywordFailureMessage('unreachable')).toBe(m['feeds.view.keyword_error']());
  });

  it('words a refused save by the code of the response', () => {
    const form = formWith([keyword('a')]);
    const issues = parseFeedValidationDetails({ fieldErrors: { definition: ['definition.match.0.field: server'] }, formErrors: [] });
    const localized = (code?: string) => localizeFeedValidationErrors(issues, form, limits, 0, catalog, code).rowErrors[form.match[0].id];

    expect(localized('not-configured')).toBe(m['feeds.view.keyword_unavailable_not_configured']());
    expect(localized(undefined)).toBe(m['feeds.validation.keyword']({ max: limits.maxTextQueryLength }));
  });

  it('leaves the saved definition alone while its keyword cannot be evaluated', () => {
    const definition = definitionOf([{ field: 'text', query: 'release' }, PATH]);
    const changed = formOf([{ field: 'text', query: 'other' }, PATH]);
    const fields = { ...FIELDS, name: 'New' };

    expect(buildUpdateFeedPayload(initialOf(definition), changed, fields, limits, catalog, true)).toEqual({ name: 'New' });
    expect(buildUpdateFeedPayload(initialOf(definition), changed, fields, limits, catalog)).toHaveProperty('definition');
  });
});

describe('feedFormKey', () => {
  const keyOf = (form: FeedFormDefinition, fields: Parameters<typeof feedFormKey>[0] = FIELDS) => feedFormKey(fields, form);

  it('ignores row ids and a blank description, and changes with what is sent', () => {
    const form = formWith([pathRow(['/a'])]);

    expect(keyOf(formWith([pathRow(['/a'])]))).toBe(keyOf(form));
    expect(keyOf(form, { ...FIELDS, description: '  ' })).toBe(keyOf(form));
    for (const patch of [{ name: 'Other' }, { description: 'text' }, { visibility: 'workspace' as const }]) {
      expect(keyOf(form, { ...FIELDS, ...patch })).not.toBe(keyOf(form));
    }
    expect(keyOf(formWith([pathRow(['/b'])]))).not.toBe(keyOf(form));
    expect(keyOf(formWith([], [pathRow(['/a'])]))).not.toBe(keyOf(form));
  });

  it('compares a locked definition by what the server sent', () => {
    const locked = (path: string) => formOf([{ ...PATH, values: [path] }], { schemaVersion: 2 } as unknown as Partial<FeedResponseDefinition>);

    expect(keyOf(locked('/a'))).toBe(keyOf(locked('/a')));
    expect(keyOf(locked('/a'))).not.toBe(keyOf(locked('/b')));
  });
});

describe('isUnsendableFeedRow', () => {
  const rowOf = (clause: unknown) => formOf([clause]).match[0];

  it('is true for deleted or hidden references and an unusable keyword, also inside a locked row', () => {
    const deleted = { field: 'author', users: [DELETED_FEED_USER] };
    const hidden = { field: 'author', roles: [{ hidden: true }] };

    for (const clause of [deleted, hidden, { ...deleted, extra: true }, { ...hidden, extra: true }]) {
      expect(isUnsendableFeedRow(rowOf(clause), catalog, false)).toBe(true);
    }
    for (const clause of [
      { field: 'text', query: 'a' },
      { field: 'text', query: 'a', extra: true },
    ]) {
      expect(isUnsendableFeedRow(rowOf(clause), catalog, true)).toBe(true);
      expect(isUnsendableFeedRow(rowOf(clause), catalog, false)).toBe(false);
    }
    for (const clause of [PATH, { field: 'author', users: [FEED_OWNER], roles: [DESIGN] }, { ...PATH, extra: true }]) {
      expect(isUnsendableFeedRow(rowOf(clause), catalog, true)).toBe(false);
    }
  });
});

describe('feedFormHasRoles', () => {
  const form = (patch: Partial<FeedFormDefinition>): FeedFormDefinition => ({
    schemaVersion: 1,
    sort: { by: 'updatedAt', dir: 'desc' },
    match: [],
    exclude: [],
    lockedDefinition: false,
    ...patch,
  });
  const author = (roles: Extract<FeedFormCondition, { kind: 'author' }>['roles']): FeedFormCondition => ({
    id: 'a',
    kind: 'author',
    users: [],
    viewer: false,
    roles,
  });

  it('counts the roles of author rows, hidden ones included, on both sides', () => {
    expect(feedFormHasRoles(form({ match: [author([])] }))).toBe(false);
    expect(feedFormHasRoles(form({ match: [author([{ hidden: true }])] }))).toBe(true);
    expect(feedFormHasRoles(form({ exclude: [author([{ id: 'r1', name: 'Design' }])] }))).toBe(true);
  });

  it('counts roles in a condition this screen cannot edit', () => {
    const locked: FeedFormCondition = { id: 'l', kind: 'locked', raw: { field: 'author', roles: [{ hidden: true }] }, reason: 'unsupported' };
    expect(feedFormHasRoles(form({ match: [locked] }))).toBe(true);
    expect(feedFormHasRoles(form({ match: [{ ...locked, raw: { field: 'path', roles: [] } }] }))).toBe(false);
  });

  it('counts roles in a definition kept as a whole', () => {
    const rawDefinition = { schemaVersion: 2, exclude: [{ field: 'author', roles: ['x'] }] };
    expect(feedFormHasRoles(form({ lockedDefinition: true, rawDefinition }))).toBe(true);
    expect(feedFormHasRoles(form({ lockedDefinition: true, rawDefinition: { match: [{ field: 'path' }] } }))).toBe(false);
  });
});

describe('the audience of a restricted feed', () => {
  const form = formWith([pathRow(['/a'])]);
  const alice = { users: [{ id: 's1', user: FEED_OWNER }], roles: [] };
  const both = { users: alice.users, roles: [DESIGN] };
  const restricted = { ...FIELDS, visibility: 'restricted' as const, audience: both };
  const saved = (audience: typeof both | typeof alice, visibility: 'restricted' | 'workspace' | 'private' = 'restricted') => ({
    ...initialOf(definitionOf([{ ...PATH, values: ['/a'] }])),
    visibility,
    audience,
  });

  it('is sent with the role ids it was picked by, and only for a restricted feed', () => {
    const audience = { users: ['alice'], roles: [DESIGN.name], expectedRoleIds: [DESIGN.id] };

    expect(buildCreateFeedPayload(form, restricted, limits, catalog).audience).toEqual(audience);
    expect(buildCreateFeedPayload(form, { ...restricted, audience: alice }, limits, catalog).audience).toEqual({ users: ['alice'], roles: [] });
    for (const visibility of ['private', 'workspace'] as const) {
      expect(buildCreateFeedPayload(form, { ...restricted, visibility }, limits, catalog)).not.toHaveProperty('audience');
      expect(buildOverwriteFeedPayload(form, { ...restricted, visibility }, limits, catalog)).not.toHaveProperty('audience');
    }
    expect(buildOverwriteFeedPayload(form, restricted, limits, catalog).audience).toEqual(audience);
  });

  it('is sent by an update only when it changed or the feed becomes restricted', () => {
    expect(buildUpdateFeedPayload(saved(both), form, restricted, limits, catalog)).toBeNull();
    expect(buildUpdateFeedPayload(saved(alice), form, restricted, limits, catalog)).toEqual({ audience: expect.objectContaining({ roles: [DESIGN.name] }) });
    expect(buildUpdateFeedPayload(saved(both, 'workspace'), form, restricted, limits, catalog)).toEqual({
      visibility: 'restricted',
      audience: expect.objectContaining({ users: ['alice'] }),
    });
    for (const visibility of ['private', 'workspace'] as const) {
      expect(buildUpdateFeedPayload(saved(alice), form, { ...restricted, visibility }, limits, catalog)).toEqual({ visibility });
    }
  });

  it('changes what the form sends only while the feed is restricted, whatever the order', () => {
    const other = { users: [], roles: [DESIGN, PLATFORM] };
    const keyOf = (visibility: 'private' | 'restricted', audience: typeof other | typeof alice) => feedFormKey({ ...FIELDS, visibility, audience }, form);

    expect(keyOf('restricted', alice)).not.toBe(keyOf('restricted', other));
    expect(keyOf('restricted', other)).toBe(keyOf('restricted', { users: [], roles: [PLATFORM, DESIGN] }));
    expect(keyOf('private', alice)).toBe(keyOf('private', other));
  });

  it('needs someone, and no more than the limit', () => {
    const errorsOf = (audience: typeof both | typeof NO_AUDIENCE) =>
      validateFeedForm(form, limits, conditions, catalog, { fields: { ...restricted, audience } }).fieldErrors;
    const many = { users: Array.from({ length: limits.maxAudience + 1 }, (_, i) => ({ id: `s${i}`, user: { ...FEED_OWNER, id: `u${i}` } })), roles: [] };

    expect(errorsOf(NO_AUDIENCE)).toEqual({ audience: m['feeds.validation.audience_required']() });
    expect(errorsOf(many)).toEqual({ audience: m['feeds.validation.audience_too_many']({ max: limits.maxAudience }) });
    expect(errorsOf(both)).toEqual({});
  });

  it('finds a deleted person or a role that cannot be selected', () => {
    expect(hasUnsendableAudience(both, catalog)).toBe(false);
    expect(hasUnsendableAudience({ users: [{ id: 's', user: DELETED_FEED_USER }], roles: [] }, catalog)).toBe(true);
    expect(hasUnsendableAudience({ users: [], roles: [{ hidden: true }] }, catalog)).toBe(true);
    expect(hasUnsendableAudience(both, makeFeedSchemaResponse())).toBe(true);
  });

  it.each([
    ['audience: needs at least one user or role', () => m['feeds.validation.audience_required']()],
    ['audience: only for a restricted feed', () => m['feeds.validation.audience_only_restricted']()],
    ['audience: at most 50 users and roles together', () => m['feeds.validation.audience_too_many']({ max: limits.maxAudience })],
    ['audience.users.0: no user named "bob"', () => m['feeds.validation.people']()],
    ['audience.roles.0: Role is not available to the caller.', () => m['feeds.validation.role_unavailable']()],
    ['audience.roles.0: Role conditions require page access policies.', () => m['feeds.view.degraded_role_legacy']()],
  ])('words the refusal %s', (line, message) => {
    const issues = parseFeedValidationDetails({ fieldErrors: { audience: [line] }, formErrors: [] });

    expect(localizeFeedValidationErrors(issues, form, limits, 0, catalog).fieldErrors.audience).toBe(message());
  });
});
