import type { Feed } from '@crowi/api-contract';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DELETED_FEED_USER,
  FEED_ROLES,
  LONG_FEED_NAME,
  makeFeed,
  makeFeedPage,
  makeFeedResponseDefinition,
  makeFeedSchemaResponse,
  makeRoleSchemaResponse,
} from '@/lib/test-utils/feed-factories';
import { makeApiResponse, nextLinkMockModule } from '@/lib/test-utils/mocks';

const { schema, list, create, patch, preview, autocomplete, users, push, info, useAuth } = vi.hoisted(() => ({
  schema: vi.fn(),
  list: vi.fn(),
  create: vi.fn(),
  patch: vi.fn(),
  preview: vi.fn(),
  autocomplete: vi.fn(),
  users: vi.fn(),
  push: vi.fn(),
  info: vi.fn(),
  useAuth: vi.fn(),
}));
vi.mock('@/lib/api-client', () => ({
  apiClient: {
    feeds: { $get: list, $post: create, schema: { $get: schema }, preview: { $post: preview }, ':id': { $patch: patch } },
    pages: { autocomplete: { $get: autocomplete } },
    users: { $get: users },
  },
}));
vi.mock('@/lib/use-auth', () => ({ useAuth }));
vi.mock('@/lib/notify', () => ({ notify: { info } }));
vi.mock('@/lib/use-app-info', () => ({ useAppInfo: () => ({ data: undefined }) }));
vi.mock('next/link', () => nextLinkMockModule());
vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }));

import { m } from '@paraglide/messages.js';
import { feedKeys } from '@/lib/use-feeds';
import { FeedBuilder, type FeedBuilderProps } from './feed-builder';
import { FeedScopeFilter } from './feed-scope-filter';

const errorBody = (details: Record<string, unknown> = {}) => ({ error: { code: 'VALIDATION_ERROR', message: 'English server text', details } });

function renderBuilder(props: FeedBuilderProps = { mode: 'create' }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = (current: FeedBuilderProps) => (
    <QueryClientProvider client={client}>
      <FeedBuilder {...current} />
    </QueryClientProvider>
  );
  const view = render(tree(props));
  return { client, rerender: (next: FeedBuilderProps) => view.rerender(tree(next)) };
}

const ready = () => screen.findByRole('button', { name: m['feeds.builder.preview']() });
const button = (name: string) => screen.getByRole('button', { name });
const queryButton = (name: string) => screen.queryByRole('button', { name });
const nameInput = () => screen.getByLabelText(m['feeds.builder.name']());
const pathInput = () => screen.getByRole('textbox', { name: m['feeds.builder.path_value']() });
const type = (element: HTMLElement, value: string) => fireEvent.change(element, { target: { value } });
const saveButton = () => screen.getByRole('button', { name: new RegExp(`^(${m['feeds.builder.save']()}|${m['feeds.builder.save_details']()})$`) });
/** Enter as a browser handles it in a field: unless the key is taken, the form's submit button is clicked, or without one the form is submitted. */
const pressEnter = (field: HTMLElement) =>
  act(async () => {
    if (!fireEvent.keyDown(field, { key: 'Enter' })) return;
    const form = field.closest('form') as HTMLFormElement;
    const submit = form.querySelector<HTMLElement>('button[type="submit"], button:not([type])');
    if (submit) fireEvent.click(submit);
    else fireEvent.submit(form);
  });
const save = () => act(async () => fireEvent.click(saveButton()));
const openMenu = async (label: string = m['feeds.builder.add_condition']()) => {
  fireEvent.keyDown(button(label), { key: 'Enter' });
  return screen.findByRole('menu');
};
const addCondition = async (item: string, label?: string) => {
  await openMenu(label);
  await act(async () => fireEvent.click(screen.getByRole('menuitem', { name: item })));
};
const fillValid = () => {
  type(nameInput(), 'Daily reports');
  type(pathInput(), '/user');
};

beforeEach(() => {
  schema.mockReset().mockResolvedValue(makeApiResponse(200, makeFeedSchemaResponse()));
  list.mockReset().mockResolvedValue(makeApiResponse(200, { feeds: [] }));
  create.mockReset().mockResolvedValue(makeApiResponse(201, { feed: makeFeed({ id: 'feed-new' }) }));
  patch.mockReset().mockResolvedValue(makeApiResponse(200, { feed: makeFeed() }));
  preview.mockReset().mockResolvedValue(makeApiResponse(200, makeFeedPage(1)));
  autocomplete.mockReset().mockResolvedValue(makeApiResponse(200, { results: [] }));
  users.mockReset().mockResolvedValue(makeApiResponse(200, { users: [] }));
  push.mockReset();
  info.mockReset();
  useAuth.mockReset().mockReturnValue({ user: { id: 'u1' } });
});

