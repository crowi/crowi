import type { Feed } from '@crowi/api-contract';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Suspense } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makePage } from '@/lib/test-utils/factories';
import {
  DELETED_FEED_USER,
  FEED_ROLES,
  LONG_FEED_NAME,
  LONG_FEED_PATH,
  makeFeed,
  makeFeedPage,
  makeFeedResponseDefinition,
  makeFeedSchemaResponse,
  makeRoleSchemaResponse,
} from '@/lib/test-utils/feed-factories';
import { makeApiResponse, nextLinkMockModule } from '@/lib/test-utils/mocks';

const { schema, list, get, create, patch, preview, autocomplete, users, push, info, useAuth } = vi.hoisted(() => ({
  schema: vi.fn(),
  list: vi.fn(),
  get: vi.fn(),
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
    feeds: { $get: list, $post: create, schema: { $get: schema }, preview: { $post: preview }, ':id': { $get: get, $patch: patch } },
    pages: { autocomplete: { $get: autocomplete } },
    users: { $get: users },
  },
}));
vi.mock('@/lib/use-auth', () => ({ useAuth }));
vi.mock('@/lib/notify', () => ({ notify: { info } }));
vi.mock('@/lib/use-app-info', () => ({ useAppInfo: () => ({ data: undefined }) }));
vi.mock('next/link', () => nextLinkMockModule());
vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }));

import * as m from '@paraglide/messages.js';
import EditFeedPage from '@/app/(auth)/%5Ffeeds/[id]/edit/page';
import { feedKeys } from '@/lib/use-feeds';
import { FeedBuilder, type FeedBuilderProps } from './feed-builder';
import { FeedScopeFilter } from './feed-scope-filter';

const errorBody = (details: Record<string, unknown> = {}) => ({ error: { code: 'VALIDATION_ERROR', message: 'English server text', details } });

const conflictResponse = (feed: Feed) => makeApiResponse(409, { error: { code: 'FEED_VERSION_CONFLICT', message: 'x', details: { feed } } });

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

const ready = () => screen.findByRole('textbox', { name: m['feeds.builder.name']() });
const button = (name: string) => screen.getByRole('button', { name });
const queryButton = (name: string) => screen.queryByRole('button', { name });
const nameInput = () => screen.getByLabelText(m['feeds.builder.name']());
const pathInput = () => screen.getByRole('textbox', { name: m['feeds.builder.path_value']() });
const pathChip = (path: string) => screen.getByRole('button', { name: m['feeds.builder.path_edit']({ path }) });
/** Opens a saved path for editing; a path shows as a chip until then. */
const editPath = (path: string) => {
  fireEvent.click(pathChip(path));
  return pathInput();
};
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
const bar = (label: string = m['feeds.builder.add_condition']()) => screen.getByRole('group', { name: label });
const addButton = (item: string, label?: string) => within(bar(label)).getByRole('button', { name: item });
const addCondition = async (item: string, label?: string) => {
  if (label !== m['feeds.builder.exclude_add']()) {
    await act(async () => fireEvent.click(addButton(item, label)));
    return;
  }
  const rows = removeButtons().length;
  fireEvent.keyDown(addButton(label, label), { key: 'Enter' });
  await act(async () => fireEvent.click(screen.getByRole('menuitem', { name: item })));
  // The row is added a task after the menu has left the DOM, so the menu being gone is not enough.
  await waitFor(() => expect(removeButtons()).toHaveLength(rows + 1));
};
const openAuthorPanel = (index = 0) => fireEvent.click(screen.getAllByRole('button', { name: m['feeds.builder.people_roles_add']() })[index]);
const tick = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
/** Makes the edit under fake timers, so that the wait of the automatic preview it starts can be run out. */
const autoPreview = async (edit: () => unknown) => {
  vi.useFakeTimers();
  await act(async () => void (await edit()));
  await tick(1200);
  vi.useRealTimers();
};
const removeButton = (field: 'add_path' | 'add_author' | 'add_depth' | 'add_keyword' | 'conditions') =>
  screen.getByRole('button', { name: m['feeds.builder.remove_condition_named']({ name: m[`feeds.builder.${field}`]() }) });
