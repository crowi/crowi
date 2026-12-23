import { FEED_LIMITS, type FeedResponseDefinition } from '@crowi/api-contract';
import { m } from '@paraglide/messages.js';
import { afterEach, describe, expect, it } from 'vitest';

import {
  buildCreateFeedPayload,
  buildUpdateFeedPayload,
  describeFeedDefinition,
  type FeedFormCondition,
  type FeedFormDefinition,
  fromLocalDateTimeInput,
  localizeFeedValidationErrors,
  newConditionId,
  parseFeedValidationDetails,
  serializeFeedDefinition,
  toFeedFormDefinition,
  toFeedRequestDefinition,
  toLocalDateTimeInput,
  validateFeedForm,
} from './feed-definition';
import { DELETED_FEED_USER, FEED_OWNER, makeFeedResponseDefinition, makeFeedSchemaResponse } from './test-utils/feed-factories';

const { limits, conditions } = makeFeedSchemaResponse();
const PATH = { field: 'path', op: 'prefix', values: ['/projects'] } as const;
const FIELDS = { name: 'Daily', description: '', visibility: 'private' as const };

const definitionOf = (match: unknown[], rest: Partial<FeedResponseDefinition> = {}) =>
  makeFeedResponseDefinition({ match: match as FeedResponseDefinition['match'], ...rest });
const formOf = (match: unknown[], rest: Partial<FeedResponseDefinition> = {}) => toFeedFormDefinition(definitionOf(match, rest)).definition;
const initialOf = (definition: FeedResponseDefinition) => ({ name: 'Daily', description: null, visibility: 'private' as const, definition });
const check = (form: FeedFormDefinition) => validateFeedForm(form, limits, conditions);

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
    expect(toFeedRequestDefinition(form).definition).toEqual({
      ...definition,
      match: definition.match.map((clause) => ('users' in clause ? { ...clause, users: ['alice'] } : clause)),
    });
    expect(check(form).valid).toBe(true);
  });

  it('keeps unknown, unsupported and extended clauses as locked rows, mapping only the refs', () => {
    const clauses = [
      { field: 'commenter', users: [FEED_OWNER], weight: 2 },
      { field: 'author', roles: [{ id: 'r1', name: 'eng' }] },
      { field: 'text', query: 'release' },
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
    expect(toFeedRequestDefinition(form).definition.match).toEqual([
      { field: 'commenter', users: ['alice'], weight: 2 },
      { field: 'author', roles: ['eng'] },
      { field: 'text', query: 'release' },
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
    expect(toFeedRequestDefinition(editable.definition).blockedByDeletedUser).toBe(true);
    // The banner reports it; the values themselves are not invalid.
    expect(check(editable.definition).valid).toBe(true);

    const locked = toFeedFormDefinition(definitionOf([{ field: 'author', users: [DELETED_FEED_USER], roles: [{ id: 'r1', hidden: true }] }]));
    expect(locked.definition.match[0].kind).toBe('locked');
    expect([locked.hasDeletedUser, locked.hasHiddenRole]).toEqual([true, true]);
    const request = toFeedRequestDefinition(locked.definition);
    expect([request.blockedByDeletedUser, request.blockedByHiddenRole]).toEqual([true, true]);
  });

  it('locks the whole definition for another schema version or sort order', () => {
    for (const rest of [{ schemaVersion: 2 }, { sort: { by: 'createdAt', dir: 'asc' } }] as unknown as Partial<FeedResponseDefinition>[]) {
      const form = formOf([PATH], rest);
      expect(form.lockedDefinition).toBe(true);
      expect(form.match).toEqual([]);
      expect(check(form).valid).toBe(true);
      expect(buildUpdateFeedPayload(initialOf(definitionOf([PATH], rest)), form, { ...FIELDS, name: 'New' }, limits)).toEqual({ name: 'New' });
    }
  });

  it('serializes independently of key order', () => {
    const a = toFeedRequestDefinition(formOf([PATH])).definition;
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
      expect(toFeedRequestDefinition(form).definition.match[0]).toEqual({ field: 'updatedAt', after });
      expect(buildUpdateFeedPayload(initialOf(definition), form, FIELDS, limits)).toBeNull();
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
    const payload = buildCreateFeedPayload(formWith([pathRow(['/a', ''])]), { ...FIELDS, description: '  ', visibility: 'workspace' }, limits);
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

    expect(buildUpdateFeedPayload(initial, form, { ...FIELDS, description: 'old' }, limits)).toBeNull();
    expect(buildUpdateFeedPayload(initial, form, FIELDS, limits)).toEqual({ description: null });
    expect(buildUpdateFeedPayload(initial, formWith([pathRow(['/b'])]), { ...FIELDS, description: 'old' }, limits)).toEqual({
      definition: expect.objectContaining({ match: [{ field: 'path', op: 'prefix', values: ['/b'] }] }),
    });
  });

  it('saves only the details while a deleted user blocks the definition, until the user is replaced', () => {
    const definition = definitionOf([{ field: 'author', users: [DELETED_FEED_USER] }]);
    const form = toFeedFormDefinition(definition).definition;
    const row = form.match[0];
    if (row.kind !== 'author') throw new Error('expected an author row');
    const changed = formWith([row, pathRow(['/b'])]);

    expect(buildUpdateFeedPayload(initialOf(definition), changed, { ...FIELDS, name: 'New' }, limits)).toEqual({ name: 'New' });
    const broken = formWith([pathRow(['bad'])]);
    expect(validateFeedForm(broken, limits, conditions, { detailsOnly: true, fields: FIELDS }).valid).toBe(true);
    expect(validateFeedForm(broken, limits, conditions, { detailsOnly: true, fields: { ...FIELDS, name: ' ' } }).fieldErrors).toEqual({
      name: m['feeds.builder.required'](),
    });

    row.users = [{ id: newConditionId(), user: { id: 'u2', username: 'bob', name: 'Bob' } }];
    expect(toFeedRequestDefinition(form).blockedByDeletedUser).toBe(false);
    expect(buildUpdateFeedPayload(initialOf(definition), form, FIELDS, limits)).toEqual({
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
    expect(validateFeedForm(formWith([pathRow(['/a'])]), limits, conditions, { fields }).valid).toBe(true);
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
    ['nobody chosen', { id: newConditionId(), kind: 'author', users: [], viewer: false } as FeedFormCondition],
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
    expect(validateFeedForm(formWith([pathRow(['/a'])]), limits, conditions, { fields }).fieldErrors).toEqual({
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

    expect(localizeFeedValidationErrors(issues, form, limits, 0)).toEqual({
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
    expect(localizeFeedValidationErrors(issues, form, limits, limits.maxFeedsPerOwner).formErrors).toEqual([
      m['feeds.validation.too_many_feeds']({ max: limits.maxFeedsPerOwner }),
    ]);
    expect(localizeFeedValidationErrors(issues, form, limits, 1).formErrors).toEqual([m['feeds.validation.generic']()]);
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