afterEach(() => vi.useRealTimers());

describe('FeedBuilder conditions', () => {
  it('starts a new feed with one empty path condition and plain wording', async () => {
    renderBuilder();
    await ready();

    expect(pathInput()).toHaveValue('');
    expect(screen.getByRole('combobox', { name: m['feeds.builder.path_mode']() })).toHaveTextContent(m['feeds.builder.path_mode_prefix']());
    expect(document.body.textContent).not.toMatch(/prefix|glob|lastUpdater|schemaVersion|JSON/i);
    expect(document.querySelector('[contenteditable]')).toBeNull();
    expect(screen.getAllByRole('textbox')).toHaveLength(3);
  });

  it('lists common conditions first and leaves out what the server cannot evaluate', async () => {
    schema.mockResolvedValue(
      makeApiResponse(200, {
        ...makeFeedSchemaResponse(),
        conditions: makeFeedSchemaResponse().conditions.map((c) => (c.field === 'depth' ? { ...c, available: false, unavailableReason: 'off' } : c)),
      }),
    );
    renderBuilder();
    await ready();
    const menu = await openMenu();

    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map((item) => item.textContent),
    ).toEqual(
      ['add_path', 'add_keyword', 'add_author', 'add_last_updater', 'add_updated_within', 'add_created', 'add_updated', 'add_type'].map((key) => {
        const label = m[`feeds.builder.${key}` as 'feeds.builder.add_path']();
        // The keyword stays listed, with why it cannot be added.
        return key === 'add_keyword' ? `${label}${m['feeds.view.degraded_keyword']()}` : label;
      }),
    );
  });

  it('adds every kind, the same one twice, and stops at the limit', async () => {
    schema.mockResolvedValue(makeApiResponse(200, makeFeedSchemaResponse({ limits: { ...makeFeedSchemaResponse().limits, maxConditions: 9 } })));
    renderBuilder();
    await ready();
    for (const key of ['add_path', 'add_author', 'add_last_updater', 'add_updated_within', 'add_depth', 'add_created', 'add_updated', 'add_type'] as const) {
      await addCondition(m[`feeds.builder.${key}`]());
    }

    expect(screen.getAllByRole('textbox', { name: m['feeds.builder.path_value']() })).toHaveLength(2);
    expect(screen.getAllByRole('button', { name: m['feeds.builder.remove_condition']() })).toHaveLength(9);
    expect(button(m['feeds.builder.add_condition']())).toBeDisabled();
  });

  it('moves focus to the new condition, then back to the previous one, and announces both', async () => {
    renderBuilder();
    await ready();
    await addCondition(m['feeds.builder.add_depth']());

    await waitFor(() => expect(screen.getByLabelText(m['feeds.builder.depth_min']())).toHaveFocus());
    expect(screen.getByText(m['feeds.builder.condition_added']())).toBeInTheDocument();

    const removes = screen.getAllByRole('button', { name: m['feeds.builder.remove_condition']() });
    fireEvent.click(removes[1]);
    expect(removes[0]).toHaveFocus();
    expect(screen.getByText(m['feeds.builder.condition_removed']())).toBeInTheDocument();

    fireEvent.click(removes[0]);
    expect(button(m['feeds.builder.add_condition']())).toHaveFocus();
  });

  it('sends exclusions only when there are some', async () => {
    renderBuilder();
    await ready();
    fillValid();
    await addCondition(m['feeds.builder.add_path'](), m['feeds.builder.exclude_add']());
    type(screen.getAllByRole('textbox', { name: m['feeds.builder.path_value']() })[1], '/user/secret');
    await save();

    expect(create.mock.lastCall?.[0].json.definition.exclude).toEqual([{ field: 'path', op: 'prefix', values: ['/user/secret'] }]);
  });
});

describe('FeedBuilder visibility', () => {
  it('discloses what is shared only while sharing is chosen, in its own words', async () => {
    renderBuilder();
    await ready();
    const workspace = screen.getByRole('radio', { name: m['feeds.builder.visibility_workspace']() });
    expect(screen.queryByRole('note')).not.toBeInTheDocument();

    fireEvent.click(workspace);
    const note = screen.getByRole('note');
    expect(note).toHaveTextContent(m['feeds.builder.disclosure']());
    expect(workspace.getAttribute('aria-describedby')).toContain(note.id);
    expect(document.body.textContent).not.toContain('server disclosure');

    fireEvent.click(screen.getByRole('radio', { name: m['feeds.builder.visibility_private']() }));
    expect(screen.queryByRole('note')).not.toBeInTheDocument();
  });
});