const removeButtons = () => [...document.querySelectorAll<HTMLButtonElement>('[data-remove-condition]')];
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

  it('offers what can still be added, leaving out what the server cannot evaluate', async () => {
    schema.mockResolvedValue(
      makeApiResponse(200, {
        ...makeFeedSchemaResponse(),
        conditions: makeFeedSchemaResponse().conditions.map((c) => (c.field === 'depth' ? { ...c, available: false, unavailableReason: 'off' } : c)),
      }),
    );
    renderBuilder();
    await ready();

    expect(
      within(bar())
        .getAllByRole('button')
        .map((item) => item.textContent),
    ).toEqual(
      (['add_keyword', 'add_author', 'add_last_updater', 'add_updated_within', 'add_created', 'add_updated', 'add_type'] as const).map((key) =>
        m[`feeds.builder.${key}`](),
      ),
    );
  });

  it('stops every add button at the limit and says so', async () => {
    schema.mockResolvedValue(makeApiResponse(200, makeFeedSchemaResponse({ limits: { ...makeFeedSchemaResponse().limits, maxConditions: 2 } })));
    renderBuilder();
    await ready();
    await addCondition(m['feeds.builder.add_depth']());

    for (const button of within(bar()).getAllByRole('button')) expect(button).toBeDisabled();
    expect(within(bar()).getByText(m['feeds.builder.condition_too_many']({ max: 2 }))).toBeInTheDocument();
  });

  it('moves focus to the new condition, then back to the previous one or the bar, and announces both', async () => {
    renderBuilder();
    await ready();
    await addCondition(m['feeds.builder.add_depth']());

    await waitFor(() => expect(screen.getByLabelText(m['feeds.builder.depth_min']())).toHaveFocus());
    expect(screen.getByText(m['feeds.builder.condition_added']())).toBeInTheDocument();

    fireEvent.click(removeButton('add_depth'));
    expect(removeButton('add_path')).toHaveFocus();
    expect(screen.getByText(m['feeds.builder.condition_removed']())).toBeInTheDocument();

    fireEvent.click(removeButton('add_path'));
    expect(within(bar()).getAllByRole('button')[0]).toHaveFocus();
  });

  it('keeps the focus in its own row when the last removable value or role leaves no other control', async () => {
    Element.prototype.scrollIntoView = vi.fn();
    schema.mockResolvedValue(makeApiResponse(200, makeFeedSchemaResponse({ limits: { ...makeFeedSchemaResponse().limits, maxValuesPerCondition: 1 } })));
    const match = [
      { field: 'path', op: 'prefix', values: ['/projects'] },
      { field: 'author', roles: [{ id: FEED_ROLES[0].id, name: FEED_ROLES[0].name }] },
    ] as Feed['definition']['match'];
    renderBuilder({ mode: 'edit', feed: makeFeed({ definition: makeFeedResponseDefinition({ match }) }) });
    await ready();

    fireEvent.click(button(m['feeds.roles.remove']({ name: m['feeds.roles.hidden']() })));

    expect(screen.getByRole('button', { name: m['feeds.builder.people_roles_add']() })).toHaveFocus();
  });

  it('adds an exclusion from the menu and moves the focus into its row', async () => {
    renderBuilder();
    await ready();
    await addCondition(m['feeds.builder.add_author'](), m['feeds.builder.exclude_add']());

    await waitFor(() => expect(screen.getByRole('button', { name: m['feeds.builder.people_roles_add']() })).toHaveFocus());
  });

  it('moves the focus to the add button of a new person row, and there on a row error', async () => {
    renderBuilder();
    await ready();
    fillValid();
    await addCondition(m['feeds.builder.add_author']());
    const add = screen.getByRole('button', { name: m['feeds.builder.people_roles_add']() });
    await waitFor(() => expect(add).toHaveFocus());

    nameInput().focus();
    await save();

    expect(create).not.toHaveBeenCalled();
    await waitFor(() => expect(add).toHaveFocus());
    expect(add).toHaveAttribute('data-error-focus');
  });

  it('saves a path that is still being typed', async () => {
    renderBuilder();
    await ready();
    fillValid();
    fireEvent.click(button(m['feeds.builder.path_add']()));
    type(pathInput(), '/projects');
    await save();

    expect(create.mock.lastCall?.[0].json.definition.match[0].values).toEqual(['/user', '/projects']);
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
  const [DESIGN] = FEED_ROLES;
  const radio = (name: 'private' | 'restricted' | 'workspace') => screen.getByRole('radio', { name: m[`feeds.builder.visibility_${name}`]() });

  it('says what sharing means in one line below the choices, and nothing under private', async () => {
    renderBuilder();
    await ready();

    expect(radio('private')).not.toHaveAttribute('aria-describedby');
    expect(screen.queryByText(m['feeds.builder.disclosure']())).toBeNull();

    fireEvent.click(radio('workspace'));
    const help = document.getElementById(radio('workspace').getAttribute('aria-describedby') ?? '');
    expect(help).toHaveTextContent(m['feeds.builder.disclosure']());
    expect(screen.queryByRole('note')).not.toBeInTheDocument();
    expect(document.body.textContent).not.toContain('server disclosure');
  });

  it('adds what concerns roles only while sharing a feed that names one', async () => {
    Element.prototype.scrollIntoView = vi.fn();
    schema.mockResolvedValue(makeApiResponse(200, makeRoleSchemaResponse()));
    const match = [...makeFeedResponseDefinition().match, { field: 'author', roles: [{ id: DESIGN.id, name: DESIGN.name }] }] as Feed['definition']['match'];
    renderBuilder({ mode: 'edit', feed: makeFeed({ visibility: 'private', definition: makeFeedResponseDefinition({ match }) }) });
    await ready();
    expect(screen.queryByRole('note')).not.toBeInTheDocument();

    fireEvent.click(radio('workspace'));
    const note = screen.getByRole('note');
    expect(note).toHaveTextContent(m['feeds.builder.disclosure_roles']());
    expect(radio('workspace').getAttribute('aria-describedby')).toContain(note.id);

    fireEvent.click(radio('private'));
    expect(screen.queryByRole('note')).not.toBeInTheDocument();
    fireEvent.click(radio('workspace'));
    fireEvent.click(button(m['feeds.roles.remove']({ name: DESIGN.name })));
    expect(screen.queryByRole('note')).not.toBeInTheDocument();
  });
});

describe('FeedBuilder layout', () => {
  it('orders the sections and links back to the feed or the list', async () => {
    renderBuilder({ mode: 'edit', feed: makeFeed() });
    await ready();

    expect(screen.getByRole('link', { name: m['feeds.builder.back_to_feed']({ name: 'Daily reports' }) })).toHaveAttribute('href', '/_feeds/feed-1');
    expect(screen.getByRole('link', { name: m['feeds.builder.ai_setup_link']() })).toHaveAttribute('href', '/me');
    const text = document.body.textContent ?? '';
    const order = [
      m['feeds.builder.ai_title'](),
      m['feeds.builder.name'](),
      m['feeds.builder.match_heading'](),
      m['feeds.builder.exclude_heading'](),
      m['feeds.builder.visibility'](),
      m['feeds.builder.preview_heading'](),
      m['feeds.builder.cancel'](),
    ].map((part) => text.indexOf(part));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(order[0]).toBeGreaterThan(-1);
    expect(screen.getByRole('group', { name: m['feeds.builder.exclude_add']() })).toBeVisible();
    expect(document.querySelector('details')).toBeNull();
  });

  it('links a new feed back to the list', async () => {
    renderBuilder();
    await ready();

    expect(screen.getByRole('link', { name: m['feeds.builder.back_to_list']() })).toHaveAttribute('href', '/_feeds');
  });
});