describe('FeedBuilder preview', () => {
  const start = async () => {
    renderBuilder();
    await ready();
    vi.useFakeTimers();
  };
  const tick = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

  it('requests 1.2s after the last edit, only for a valid definition', async () => {
    await start();
    await tick(2000);
    expect(preview).not.toHaveBeenCalled();

    type(pathInput(), '/a');
    await tick(1000);
    type(pathInput(), '/ab');
    await tick(1199);
    expect(preview).not.toHaveBeenCalled();
    await tick(1);

    expect(preview).toHaveBeenCalledTimes(1);
    expect(preview.mock.lastCall?.[0].json).toMatchObject({ limit: 10, definition: { match: [{ values: ['/ab'] }] } });
    expect(create).not.toHaveBeenCalled();
    expect(patch).not.toHaveBeenCalled();
  });

  it('requests at once from the button, without a second automatic request', async () => {
    await start();
    type(pathInput(), '/a');
    await act(async () => fireEvent.click(button(m['feeds.builder.preview']())));
    await tick(5000);

    expect(preview).toHaveBeenCalledTimes(1);
  });

  it('explains why the button did nothing for an incomplete condition', async () => {
    await start();
    await act(async () => fireEvent.click(button(m['feeds.builder.preview']())));
    await tick(5000);

    expect(preview).not.toHaveBeenCalled();
    expect(screen.getByText(m['feeds.builder.preview_invalid']())).toBeInTheDocument();
    expect(pathInput()).toHaveAttribute('aria-invalid', 'true');
  });

  it('drops the previous rows and pager as soon as the definition changes', async () => {
    preview.mockResolvedValue(makeApiResponse(200, makeFeedPage(1, { nextCursor: 'next' })));
    await start();
    type(pathInput(), '/a');
    await tick(1200);
    expect(button(m['feeds.builder.preview_more']())).toBeInTheDocument();

    type(pathInput(), '/b');
    expect(queryButton(m['feeds.builder.preview_more']())).not.toBeInTheDocument();
    expect(screen.queryByText(m['feeds.builder.preview_showing']({ count: 1 }))).not.toBeInTheDocument();
  });

  it('puts a preview 400 under the condition it names', async () => {
    preview.mockResolvedValue(makeApiResponse(400, errorBody({ fieldErrors: { definition: ['definition.match.0.values: nope'] }, formErrors: [] })));
    await start();
    type(pathInput(), '/a');
    await tick(1200);

    expect(pathInput()).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getAllByText(m['feeds.validation.path']({ max: 512 }))).toHaveLength(2);
    expect(document.body.textContent).not.toContain('English server text');
  });

  it('still shows a preview 400 about the whole definition after a condition was edited', async () => {
    preview.mockResolvedValue(makeApiResponse(400, errorBody({ fieldErrors: { definition: ['definition: too big'] }, formErrors: [] })));
    await start();
    type(pathInput(), '/a');
    await tick(1200);

    const described = button(m['feeds.builder.add_condition']()).getAttribute('aria-describedby') ?? '';
    expect(document.getElementById(described)).toHaveTextContent(m['feeds.validation.generic']());
    expect(screen.getByRole('alert')).toHaveTextContent(m['feeds.validation.generic']());
  });
});

describe('FeedBuilder save', () => {
  it('creates, then moves to the feed', async () => {
    const { client } = renderBuilder();
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    await ready();
    fillValid();
    await save();

    expect(create.mock.lastCall?.[0].json).toEqual({
      name: 'Daily reports',
      visibility: 'private',
      definition: { schemaVersion: 1, match: [{ field: 'path', op: 'prefix', values: ['/user'] }], sort: { by: 'updatedAt', dir: 'desc' } },
    });
    await waitFor(() => expect(push).toHaveBeenCalledWith('/_feeds/feed-new'));
    expect(info).toHaveBeenCalledWith(m['feeds.builder.save_success']());
    expect(invalidate).toHaveBeenCalledWith({ queryKey: feedKeys.all });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: feedKeys.detailOf('feed-new') });
  });

  it('shows local errors and focuses the first one instead of sending', async () => {
    renderBuilder();
    await ready();
    await save();

    expect(create).not.toHaveBeenCalled();
    await waitFor(() => expect(nameInput()).toHaveFocus());
    expect(screen.getByRole('alert')).toHaveTextContent(m['feeds.builder.required']());
  });

  it('puts server field errors on the fields and form errors in the list', async () => {
    create.mockResolvedValue(
      makeApiResponse(400, errorBody({ fieldErrors: { name: ['name: too long'], definition: ['definition.match.0.field: bad'] }, formErrors: ['limit'] })),
    );
    list.mockResolvedValue(makeApiResponse(200, { feeds: Array.from({ length: 50 }, () => makeFeed()) }));
    renderBuilder();
    await ready();
    await waitFor(() => expect(list).toHaveBeenCalled());
    fillValid();
    await save();

    expect(await screen.findAllByText(m['feeds.validation.name']({ max: 100 }))).toHaveLength(2);
    expect(nameInput()).toHaveAttribute('aria-invalid', 'true');
    expect(pathInput()).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByText(m['feeds.validation.too_many_feeds']({ max: 50 }))).toBeInTheDocument();
    expect(document.body.textContent).not.toContain('English server text');
    expect(push).not.toHaveBeenCalled();
  });

  it.each([
    [403, () => m['feeds.builder.forbidden']()],
    [404, () => m['feeds.view.not_found_body']()],
    [503, () => m['feeds.view.timeout']()],
    [500, () => m['feeds.builder.save_error']()],
  ])('tells a %i apart', async (status, text) => {
    create.mockResolvedValue(makeApiResponse(status, errorBody()));
    renderBuilder();
    await ready();
    fillValid();
    await save();

    expect(await screen.findByText(text())).toBeInTheDocument();
  });

  it('sends only what changed when editing, and nothing when nothing did', async () => {
    renderBuilder({ mode: 'edit', feed: makeFeed() });
    await ready();
    expect(saveButton()).toBeDisabled();

    type(screen.getByLabelText(m['feeds.builder.description']()), '');
    await save();

    expect(patch.mock.lastCall?.[0]).toEqual({ param: { id: 'feed-1' }, json: { description: null } });
  });

  it('keeps the draft when the feed is read again', async () => {
    const { rerender } = renderBuilder({ mode: 'edit', feed: makeFeed() });
    await ready();
    type(nameInput(), 'My draft');
    rerender({ mode: 'edit', feed: makeFeed({ name: 'Changed elsewhere', updatedAt: '2026-06-01T00:00:00.000Z' }) });

    expect(nameInput()).toHaveValue('My draft');
  });

  it('renders feed text as text', async () => {
    const feed = makeFeed({
      name: LONG_FEED_NAME,
      description: '<img src=x>',
      definition: makeFeedResponseDefinition({ match: [{ field: 'path', op: 'prefix', values: ['/<b>x</b>'] }] }),
    });
    renderBuilder({ mode: 'edit', feed });
    await ready();

    expect(document.querySelector('img[src="x"], form b')).toBeNull();
    expect(pathInput()).toHaveValue('/<b>x</b>');
    for (const element of [nameInput(), screen.getByLabelText(m['feeds.builder.description']()), pathInput()]) {
      expect(element).toHaveClass('[overflow-wrap:anywhere]');
      expect(element.className).not.toContain('break-all');
    }
  });
});

describe('FeedBuilder buttons inside the form', () => {
  it('pages and retries the preview without saving', async () => {
    preview.mockResolvedValueOnce(makeApiResponse(200, makeFeedPage(1, { nextCursor: 'next' }))).mockResolvedValueOnce(makeApiResponse(503, errorBody()));
    renderBuilder();
    await ready();
    fillValid();
    await act(async () => fireEvent.click(button(m['feeds.builder.preview']())));

    await act(async () => fireEvent.click(button(m['feeds.builder.preview_more']())));
    await act(async () => fireEvent.click(button(m['common.retry']())));

    expect(preview).toHaveBeenCalledTimes(3);
    expect(create).not.toHaveBeenCalled();
  });

  it('retries the next page that failed, keeping the pages already read', async () => {
    preview
      .mockResolvedValueOnce(makeApiResponse(200, makeFeedPage(1, { nextCursor: 'next' })))
      .mockResolvedValueOnce(makeApiResponse(503, errorBody()))
      .mockResolvedValueOnce(makeApiResponse(200, makeFeedPage(1)));
    renderBuilder();
    await ready();
    fillValid();
    await act(async () => fireEvent.click(button(m['feeds.builder.preview']())));

    await act(async () => fireEvent.click(button(m['feeds.builder.preview_more']())));
    await act(async () => fireEvent.click(button(m['common.retry']())));

    expect(preview.mock.calls[2][0].json).toMatchObject({ cursor: 'next' });
    expect(screen.getByText(m['feeds.builder.preview_showing']({ count: 2 }))).toBeInTheDocument();
  });

  it('cannot be edited while a save is in flight, and focuses the field the server rejects', async () => {
    let answer: (value: unknown) => void = () => {};
    create.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    renderBuilder();
    await ready();
    fillValid();
    await save();

    expect(nameInput()).toBeDisabled();
    expect(pathInput()).toBeDisabled();
    expect(button(m['feeds.builder.add_condition']())).toBeDisabled();

    await act(async () => answer(makeApiResponse(400, errorBody({ fieldErrors: { name: ['name: taken'] } }))));
    await waitFor(() => expect(nameInput()).toHaveFocus());
    expect(nameInput()).toBeEnabled();
  });

  it('posts once when a failed save is retried', async () => {
    create.mockResolvedValueOnce(makeApiResponse(500, errorBody()));
    renderBuilder();
    await ready();
    fillValid();
    await save();
    await screen.findByText(m['feeds.builder.save_error']());

    await act(async () => fireEvent.click(button(m['common.retry']())));

    expect(create).toHaveBeenCalledTimes(2);
  });

  it('refers the visibility and definition errors from a control', async () => {
    create.mockResolvedValue(
      makeApiResponse(400, errorBody({ fieldErrors: { visibility: ['visibility: no'], definition: ['definition: too big'] }, formErrors: [] })),
    );
    renderBuilder();
    await ready();
    fillValid();
    await save();

    const radio = screen.getByRole('radio', { name: m['feeds.builder.visibility_private']() });
    await waitFor(() => expect(radio).toHaveAttribute('aria-invalid', 'true'));
    for (const control of [radio, button(m['feeds.builder.add_condition']())]) {
      const described = control.getAttribute('aria-describedby')?.split(' ') ?? [];
      expect(described.some((id) => document.getElementById(id)?.classList.contains('text-destructive'))).toBe(true);
    }
  });
});