describe('FeedBuilder preview', () => {
  const start = async () => {
    renderBuilder();
    await ready();
    vi.useFakeTimers();
  };

  it('requests 1.2s after the last edit, only for a valid definition, with no button to ask', async () => {
    await start();
    await tick(2000);
    expect(preview).not.toHaveBeenCalled();
    expect(queryButton(m['feeds.builder.preview_heading']())).not.toBeInTheDocument();

    type(pathInput(), '/a');
    await tick(1000);
    type(pathInput(), '/ab');
    await tick(1199);
    expect(preview).not.toHaveBeenCalled();
    await tick(1);

    expect(preview).toHaveBeenCalledTimes(1);
    expect(preview.mock.lastCall?.[0].json).toMatchObject({ limit: 4, definition: { match: [{ values: ['/ab'] }] } });
    expect(create).not.toHaveBeenCalled();
    expect(patch).not.toHaveBeenCalled();

    type(pathInput(), '');
    await tick(5000);
    expect(preview).toHaveBeenCalledTimes(1);
    expect(screen.queryByTitle('/docs/1')).not.toBeInTheDocument();
  });

  it('keeps to one request per pause and one per two seconds through a run of edits', async () => {
    await start();
    for (let i = 1; i <= 20; i += 1) {
      type(pathInput(), `/a${i}`);
      await tick(100);
    }
    expect(preview).not.toHaveBeenCalled();
    await tick(1200);
    expect(preview).toHaveBeenCalledTimes(1);

    type(pathInput(), '/b');
    await tick(1200);
    expect(preview).toHaveBeenCalledTimes(1);
    await tick(800);
    expect(preview).toHaveBeenCalledTimes(2);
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

    const described = bar().getAttribute('aria-describedby') ?? '';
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

    expect(patch.mock.lastCall?.[0]).toEqual({ param: { id: 'feed-1' }, json: { description: null, version: 0 } });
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
    expect(pathChip('/<b>x</b>')).toHaveTextContent('/<b>x</b>');
    for (const element of [nameInput(), screen.getByLabelText(m['feeds.builder.description']()), editPath('/<b>x</b>')]) {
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
    await autoPreview(fillValid);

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
    await autoPreview(fillValid);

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
    expect(addButton(m['feeds.builder.add_depth']())).toBeDisabled();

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
    for (const control of [radio, bar()]) {
      const described = control.getAttribute('aria-describedby')?.split(' ') ?? [];
      expect(described.some((id) => document.getElementById(id)?.classList.contains('text-destructive'))).toBe(true);
    }
  });
});

describe('FeedBuilder account switch', () => {
  it('drops the draft and the preview of the previous account', async () => {
    const view = renderBuilder();
    await ready();
    await autoPreview(fillValid);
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

  const deletedFeed = () => makeFeed({ definition: makeFeedResponseDefinition({ match: [author([DELETED_FEED_USER])] }) });

  it('saves only the details while a deleted person is named and the conditions are as saved', async () => {
    renderBuilder({ mode: 'edit', feed: deletedFeed() });
    await ready();

    expect(screen.getByText(m['feeds.builder.deleted_user_banner']())).toBeInTheDocument();
    expect(screen.getByText(m['feeds.builder.deleted_user_details_only']())).toBeInTheDocument();
    expect(screen.queryByText(m['feeds.builder.locked_blocked_banner']())).not.toBeInTheDocument();
    expect(saveButton()).toHaveTextContent(m['feeds.builder.save_details']());

    type(nameInput(), 'Renamed');
    await save();

    expect(patch.mock.lastCall?.[0].json).toEqual({ name: 'Renamed', version: 0 });
  });

  it.each([
    ['with', true],
    ['without', false],
  ])('sends nothing once the conditions changed, %s a new name', async (_label, rename) => {
    renderBuilder({ mode: 'edit', feed: deletedFeed() });
    await ready();
    if (rename) type(nameInput(), 'Renamed');
    await addCondition(m['feeds.builder.add_depth']());
    await autoPreview(() => type(screen.getByLabelText(m['feeds.builder.depth_min']()), '2'));
    expect(preview).not.toHaveBeenCalled();
    expect(saveButton()).toHaveTextContent(m['feeds.builder.save']());
    expect(saveButton()).not.toHaveTextContent(m['feeds.builder.save_details']());
    expect(saveButton()).toBeEnabled();

    await save();

    expect(patch).not.toHaveBeenCalled();
    const message = screen.getByText(m['feeds.builder.conditions_not_saveable']());
    expect(message).toHaveAttribute('role', 'alert');
    const flagged = document.querySelectorAll('[data-condition-blocked]');
    expect(flagged).toHaveLength(1);
    expect(flagged[0]).toHaveAttribute('aria-describedby', message.id);
    expect(removeButton('add_author')).toHaveAttribute('aria-describedby', message.id);
    expect(removeButton('add_author')).toHaveFocus();

    fireEvent.click(removeButton('add_author'));
    expect(screen.queryByText(m['feeds.builder.conditions_not_saveable']())).not.toBeInTheDocument();
    expect(document.querySelector('[data-condition-blocked]')).toBeNull();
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

    await autoPreview(() => fireEvent.click(removeButtons()[1]));
    expect(screen.queryByText(m['feeds.builder.locked_blocked_banner']())).not.toBeInTheDocument();
    expect(preview).toHaveBeenCalledTimes(1);
  });

  it('cannot edit or preview a definition from a newer version', async () => {
    renderBuilder({ mode: 'edit', feed: makeFeed({ definition: { ...makeFeedResponseDefinition(), schemaVersion: 2 } as unknown as Feed['definition'] }) });
    await screen.findByText(m['feeds.builder.locked_definition']());
    vi.useFakeTimers();
    await act(async () => void (await vi.advanceTimersByTimeAsync(3000)));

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
  const pickRole = async (name: string, row = 0) => {
    openAuthorPanel(row);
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
    fireEvent.click(removeButton('add_path'));
    await addCondition(m['feeds.builder.add_author']());
    await pickRole(DESIGN.name);
    await pickRole(PLATFORM.name);
    await addCondition(m['feeds.builder.add_author'](), m['feeds.builder.exclude_add']());
    openAuthorPanel(1);
    fireEvent.keyDown(roleSelect(), { key: 'Enter' });
    const option = screen.getByRole('option', { name: PLATFORM.name });
    await autoPreview(() => fireEvent.keyDown(option, { key: 'Enter' }));
    const definition = {
      match: [{ field: 'author', roles: [DESIGN.name, PLATFORM.name], expectedRoleIds: [DESIGN.id, PLATFORM.id] }],
      exclude: [{ field: 'author', roles: [PLATFORM.name], expectedRoleIds: [PLATFORM.id] }],
    };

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

    expect(patch.mock.lastCall?.[0].json).toEqual({ description: 'new text', version: 0 });
  });

  it('blocks a hidden role in an editable row until its chip is removed', async () => {
    renderBuilder({ mode: 'edit', feed: feedWith(roleClause([{ hidden: true }, DESIGN])) });
    await ready();

    expect(screen.getByText(m['feeds.builder.role_blocked_banner']())).toBeInTheDocument();
    expect(screen.queryByText(m['feeds.builder.locked_blocked_banner']())).not.toBeInTheDocument();
    expect(saveButton()).toHaveTextContent(m['feeds.builder.save_details']());
    fireEvent.click(removeRole(m['feeds.roles.hidden']()));
    expect(screen.queryByText(m['feeds.builder.role_blocked_banner']())).not.toBeInTheDocument();
    expect(saveButton()).toHaveTextContent(m['feeds.builder.save']());
    await save();
    expect(patch.mock.lastCall?.[0].json.definition.match[0].roles).toEqual([DESIGN.name]);
  });

  it('saves only the details while a role is hidden', async () => {
    renderBuilder({ mode: 'edit', feed: feedWith(roleClause([{ hidden: true }])) });
    await ready();
    type(nameInput(), 'Renamed');
    await save();

    expect(patch.mock.lastCall?.[0].json).toEqual({ name: 'Renamed', version: 0 });
  });

  it('saves a path-only definition after the last role condition is removed', async () => {
    renderBuilder({ mode: 'edit', feed: feedWith(...makeFeedResponseDefinition().match, roleClause([DESIGN])) });
    await ready();
    fireEvent.click(removeButtons()[1]);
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
    openAuthorPanel();
    expect(roleSelect()).toBeDisabled();

    preview.mockClear();
    serveRoles();
    await autoPreview(() => fireEvent.click(button(m['common.retry']())));
    expect(preview).toHaveBeenCalled();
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
    for (const element of document.querySelectorAll('form button')) expect(element).toHaveAttribute('type', 'button');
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
    await autoPreview(() => type(keywordInput(), 'release'));

    expect(screen.getByText(m['feeds.view.keyword_lag']({ seconds: 10 }))).toBeInTheDocument();
    expect(within(bar()).queryByRole('button', { name: m['feeds.builder.add_keyword']() })).not.toBeInTheDocument();
    expect(within(bar(m['feeds.builder.exclude_add']())).queryByRole('button', { name: m['feeds.builder.add_keyword']() })).not.toBeInTheDocument();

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
    fireEvent.click(screen.getByRole('radio', { name: m['feeds.builder.visibility_private']() }));
    await save();
    expect(patch.mock.lastCall?.[0].json).toEqual({ visibility: 'private', version: 0 });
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
    fireEvent.click(removeButton('add_keyword'));
    await save();

    expect(patch.mock.lastCall?.[0].json.definition.match).toEqual([{ field: 'path', op: 'prefix', values: ['/projects'] }]);
  });
});

const dialog = () => screen.queryByRole('alertdialog');
const cancelLink = () => screen.getByRole('link', { name: m['feeds.builder.cancel'](), hidden: true });
/** True when the click was left to the link. */
const follow = (link: HTMLElement) => fireEvent.click(link);
const dialogButton = (action: 'keep_editing' | 'discard' | 'save') => screen.getByRole('button', { name: m[`edit.unsaved_action_${action}`]() });
const saveFromDialog = async () => {
  follow(cancelLink());
  await act(async () => fireEvent.click(dialogButton('save')));
};

describe('FeedBuilder leaving with changes', () => {
  const edit = async (feed: Feed = makeFeed()) => {
    const view = renderBuilder({ mode: 'edit', feed });
    await ready();
    return view;
  };

  it('asks on cancel and on a preview row, and goes there on discard', async () => {
    await edit();
    type(nameInput(), 'Draft');
    const path = editPath('/projects');
    await autoPreview(() => type(path, '/docs'));

    expect(follow(screen.getByTitle('/docs/1').closest('a') as HTMLElement)).toBe(false);
    expect(dialog()).not.toBeNull();
    fireEvent.click(dialogButton('keep_editing'));
    await waitFor(() => expect(dialog()).toBeNull());

    expect(follow(cancelLink())).toBe(false);
    fireEvent.click(dialogButton('discard'));
    expect(push).toHaveBeenCalledExactlyOnceWith('/_feeds/feed-1');
  });

  it.each<[string, () => void]>([
    ['the name', () => type(nameInput(), '')],
    ['a condition that cannot be saved', () => type(editPath('/projects'), '')],
  ])('asks when %s was changed into something that cannot be saved', async (_label, change) => {
    await edit();
    change();

    expect(follow(cancelLink())).toBe(false);
  });

  it('asks on a new feed once something is typed', async () => {
    renderBuilder();
    await ready();
    expect(follow(cancelLink())).toBe(true);

    type(screen.getByLabelText(m['feeds.builder.description']()), '   ');
    expect(follow(cancelLink())).toBe(true);
    type(pathInput(), '/a');
    expect(follow(cancelLink())).toBe(false);
  });

  it('does not count blank descriptions or a padded period as changes', async () => {
    const match = [{ field: 'updatedAt', after: { within: '1d' } }] as Feed['definition']['match'];
    await edit(makeFeed({ description: '  ', definition: makeFeedResponseDefinition({ match }) }));

    type(screen.getByLabelText(m['feeds.builder.description']()), '');
    type(screen.getByLabelText(m['feeds.builder.time_number']()), '01');

    expect(follow(cancelLink())).toBe(true);
  });

  it('saves from the dialog and goes to the feed, not to where the link led', async () => {
    renderBuilder();
    await ready();
    fillValid();

    follow(screen.getByRole('link', { name: m['feeds.builder.ai_setup_link']() }));
    await act(async () => fireEvent.click(dialogButton('save')));

    await waitFor(() => expect(push).toHaveBeenCalledExactlyOnceWith('/_feeds/feed-new'));
    expect(follow(cancelLink())).toBe(true);
  });

  it('cannot choose while a save is in flight', async () => {
    create.mockReturnValue(new Promise(() => {}));
    renderBuilder();
    await ready();
    fillValid();
    await save();

    follow(cancelLink());

    for (const action of ['keep_editing', 'discard', 'save'] as const) expect(dialogButton(action)).toBeDisabled();
  });

  it.each([400, 403, 503])('stays with the draft when the save from the dialog answers %i', async (status) => {
    patch.mockResolvedValue(makeApiResponse(status, errorBody({ fieldErrors: { name: ['name: no'] } })));
    await edit();
    type(nameInput(), 'Draft');

    await saveFromDialog();

    const text = { 400: m['feeds.validation.name']({ max: 100 }), 403: m['feeds.builder.forbidden'](), 503: m['feeds.view.timeout']() }[status];
    expect(await screen.findAllByText(text as string)).not.toHaveLength(0);
    expect(nameInput()).toHaveValue('Draft');
    expect(push).not.toHaveBeenCalled();
    if (status === 400) await waitFor(() => expect(nameInput()).toHaveFocus());
    else expect(nameInput()).not.toHaveFocus();
  });

  it('sends nothing invalid and focuses the first invalid field, not the link', async () => {
    await edit();
    type(nameInput(), '');

    await saveFromDialog();

    expect(patch).not.toHaveBeenCalled();
    await waitFor(() => expect(dialog()).toBeNull());
    await waitFor(() => expect(nameInput()).toHaveFocus());
  });

  it('leads from the dialog to the condition to remove, and can still discard', async () => {
    const match = [{ field: 'author', users: [DELETED_FEED_USER] }] as Feed['definition']['match'];
    await edit(makeFeed({ definition: makeFeedResponseDefinition({ match }) }));
    await addCondition(m['feeds.builder.add_depth']());

    await saveFromDialog();

    expect(patch).not.toHaveBeenCalled();
    await waitFor(() => expect(removeButton('add_author')).toHaveFocus());
    follow(cancelLink());
    fireEvent.click(dialogButton('discard'));
    expect(push).toHaveBeenCalledExactlyOnceWith('/_feeds/feed-1');
  });
});

describe('FeedBuilder feed read again', () => {
  const changed = () => makeFeed({ name: 'Changed elsewhere', version: 1, updatedAt: '2026-06-01T00:00:00.000Z' });
  const notice = () => screen.queryByText(m['feeds.builder.updated_notice']());

  it('takes the new copy while there is no draft', async () => {
    const { rerender } = renderBuilder({ mode: 'edit', feed: makeFeed() });
    await ready();

    rerender({ mode: 'edit', feed: changed() });

    expect(nameInput()).toHaveValue('Changed elsewhere');
    expect(notice()).not.toBeInTheDocument();
    expect(saveButton()).toBeDisabled();
    expect(info).toHaveBeenCalledExactlyOnceWith(m['feeds.sync.applied']());
    expect(screen.getByText(m['feeds.sync.applied']())).toBeInTheDocument();
  });

  it('keeps the draft, tells, and replaces it on request', async () => {
    const { rerender } = renderBuilder({ mode: 'edit', feed: makeFeed() });
    await ready();
    type(nameInput(), 'My draft');

    rerender({ mode: 'edit', feed: changed() });
    expect(nameInput()).toHaveValue('My draft');
    expect(notice()).toBeInTheDocument();

    fireEvent.click(button(m['feeds.builder.updated_load']()));
    expect(nameInput()).toHaveValue('Changed elsewhere');
    expect(nameInput()).toHaveFocus();
    expect(notice()).not.toBeInTheDocument();
    expect(follow(cancelLink())).toBe(true);
  });

  it('tells also when the draft cannot be saved', async () => {
    const match = [{ field: 'author', users: [DELETED_FEED_USER] }] as Feed['definition']['match'];
    const feed = makeFeed({ definition: makeFeedResponseDefinition({ match }) });
    const { rerender } = renderBuilder({ mode: 'edit', feed });
    await ready();
    await addCondition(m['feeds.builder.add_depth']());

    rerender({ mode: 'edit', feed: { ...feed, version: 1, name: 'Changed elsewhere' } });

    expect(notice()).toBeInTheDocument();
    expect(nameInput()).toHaveValue('Daily reports');
  });

  it('ignores a copy whose version did not rise', async () => {
    const { rerender } = renderBuilder({ mode: 'edit', feed: makeFeed({ version: 2 }) });
    await ready();

    rerender({ mode: 'edit', feed: makeFeed({ version: 2, name: 'Same version' }) });
    rerender({ mode: 'edit', feed: makeFeed({ version: 1, name: 'Cached' }) });

    expect(nameInput()).toHaveValue('Daily reports');
    expect(info).not.toHaveBeenCalled();
  });

  it('keeps the preview rows when only the name changed elsewhere', async () => {
    const { rerender } = renderBuilder({ mode: 'edit', feed: makeFeed() });
    await ready();
    const path = editPath('/projects');
    type(path, '/docs');
    await autoPreview(() => type(path, '/projects'));
    expect(screen.getByTitle('/docs/1')).toBeInTheDocument();

    rerender({ mode: 'edit', feed: changed() });

    expect(screen.getByTitle('/docs/1')).toBeInTheDocument();
    expect(saveButton()).toBeDisabled();
  });

  it('ignores a copy while saving and after the save', async () => {
    let answer: (value: unknown) => void = () => {};
    patch.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const { rerender } = renderBuilder({ mode: 'edit', feed: makeFeed() });
    await ready();
    type(nameInput(), 'My draft');
    await save();

    rerender({ mode: 'edit', feed: changed() });
    expect(notice()).not.toBeInTheDocument();
    expect(nameInput()).toHaveValue('My draft');

    await act(async () => answer(makeApiResponse(200, { feed: makeFeed() })));
    expect(notice()).not.toBeInTheDocument();
    expect(nameInput()).toHaveValue('My draft');
    expect(info).not.toHaveBeenCalledWith(m['feeds.sync.applied']());
  });

  it('tells once a save that failed is no longer in flight', async () => {
    let answer: (value: unknown) => void = () => {};
    patch.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const { rerender } = renderBuilder({ mode: 'edit', feed: makeFeed() });
    await ready();
    type(nameInput(), 'My draft');
    await save();
    rerender({ mode: 'edit', feed: changed() });

    await act(async () => answer(conflictResponse(changed())));
    fireEvent.click(await screen.findByRole('button', { name: m['feeds.sync.keep_editing']() }));

    expect(notice()).toBeInTheDocument();
    expect(nameInput()).toHaveValue('My draft');
  });
});

describe('FeedBuilder save conflict', () => {
  const theirs = () =>
    makeFeed({
      version: 3,
      name: 'Their name',
      description: 'Their description',
      definition: makeFeedResponseDefinition({ match: [{ field: 'path', op: 'prefix', values: ['/theirs'] }] }),
    });
  const choose = (key: 'keep_editing' | 'load' | 'overwrite') =>
    act(async () => fireEvent.click(screen.getByRole('button', { name: m[`feeds.sync.${key}`]() })));
  const conflicted = async () => {
    patch.mockResolvedValueOnce(conflictResponse(theirs()));
    renderBuilder({ mode: 'edit', feed: makeFeed({ version: 2 }) });
    await ready();
    type(nameInput(), 'My draft');
    await save();
    await screen.findByRole('alertdialog');
  };

  it('asks instead of overwriting, then sends everything the form shows over the newer version', async () => {
    await conflicted();
    expect(patch.mock.lastCall?.[0].json).toEqual({ name: 'My draft', version: 2 });

    await choose('overwrite');

    expect(patch.mock.lastCall?.[0].json).toEqual({
      name: 'My draft',
      description: 'Reports of the team',
      visibility: 'private',
      definition: { schemaVersion: 1, match: [{ field: 'path', op: 'prefix', values: ['/projects'] }], sort: { by: 'updatedAt', dir: 'desc' } },
      version: 3,
    });
    await waitFor(() => expect(push).toHaveBeenCalledWith('/_feeds/feed-1'));
  });

  it('loads the newer feed and stays on the screen', async () => {
    await conflicted();

    await choose('load');

    expect(nameInput()).toHaveValue('Their name');
    expect(pathChip('/theirs')).toBeInTheDocument();
    await waitFor(() => expect(nameInput()).toHaveFocus());
    expect(saveButton()).toBeDisabled();
    expect(patch).toHaveBeenCalledTimes(1);
    expect(push).not.toHaveBeenCalled();
  });

  it('keeps the form and its version, so that saving again asks again', async () => {
    await conflicted();

    await choose('keep_editing');
    expect(nameInput()).toHaveValue('My draft');
    patch.mockResolvedValueOnce(conflictResponse(theirs()));
    await save();

    expect(patch.mock.lastCall?.[0].json).toEqual({ name: 'My draft', version: 2 });
    expect(await screen.findByRole('alertdialog')).toBeInTheDocument();
    expect(push).not.toHaveBeenCalled();
  });

  it('asks again when the overwrite is refused too', async () => {
    await conflicted();
    patch.mockResolvedValueOnce(conflictResponse({ ...theirs(), version: 4 }));

    await choose('overwrite');
    expect(await screen.findByRole('alertdialog')).toBeInTheDocument();
    await choose('overwrite');

    expect(patch.mock.lastCall?.[0].json.version).toBe(4);
  });

  it('shows the ordinary save failure for a 409 that carries no feed', async () => {
    patch.mockResolvedValueOnce(makeApiResponse(409, { error: { code: 'FEED_VERSION_CONFLICT', message: 'x' } }));
    renderBuilder({ mode: 'edit', feed: makeFeed({ version: 2 }) });
    await ready();
    type(nameInput(), 'My draft');
    await save();

    expect(await screen.findByText(m['feeds.builder.save_error']())).toBeInTheDocument();
    expect(dialog()).not.toBeInTheDocument();
    expect(nameInput()).toHaveValue('My draft');
    expect(push).not.toHaveBeenCalled();
  });

  it.each(['overwrite', 'load'] as const)('asks the same after a save from the leave dialog, and %s answers it', async (choice) => {
    patch.mockResolvedValueOnce(conflictResponse(theirs()));
    renderBuilder({ mode: 'edit', feed: makeFeed({ version: 2 }) });
    await ready();
    type(nameInput(), 'My draft');
    follow(screen.getByRole('link', { name: m['feeds.builder.ai_setup_link']() }));
    await act(async () => fireEvent.click(dialogButton('save')));
    await screen.findByRole('button', { name: m['feeds.sync.overwrite']() });

    await choose(choice);

    if (choice === 'overwrite') await waitFor(() => expect(push).toHaveBeenCalledExactlyOnceWith('/_feeds/feed-1'));
    else {
      expect(nameInput()).toHaveValue('Their name');
      expect(push).not.toHaveBeenCalled();
    }
  });
});

describe('FeedBuilder draft that cannot be saved', () => {
  it('is not replaced by a newer copy while a deleted person is named', async () => {
    const match = [{ field: 'author', users: [DELETED_FEED_USER] }] as Feed['definition']['match'];
    const feed = makeFeed({ definition: makeFeedResponseDefinition({ match }) });
    const { rerender } = renderBuilder({ mode: 'edit', feed });
    await ready();
    await addCondition(m['feeds.builder.add_depth']());
    type(screen.getByLabelText(m['feeds.builder.depth_min']()), '2');

    rerender({ mode: 'edit', feed: { ...feed, version: 1 } });

    expect(screen.getByLabelText(m['feeds.builder.depth_min']())).toHaveValue('2');
    expect(screen.getByText(m['feeds.builder.updated_notice']())).toBeInTheDocument();
  });
});

describe('FeedBuilder on the edit screen', () => {
  const open = async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      render(
        <QueryClientProvider client={client}>
          <Suspense>
            <EditFeedPage params={Promise.resolve({ id: 'feed-1' })} />
          </Suspense>
        </QueryClientProvider>,
      );
    });
    await ready();
    const reread = () => act(() => client.refetchQueries({ queryKey: feedKeys.detailOf('feed-1') }));
    return { reread };
  };

  beforeEach(() => {
    useAuth.mockReturnValue({ user: { id: 'u1' } });
    get.mockReset().mockResolvedValue(makeApiResponse(200, { feed: makeFeed() }));
  });

  it('shows the new visibility and its note once a newer copy is read', async () => {
    Element.prototype.scrollIntoView = vi.fn();
    schema.mockResolvedValue(makeApiResponse(200, makeRoleSchemaResponse()));
    const match = [{ field: 'author', roles: [{ id: FEED_ROLES[0].id, name: FEED_ROLES[0].name }] }] as Feed['definition']['match'];
    const feed = makeFeed({ definition: makeFeedResponseDefinition({ match }) });
    get.mockResolvedValue(makeApiResponse(200, { feed }));
    const { reread } = await open();
    expect(screen.queryByRole('note')).not.toBeInTheDocument();

    get.mockResolvedValue(makeApiResponse(200, { feed: { ...feed, version: 1, visibility: 'workspace' } }));
    await reread();

    await waitFor(() => expect(screen.getByRole('radio', { name: m['feeds.builder.visibility_workspace']() })).toBeChecked());
    expect(screen.getByRole('note')).toHaveTextContent(m['feeds.builder.disclosure_roles']());
  });

  it('says the feed is gone when reading it again answers 404', async () => {
    const { reread } = await open();

    get.mockResolvedValue(makeApiResponse(404, errorBody()));
    await reread();

    expect(await screen.findByText(m['feeds.view.not_found_body']())).toBeInTheDocument();
  });

  it('says the feed is gone when saving answers 404', async () => {
    patch.mockResolvedValue(makeApiResponse(404, errorBody()));
    await open();
    type(nameInput(), 'My draft');

    await save();

    expect(await screen.findByText(m['feeds.view.not_found_body']())).toBeInTheDocument();
  });
});

describe('FeedBuilder with the worst data', () => {
  it('wraps long text and uses no break-all', async () => {
    const roles = [{ id: FEED_ROLES[0].id, name: 'r'.repeat(100) }];
    schema.mockResolvedValue(makeApiResponse(200, makeRoleSchemaResponse(roles)));
    const match = [
      { field: 'path', op: 'prefix', values: [LONG_FEED_PATH] },
      { field: 'author', roles },
    ] as Feed['definition']['match'];
    preview.mockResolvedValue(makeApiResponse(200, makeFeedPage(1)));
    renderBuilder({ mode: 'edit', feed: makeFeed({ name: LONG_FEED_NAME, description: undefined, definition: makeFeedResponseDefinition({ match }) }) });
    await ready();

    const wrapping = [
      screen.getByRole('link', { name: m['feeds.builder.back_to_feed']({ name: LONG_FEED_NAME }) }).querySelector('span'),
      nameInput(),
      screen.getByText(m['feeds.builder.ai_example']()),
    ];
    for (const element of wrapping) expect(element).toHaveClass('[overflow-wrap:anywhere]');
    expect(screen.getByText(m['feeds.builder.role_chip']({ name: 'r'.repeat(100) }), { selector: 'span' })).toHaveClass('truncate');
    expect(pathChip(LONG_FEED_PATH)).toHaveClass('truncate');
    expect(document.body.innerHTML).not.toContain('break-all');
  });

  const expectNoBreakAll = () => expect(document.body.innerHTML).not.toContain('break-all');

  it('keeps the add bar wrapping with no condition left', async () => {
    renderBuilder();
    await ready();
    fireEvent.click(removeButton('add_path'));

    expect(removeButtons()).toHaveLength(0);
    expect(addButton(m['feeds.builder.add_path']()).parentElement).toHaveClass('flex-wrap');
    expect(addButton(m['feeds.builder.add_path']())).toHaveClass('whitespace-normal', '[overflow-wrap:anywhere]');
    expectNoBreakAll();
  });

  it('keeps the add bar wrapping at the limit', async () => {
    schema.mockResolvedValue(makeApiResponse(200, makeFeedSchemaResponse({ limits: { ...makeFeedSchemaResponse().limits, maxConditions: 1 } })));
    renderBuilder();
    await ready();

    expect(within(bar()).getByText(m['feeds.builder.condition_too_many']({ max: 1 }))).toBeInTheDocument();
    expect(bar()).toHaveClass('min-w-0');
    for (const item of within(bar()).getAllByRole('button')) expect(item).toHaveClass('max-w-full', 'whitespace-normal');
    expectNoBreakAll();
  });

  it('keeps a long user name inside its row', async () => {
    const username = 'u'.repeat(100);
    const match = [{ field: 'author', users: [{ id: 'u2', username, name: username }] }] as Feed['definition']['match'];
    renderBuilder({ mode: 'edit', feed: makeFeed({ definition: makeFeedResponseDefinition({ match }) }) });
    await ready();

    const chosen = screen.getByText(username, { selector: 'span' });
    expect(chosen).toHaveClass('truncate', 'min-w-0');
    expect(chosen.parentElement).toHaveClass('max-w-full', 'min-w-0');
    expectNoBreakAll();
  });

  it('keeps a long keyword inside its row', async () => {
    const query = 'k'.repeat(200);
    const match = [{ field: 'text', query }] as Feed['definition']['match'];
    renderBuilder({ mode: 'edit', feed: makeFeed({ definition: makeFeedResponseDefinition({ match }) }) });
    await ready();

    const input = screen.getByRole('textbox', { name: m['feeds.builder.keyword_label']() });
    expect(input).toHaveValue(query);
    expect(input).toHaveClass('min-w-0');
    expectNoBreakAll();
  });

  it('shows an empty preview', async () => {
    preview.mockResolvedValue(makeApiResponse(200, makeFeedPage(0)));
    renderBuilder();
    await ready();
    await autoPreview(fillValid);

    expect(screen.getByText(m['feeds.builder.preview_empty']())).toBeInTheDocument();
    expectNoBreakAll();
  });

  it('cuts a long title in the preview row', async () => {
    const title = 't'.repeat(200);
    preview.mockResolvedValue(makeApiResponse(200, makeFeedPage(0, { items: [{ ...makePage({ path: `/docs/${title}` }), access: null }] })));
    renderBuilder();
    await ready();
    await autoPreview(fillValid);

    expect(screen.getByTitle(`/docs/${title}`)).toHaveClass('truncate');
    expectNoBreakAll();
  });
});

describe('FeedBuilder audience', () => {
  const [DESIGN] = FEED_ROLES;
  const BOB = { id: 'u2', username: 'bob', name: 'Bob' };
  const radio = (name: 'private' | 'restricted' | 'workspace') => screen.getByRole('radio', { name: m[`feeds.builder.visibility_${name}`]() });
  const choose = (name: 'private' | 'restricted' | 'workspace') => fireEvent.click(radio(name));
  const audience = () => screen.getByRole('group', { name: m['feeds.builder.visibility_restricted']() });
  const queryAudience = () => screen.queryByRole('group', { name: m['feeds.builder.visibility_restricted']() });
  const addPeopleOrRole = () => within(audience()).getByRole('button', { name: m['feeds.builder.people_roles_add']() });
  const removeValue = (name: string) => within(audience()).getByRole('button', { name: m['feeds.builder.remove_value']({ name }) });
  const saved = (value: Feed['audience']) => makeFeed({ visibility: 'restricted', audience: value });
  const description = (element: HTMLElement) =>
    (element.getAttribute('aria-describedby') ?? '')
      .split(' ')
      .map((id) => document.getElementById(id)?.textContent ?? '')
      .join(' ');
  const pickBob = async () => {
    users.mockResolvedValue(makeApiResponse(200, { users: [{ _id: BOB.id, username: BOB.username, name: BOB.name }] }));
    fireEvent.click(addPeopleOrRole());
    fireEvent.change(within(audience()).getByRole('combobox', { name: m['feeds.builder.people_add']() }), { target: { value: 'bob' } });
    fireEvent.click(await screen.findByRole('option', { name: /Bob/ }, { timeout: 2000 }));
  };

  it('offers three choices, opens the audience under the chosen one and keeps it while another is chosen', async () => {
    renderBuilder();
    await ready();
    expect(screen.getAllByRole('radio')).toHaveLength(3);
    expect(queryAudience()).toBeNull();

    choose('restricted');
    await pickBob();
    expect(removeValue('Bob')).toBeInTheDocument();
    choose('workspace');
    expect(queryAudience()).toBeNull();
    choose('restricted');
    expect(removeValue('Bob')).toBeInTheDocument();

    fillValid();
    await save();
    expect(create.mock.lastCall?.[0].json).toMatchObject({ visibility: 'restricted', audience: { users: ['bob'], roles: [] } });
  });

  it('stops an empty audience at the field and focuses it', async () => {
    renderBuilder();
    await ready();
    fillValid();
    choose('restricted');
    await save();

    expect(create).not.toHaveBeenCalled();
    expect(within(audience()).getByText(m['feeds.validation.audience_required']())).toBeInTheDocument();
    await waitFor(() => expect(addPeopleOrRole()).toHaveFocus());
  });

  it('names the saved people, a deleted one as such, and leaves an untouched audience out of the save', async () => {
    renderBuilder({ mode: 'edit', feed: saved({ users: [BOB, DELETED_FEED_USER], roles: [] }) });
    await ready();

    expect(removeValue('Bob')).toBeInTheDocument();
    expect(removeValue(m['feeds.builder.deleted_user_chip']())).toBeInTheDocument();
    type(nameInput(), 'Renamed');
    await save();
    expect(patch.mock.lastCall?.[0].json).toEqual({ name: 'Renamed', version: 0 });
  });

  it('does not save a changed audience while an unavailable role is in it', async () => {
    schema.mockResolvedValue(makeApiResponse(200, makeRoleSchemaResponse()));
    renderBuilder({ mode: 'edit', feed: saved({ users: [BOB], roles: [{ hidden: true }] }) });
    await ready();
    const hidden = () => within(audience()).getByRole('button', { name: m['feeds.roles.remove']({ name: m['feeds.roles.hidden']() }) });

    fireEvent.click(removeValue('Bob'));
    await save();
    expect(patch).not.toHaveBeenCalled();
    expect(within(audience()).getByText(m['feeds.builder.audience_not_saveable']())).toBeInTheDocument();
    await waitFor(() => expect(hidden()).toHaveFocus());

    fireEvent.click(hidden());
    await pickBob();
    await save();
    expect(patch.mock.lastCall?.[0].json.audience).toEqual({ users: ['bob'], roles: [] });
  });

  it('is not unsaved when people were added and the feed went back to private', async () => {
    renderBuilder({ mode: 'edit', feed: makeFeed() });
    await ready();
    choose('restricted');
    await pickBob();
    choose('private');

    expect(saveButton()).toBeDisabled();
    fireEvent.click(cancelLink());
    expect(dialog()).not.toBeInTheDocument();
  });

  it('sends an untouched audience when overwriting a newer copy', async () => {
    const feed = saved({ users: [BOB], roles: [{ id: DESIGN.id, name: DESIGN.name }] });
    schema.mockResolvedValue(makeApiResponse(200, makeRoleSchemaResponse()));
    patch.mockResolvedValueOnce(conflictResponse({ ...feed, version: 3 }));
    renderBuilder({ mode: 'edit', feed });
    await ready();
    type(nameInput(), 'Renamed');
    await save();
    await act(async () => fireEvent.click(await screen.findByRole('button', { name: m['feeds.sync.overwrite']() })));

    expect(patch.mock.lastCall?.[0].json).toMatchObject({
      version: 3,
      audience: { users: ['bob'], roles: [DESIGN.name], expectedRoleIds: [DESIGN.id] },
    });
  });

  it('holds an overwrite back until the deleted person is removed', async () => {
    const feed = saved({ users: [BOB, DELETED_FEED_USER], roles: [] });
    patch.mockResolvedValueOnce(conflictResponse({ ...feed, version: 3 }));
    renderBuilder({ mode: 'edit', feed });
    await ready();
    type(nameInput(), 'Renamed');
    await save();
    await act(async () => fireEvent.click(await screen.findByRole('button', { name: m['feeds.sync.overwrite']() })));

    expect(patch).toHaveBeenCalledTimes(1);
    expect(within(audience()).getByText(m['feeds.builder.audience_not_saveable']())).toBeInTheDocument();
    await waitFor(() => expect(removeValue(m['feeds.builder.deleted_user_chip']())).toHaveFocus());

    fireEvent.click(removeValue(m['feeds.builder.deleted_user_chip']()));
    await save();
    expect(patch.mock.lastCall?.[0].json.audience).toEqual({ users: ['bob'], roles: [] });
  });

  it('says who sees a restricted feed, with the role note under the chosen choice only', async () => {
    const match = [{ field: 'author', roles: [{ id: DESIGN.id, name: DESIGN.name }] }] as Feed['definition']['match'];
    schema.mockResolvedValue(makeApiResponse(200, makeRoleSchemaResponse()));
    renderBuilder({ mode: 'edit', feed: makeFeed({ definition: makeFeedResponseDefinition({ match }) }) });
    await ready();

    expect(screen.queryByText(m['feeds.builder.disclosure']())).toBeNull();
    expect(screen.queryByText(m['feeds.builder.disclosure_roles']())).toBeNull();
    choose('restricted');
    expect(description(radio('restricted'))).toContain(m['feeds.builder.disclosure']());

    for (const name of ['restricted', 'workspace'] as const) {
      choose(name);
      expect(screen.getAllByText(m['feeds.builder.disclosure_roles']())).toHaveLength(1);
      expect(description(radio(name))).toContain(m['feeds.builder.disclosure_roles']());
    }
  });
});