describe('FeedBuilder account switch', () => {
  it('drops the draft and the preview of the previous account', async () => {
    const view = renderBuilder();
    await ready();
    fillValid();
    await act(async () => fireEvent.click(button(m['feeds.builder.preview']())));
    expect(screen.getByTitle('/docs/1')).toBeInTheDocument();

    // What the account switch in another tab does: the user is unknown until /auth/me answers again.
    useAuth.mockReturnValue({ user: null });
    view.rerender({ mode: 'create' });
    expect(screen.queryByTitle('/docs/1')).not.toBeInTheDocument();
    useAuth.mockReturnValue({ user: { id: 'u2' } });
    view.rerender({ mode: 'create' });

    await ready();
    expect(screen.queryByTitle('/docs/1')).not.toBeInTheDocument();
    expect(nameInput()).toHaveValue('');
  });
});

describe('FeedBuilder blocked conditions', () => {
  const author = (users: unknown[]) => ({ field: 'author', users }) as Feed['definition']['match'][number];

  it('saves only the details while a deleted person is named, until they are removed', async () => {
    renderBuilder({ mode: 'edit', feed: makeFeed({ definition: makeFeedResponseDefinition({ match: [author([DELETED_FEED_USER])] }) }) });
    await ready();

    expect(screen.getByText(m['feeds.builder.deleted_user_banner']())).toBeInTheDocument();
    expect(screen.getByText(m['feeds.builder.deleted_user_details_only']())).toBeInTheDocument();
    expect(screen.queryByText(m['feeds.builder.locked_blocked_banner']())).not.toBeInTheDocument();
    expect(button(m['feeds.builder.preview']())).toBeDisabled();
    expect(saveButton()).toHaveTextContent(m['feeds.builder.save_details']());

    type(nameInput(), 'Renamed');
    await addCondition(m['feeds.builder.add_depth']());
    type(screen.getByLabelText(m['feeds.builder.depth_min']()), '2');
    vi.useFakeTimers();
    await act(async () => void (await vi.advanceTimersByTimeAsync(5000)));
    expect(preview).not.toHaveBeenCalled();
    vi.useRealTimers();

    await save();
    expect(patch.mock.lastCall?.[0].json).toEqual({ name: 'Renamed' });

    fireEvent.click(button(m['feeds.builder.remove_user']()));
    expect(screen.queryByText(m['feeds.builder.deleted_user_banner']())).not.toBeInTheDocument();
    expect(queryButton(m['feeds.builder.save_details']())).not.toBeInTheDocument();
  });

  it.each([
    ['a deleted person', author([DELETED_FEED_USER])],
    ['a hidden role', { field: 'author', roles: [{ hidden: true }] } as Feed['definition']['match'][number]],
  ])('unblocks once the locked condition naming %s is removed', async (_label, clause) => {
    const locked = { ...clause, extra: true } as unknown as Feed['definition']['match'][number];
    renderBuilder({
      mode: 'edit',
      feed: makeFeed({ definition: makeFeedResponseDefinition({ match: [...makeFeedResponseDefinition().match, locked] }) }),
    });
    await ready();

    expect(screen.getByText(m['feeds.builder.locked_blocked_banner']())).toBeInTheDocument();
    expect(screen.queryByText(m['feeds.builder.deleted_user_banner']())).not.toBeInTheDocument();

    fireEvent.click(screen.getAllByRole('button', { name: m['feeds.builder.remove_condition']() })[1]);
    expect(screen.queryByText(m['feeds.builder.locked_blocked_banner']())).not.toBeInTheDocument();
    expect(button(m['feeds.builder.preview']())).toBeEnabled();
  });

  it('cannot edit or preview a definition from a newer version', async () => {
    renderBuilder({ mode: 'edit', feed: makeFeed({ definition: { ...makeFeedResponseDefinition(), schemaVersion: 2 } as unknown as Feed['definition'] }) });
    await screen.findByText(m['feeds.builder.locked_definition']());
    vi.useFakeTimers();
    await act(async () => void (await vi.advanceTimersByTimeAsync(3000)));

    expect(button(m['feeds.builder.preview']())).toBeDisabled();
    expect(preview).not.toHaveBeenCalled();
  });
});

describe('FeedBuilder role conditions', () => {
  const [DESIGN, PLATFORM] = FEED_ROLES;
  const RENAMED = 'Design Guild';
  const serveRoles = (roles = FEED_ROLES) => schema.mockResolvedValue(makeApiResponse(200, makeRoleSchemaResponse(roles)));
  const roleClause = (roles: unknown[]) => ({ field: 'author', roles }) as Feed['definition']['match'][number];
  const feedWith = (...match: Feed['definition']['match']) => makeFeed({ definition: makeFeedResponseDefinition({ match }) });
  const roleSelect = () => screen.getByRole('combobox', { name: m['feeds.roles.add']() });
  const removeRole = (name: string) => button(m['feeds.roles.remove']({ name }));
  const pickRole = async (name: string) => {
    fireEvent.keyDown(roleSelect(), { key: 'Enter' });
    await act(async () => fireEvent.keyDown(screen.getByRole('option', { name }), { key: 'Enter' }));
  };

  beforeEach(() => {
    Element.prototype.scrollIntoView = vi.fn();
    serveRoles();
  });

  it('previews and saves a role-only condition, and an excluded one, with the picked ids', async () => {
    renderBuilder();
    await ready();
    type(nameInput(), 'Design pages');
    fireEvent.click(button(m['feeds.builder.remove_condition']()));
    await addCondition(m['feeds.builder.add_author']());
    await pickRole(DESIGN.name);
    await pickRole(PLATFORM.name);
    fireEvent.click(screen.getByText(m['feeds.builder.exclude_toggle']()));
    await addCondition(m['feeds.builder.add_author'](), m['feeds.builder.exclude_add']());
    fireEvent.keyDown(screen.getAllByRole('combobox', { name: m['feeds.roles.add']() })[1], { key: 'Enter' });
    await act(async () => fireEvent.keyDown(screen.getByRole('option', { name: PLATFORM.name }), { key: 'Enter' }));
    const definition = {
      match: [{ field: 'author', roles: [DESIGN.name, PLATFORM.name], expectedRoleIds: [DESIGN.id, PLATFORM.id] }],
      exclude: [{ field: 'author', roles: [PLATFORM.name], expectedRoleIds: [PLATFORM.id] }],
    };

    await act(async () => fireEvent.click(button(m['feeds.builder.preview']())));
    expect(preview.mock.lastCall?.[0].json.definition).toMatchObject(definition);
    await save();
    expect(create.mock.lastCall?.[0].json.definition).toMatchObject(definition);
  });

  it('keeps the picked role through a rename, asking again after the old name is refused', async () => {
    patch.mockResolvedValueOnce(
      makeApiResponse(400, errorBody({ fieldErrors: { definition: ['definition.match.0.roles.0: Role is not available to the caller.'] } })),
    );
    renderBuilder({ mode: 'edit', feed: feedWith(roleClause([DESIGN])) });
    await ready();
    await pickRole(PLATFORM.name);

    serveRoles([{ id: DESIGN.id, name: RENAMED }, PLATFORM]);
    type(nameInput(), 'Kept name');
    await save();
    expect(patch.mock.lastCall?.[0].json.definition.match[0].roles).toEqual([DESIGN.name, PLATFORM.name]);

    await waitFor(() => expect(removeRole(RENAMED)).toBeInTheDocument());
    expect(screen.getAllByText(m['feeds.validation.role_unavailable']()).length).toBeGreaterThan(0);
    expect(nameInput()).toHaveValue('Kept name');
    await save();
    expect(patch.mock.lastCall?.[0].json.definition.match[0]).toEqual({
      field: 'author',
      roles: [RENAMED, PLATFORM.name],
      expectedRoleIds: [DESIGN.id, PLATFORM.id],
    });
  });

  it('sends only the description for a role renamed since the feed was read', async () => {
    serveRoles([{ id: DESIGN.id, name: RENAMED }]);
    renderBuilder({ mode: 'edit', feed: feedWith(roleClause([DESIGN])) });
    await ready();
    type(screen.getByLabelText(m['feeds.builder.description']()), 'new text');
    await save();

    expect(patch.mock.lastCall?.[0].json).toEqual({ description: 'new text' });
  });

  it('blocks a hidden role in an editable row until its chip is removed', async () => {
    renderBuilder({ mode: 'edit', feed: feedWith(roleClause([{ hidden: true }, DESIGN])) });
    await ready();

    expect(screen.getByText(m['feeds.builder.role_blocked_banner']())).toBeInTheDocument();
    expect(screen.queryByText(m['feeds.builder.locked_blocked_banner']())).not.toBeInTheDocument();
    expect(button(m['feeds.builder.preview']())).toBeDisabled();
    expect(saveButton()).toHaveTextContent(m['feeds.builder.save_details']());
    fireEvent.click(removeRole(m['feeds.roles.hidden']()));
    expect(screen.queryByText(m['feeds.builder.role_blocked_banner']())).not.toBeInTheDocument();
    expect(button(m['feeds.builder.preview']())).toBeEnabled();
    expect(saveButton()).toHaveTextContent(m['feeds.builder.save']());
    await save();
    expect(patch.mock.lastCall?.[0].json.definition.match[0].roles).toEqual([DESIGN.name]);
  });

  it('saves only the details while a role is hidden', async () => {
    renderBuilder({ mode: 'edit', feed: feedWith(roleClause([{ hidden: true }])) });
    await ready();
    type(nameInput(), 'Renamed');
    await save();

    expect(patch.mock.lastCall?.[0].json).toEqual({ name: 'Renamed' });
  });

  it('saves a path-only definition after the last role condition is removed', async () => {
    renderBuilder({ mode: 'edit', feed: feedWith(...makeFeedResponseDefinition().match, roleClause([DESIGN])) });
    await ready();
    fireEvent.click(screen.getAllByRole('button', { name: m['feeds.builder.remove_condition']() })[1]);
    await save();

    expect(patch.mock.lastCall?.[0].json.definition.match).toEqual(makeFeedResponseDefinition().match);
  });

  it.each([
    ['role conditions are unsupported', () => schema.mockResolvedValue(makeApiResponse(200, makeFeedSchemaResponse()))],
    ['the role is no longer listed', () => serveRoles([PLATFORM])],
  ])('marks a saved role as unavailable when %s', async (_label, serve) => {
    serve();
    renderBuilder({ mode: 'edit', feed: feedWith(roleClause([DESIGN])) });
    await ready();

    expect(removeRole(m['feeds.roles.hidden']())).toBeInTheDocument();
    expect(screen.getByText(m['feeds.builder.role_blocked_banner']())).toBeInTheDocument();
  });

  it('stops adding roles and offers a retry when the list cannot be read again', async () => {
    const view = renderBuilder({ mode: 'edit', feed: feedWith(roleClause([DESIGN])) });
    await ready();
    schema.mockResolvedValue(makeApiResponse(500, errorBody()));
    await act(() => view.client.refetchQueries({ queryKey: ['feeds', 'schema'] }));

    expect(await screen.findByText(m['feeds.roles.load_error']())).toBeInTheDocument();
    expect(roleSelect()).toBeDisabled();
    expect(button(m['feeds.builder.preview']())).toBeDisabled();

    serveRoles();
    await act(async () => fireEvent.click(button(m['common.retry']())));
    await waitFor(() => expect(button(m['feeds.builder.preview']())).toBeEnabled());
  });
});

describe('feed list filter at narrow widths', () => {
  it('swaps the tabs for a select below the small breakpoint', () => {
    render(<FeedScopeFilter value="all" onChange={() => {}} />);

    expect(screen.getByRole('tablist').closest('.hidden.sm\\:flex')).not.toBeNull();
    expect(screen.getByRole('combobox', { name: m['feeds.list.filter_label']() }).closest('.sm\\:hidden')).not.toBeNull();
  });
});

describe('FeedBuilder keyword condition', () => {
  const withText = (doc: Record<string, unknown>) =>
    makeApiResponse(200, {
      ...makeFeedSchemaResponse(),
      conditions: makeFeedSchemaResponse().conditions.map((c) => (c.field === 'text' ? { field: 'text', ...doc } : c)),
    });
  const usable = () => withText({ available: true, indexLagMs: 10_000 });
  const stale = () => withText({ available: false, unavailableReason: 'server', unavailableCode: 'rebuild-required' });
  const keywordInput = () => screen.getByRole('textbox', { name: m['feeds.builder.keyword_label']() });
  const keywordFeed = () => makeFeed({ definition: makeFeedResponseDefinition({ match: [{ field: 'text', query: 'release' }] }), visibility: 'workspace' });
  const refusal = (code: string) => ({
    error: { code: 'VALIDATION_ERROR', message: 'x', keywordUnavailableCode: code, details: { fieldErrors: { definition: ['definition.match.1.field: x'] } } },
  });
  const addKeyword = () => addCondition(m['feeds.builder.add_keyword']());

  it('saves from the button only, never from Enter in a field', async () => {
    schema.mockResolvedValue(usable());
    renderBuilder();
    await ready();
    fillValid();
    await addKeyword();
    type(keywordInput(), 'release');

    for (const field of [nameInput(), pathInput(), keywordInput()]) await pressEnter(field);
    expect(create).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();

    await save();
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('adds one keyword to the conditions, not to the exclusions, previews it and tells of the lag', async () => {
    schema.mockResolvedValue(usable());
    renderBuilder();
    await ready();
    fillValid();
    await addKeyword();
    type(keywordInput(), 'release');

    expect(screen.getByText(m['feeds.view.keyword_lag']({ seconds: 10 }))).toBeInTheDocument();
    let menu = await openMenu();
    expect(within(menu).getByRole('menuitem', { name: new RegExp(m['feeds.builder.add_keyword']()) })).toHaveAttribute('aria-disabled', 'true');
    fireEvent.keyDown(menu, { key: 'Escape' });
    menu = await openMenu(m['feeds.builder.exclude_add']());
    expect(within(menu).queryByRole('menuitem', { name: new RegExp(m['feeds.builder.add_keyword']()) })).not.toBeInTheDocument();
    fireEvent.keyDown(menu, { key: 'Escape' });

    await act(async () => fireEvent.click(button(m['feeds.builder.preview']())));
    expect(preview.mock.lastCall?.[0].json.definition.match[1]).toEqual({ field: 'text', query: 'release' });
  });

  it('words a refused save by the code of the response, over a schema that said it was usable', async () => {
    schema.mockResolvedValue(usable());
    create.mockResolvedValue(makeApiResponse(400, refusal('rebuild-required')));
    renderBuilder();
    await ready();
    fillValid();
    await addKeyword();
    type(keywordInput(), 'release');
    await save();

    expect(await screen.findAllByText(m['feeds.view.keyword_unavailable_rebuild_required']())).not.toHaveLength(0);
    expect(schema).toHaveBeenCalledTimes(2);
  });

  it('says to contact an administrator when the search engine is down on save', async () => {
    schema.mockResolvedValue(usable());
    create.mockResolvedValue(makeApiResponse(503, { error: { code: 'SERVICE_UNAVAILABLE', keywordUnavailableCode: 'unreachable' } }));
    renderBuilder();
    await ready();
    fillValid();
    await addKeyword();
    type(keywordInput(), 'release');
    await save();

    expect(await screen.findByText(m['feeds.view.keyword_error']())).toBeInTheDocument();
  });

  it('saves the name and who can see it while the keyword cannot be evaluated, until the keyword is removed', async () => {
    schema.mockResolvedValue(stale());
    renderBuilder({ mode: 'edit', feed: keywordFeed() });
    await ready();

    expect(keywordInput()).toBeDisabled();
    expect(screen.getByText(m['feeds.view.keyword_unavailable_rebuild_required']())).toBeInTheDocument();
    expect(screen.getByText(m['feeds.builder.keyword_blocked_banner']())).toBeInTheDocument();
    expect(button(m['feeds.builder.preview']())).toBeDisabled();
    fireEvent.click(screen.getByRole('radio', { name: m['feeds.builder.visibility_private']() }));
    await save();
    expect(patch.mock.lastCall?.[0].json).toEqual({ visibility: 'private' });
    expect(preview).not.toHaveBeenCalled();
  });

  it('saves the other conditions once the unusable keyword is removed', async () => {
    schema.mockResolvedValue(stale());
    const feed = makeFeed({
      definition: makeFeedResponseDefinition({
        match: [
          { field: 'path', op: 'prefix', values: ['/projects'] },
          { field: 'text', query: 'release' },
        ],
      }),
    });
    renderBuilder({ mode: 'edit', feed });
    await ready();
    fireEvent.click(screen.getAllByRole('button', { name: m['feeds.builder.remove_condition']() })[1]);
    await save();

    expect(patch.mock.lastCall?.[0].json.definition.match).toEqual([{ field: 'path', op: 'prefix', values: ['/projects'] }]);
  });
});
