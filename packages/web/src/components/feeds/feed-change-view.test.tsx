import type { ChangeViewBlock, PageChangeViewResponse, PageWithRevision } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createElement, createRef, type PropsWithChildren } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderMdastToReactResult } from '@/components/editor/render-mdast';
import * as f from '@/lib/test-utils/change-fragments';
import { FeedChangeView, focusNextChange, nextChangeIndex } from './feed-change-view';

const { getMeta } = vi.hoisted(() => ({ getMeta: vi.fn() }));
vi.mock('@/lib/api-client', () => ({
  apiClient: { attachment: { getAttachmentMeta: vi.fn() }, attachments: { ':id': { meta: { $get: getMeta } } } },
  apiOrigin: () => '',
}));
vi.mock('@/lib/use-html-sanitization-policy', () => ({
  useHtmlSanitizationPolicy: () => ({ snapshot: { policy: 'strict' }, status: 'strict' }),
}));
vi.mock('@/lib/use-app-info', () => ({ useAppInfo: () => ({ data: undefined }) }));
vi.mock('next/navigation', () => ({ usePathname: () => '/_feeds/abc', useSearchParams: () => new URLSearchParams('') }));

const PAGE_ID = 'a'.repeat(24);
const ARTIFACT = `/api/attachments/${'c'.repeat(24)}#artifact`;

const makePage = (body = 'x', revisionId = 'rev-2') =>
  ({
    _id: PAGE_ID,
    path: '/X/a',
    revision: { _id: revisionId, body, renderedAst: { type: 'root', children: [f.paragraph(f.text('the whole page'))] } },
  }) as unknown as PageWithRevision;

const response = (blocks: ChangeViewBlock[]) => ({ blocks, mode: 'changes' }) as unknown as PageChangeViewResponse;

function withClient({ children }: PropsWithChildren) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return createElement(QueryClientProvider, { client }, children);
}

function renderView(blocks: ChangeViewBlock[], options: { readAt?: string | null; page?: PageWithRevision } = {}) {
  const paneRef = createRef<HTMLDivElement>();
  const onRenderStatus = vi.fn();
  const onBarChange = vi.fn();
  const change = response(blocks);
  const element = (page: PageWithRevision, readAt: string | null) => (
    <div ref={paneRef} tabIndex={0} data-testid="pane">
      <FeedChangeView
        key={page.revision?._id}
        page={page}
        change={change}
        readAt={readAt}
        paneRef={paneRef}
        linkContext={{ path: page.path, hasQuery: false }}
        sectionLinkPath={page.path}
        targetHash=""
        sanitizationKey="k"
        hashScrollContainer={paneRef}
        onRenderStatus={onRenderStatus}
        onBarChange={onBarChange}
      />
    </div>
  );
  const page = options.page ?? makePage();
  const readAt = options.readAt ?? null;
  const view = render(element(page, readAt), { wrapper: withClient });
  return { ...view, paneRef, onRenderStatus, onBarChange, rerenderWith: (next: PageWithRevision, at = readAt) => view.rerender(element(next, at)) };
}

const fullButton = () => screen.getByRole('button', { name: m['feeds.change.bar.full']() });
const changesButton = () => screen.getByRole('button', { name: m['feeds.change.bar.changes_only']() });
const nextButton = () => screen.queryByRole('button', { name: new RegExp(m['feeds.change.bar.next']()) });
const body = (container: HTMLElement) => container.querySelector('.crowi-prose') as HTMLElement;
const changes = (container: HTMLElement) => Array.from(container.querySelectorAll<HTMLElement>('[data-ch]'));
const count = (n: number) => m['feeds.change.bar.count']({ count: n });

/** What the current content looks like when drawn alone, without the change view. */
function plainMarkup(node: unknown): string {
  const result = renderMdastToReactResult({ type: 'root', children: [node] }, { components: {} });
  if (result.status !== 'ok') throw new Error(result.status);
  const { container, unmount } = render(<>{result.node}</>);
  const markup = container.textContent ?? '';
  unmount();
  return markup;
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const page = [
  f.unchanged(f.heading('Plan', 'plan')),
  f.unchanged(f.paragraph(f.text('untouched one'))),
  f.changed({
    node: f.paragraph(f.text('a new word')),
    previous: f.paragraph(f.text('a old word')),
    marked: f.paragraph(f.text('a '), f.del(f.text('old')), f.ins(f.text('new')), f.text(' word')),
  }),
  f.unchanged(f.paragraph(f.text('untouched two'))),
  f.deleted(f.paragraph(f.text('removed paragraph'))),
  f.added(f.paragraph(f.text('brand new paragraph'))),
];

describe('FeedChangeView', () => {
  it('shows the changes with their context and folds the rest until asked', () => {
    const { container, paneRef, onRenderStatus, onBarChange } = renderView(page);
    expect(screen.getByText(count(3))).toBeTruthy();
    expect(onRenderStatus).toHaveBeenLastCalledWith('rendered');
    expect(onBarChange).toHaveBeenLastCalledWith(true);
    expect(body(container).textContent).toContain('Plan');
    expect(body(container).textContent).not.toContain('untouched');
    expect(screen.getAllByRole('button', { name: m['feeds.change.fold.show']() })).toHaveLength(2);
    expect(changesButton().getAttribute('aria-pressed')).toBe('true');
    expect(nextButton()).toBeNull();

    fireEvent.click(screen.getAllByRole('button', { name: m['feeds.change.fold.show']() })[0]);
    expect(body(container).textContent).toContain('untouched one');
    expect(body(container).textContent).not.toContain('untouched two');
    expect(document.activeElement).toBe(paneRef.current);
    fireEvent.click(fullButton());
    fireEvent.click(changesButton());
    expect(body(container).textContent).toContain('untouched one');
    expect(body(container).textContent).not.toContain('untouched two');
  });

  it('folds everything again for another revision', () => {
    const view = renderView(page);
    fireEvent.click(screen.getAllByRole('button', { name: m['feeds.change.fold.show']() })[0]);
    fireEvent.click(fullButton());
    view.rerenderWith(makePage('x', 'rev-3'));
    expect(changesButton().getAttribute('aria-pressed')).toBe('true');
    expect(screen.getAllByRole('button', { name: m['feeds.change.fold.show']() })).toHaveLength(2);
  });

  it('switches modes from the top of the pane without remounting the body, and keeps focus on the button', () => {
    const { container, paneRef } = renderView(page);
    const boundary = body(container);
    (paneRef.current as HTMLDivElement).scrollTop = 120;
    fullButton().focus();
    fireEvent.click(fullButton());
    expect(paneRef.current?.scrollTop).toBe(0);
    expect(document.activeElement).toBe(fullButton());
    expect(fullButton().getAttribute('aria-pressed')).toBe('true');
    expect(body(container)).toBe(boundary);
    expect(nextButton()).not.toBeNull();
  });

  it('marks each change with a kind, a focus target and a colored line', () => {
    const { container } = renderView(page);
    const [changed, removed, added] = changes(container);
    for (const [element, label] of [
      [changed, m['feeds.change.kind_changed']()],
      [removed, m['feeds.change.kind_deleted']()],
      [added, m['feeds.change.kind_added']()],
    ] as const) {
      expect(element.getAttribute('tabindex')).toBe('-1');
      expect(element.querySelector('.sr-only')?.textContent).toBe(`${label}: `);
    }
    expect(changed.className).toContain('before:border-crowi-success');
    expect(added.className).toContain('before:border-crowi-success');
    expect(removed.className).toContain('before:border-crowi-danger');
    expect(changed.querySelector('ins')?.textContent).toBe('new');
    expect(changed.querySelector('del')?.textContent).toBe('old');
    expect(removed.querySelector('del')?.textContent).toBe('removed paragraph');
    expect(added.querySelector('del')).toBeNull();
  });

  it('shows a run of added or removed blocks as one change in both views', () => {
    const p = (value: string) => f.paragraph(f.text(value));
    const { container } = renderView([f.added(f.heading('Note')), f.added(p('first')), f.deleted(p('old one')), f.deleted(p('old two'))]);
    const check = (removedTexts: string[]) => {
      expect(screen.getByText(count(2))).toBeTruthy();
      const [added, removed, ...more] = changes(container);
      expect(more).toEqual([]);
      expect(added.textContent).toContain('Note');
      expect(added.textContent).toContain('first');
      for (const value of removedTexts) expect(removed.textContent).toContain(value);
    };
    check(['old one', 'old two']);
    fireEvent.click(fullButton());
    check([m['feeds.change.deleted_placeholder']()]);
  });

  it('falls back when author HTML in one block of a joined change closes its wrapper', () => {
    const { container } = renderView([f.added(f.paragraph(f.text('a'))), f.added(f.html('</div>tail'))]);
    expect(screen.getByText(m['feeds.change.unavailable']())).toBeTruthy();
    expect(body(container).textContent).toContain('the whole page');
  });

  it('shows the current text in the full view, with inserted words marked and removed ones gone', () => {
    const { container } = renderView(page);
    fireEvent.click(fullButton());
    const [changed, removed] = changes(container);
    expect(container.querySelector('del')).toBeNull();
    expect(changed.querySelector('ins')?.textContent).toBe('new');
    expect(changed.textContent).toContain('a new word');
    expect(removed.textContent).toContain(m['feeds.change.deleted_placeholder']());
    expect(body(container).textContent).not.toContain('removed paragraph');
  });

  it.each([
    ['a paragraph', f.paragraph(f.text('a b')), f.paragraph(f.text('a'), f.ins(f.text(' b')))],
    ['a table cell', f.table(f.row(f.cell(f.text('2')))), f.table(f.row(f.cell(f.del(f.text('1')), f.ins(f.text('2')))))],
    [
      'a list item',
      f.list(f.listItem(f.paragraph(f.text('a'))), f.listItem(f.paragraph(f.text('b')))),
      f.list(f.listItem(f.paragraph(f.text('a'))), f.listItem(f.paragraph(f.ins(f.text('b'))))),
    ],
  ])('draws %s in the full view like the current content once the insert tags are removed', (_name, node, marked) => {
    const fullMarkup = (value: { marked?: unknown }) => {
      const view = renderView([f.changed({ node, previous: node, ...value })]);
      fireEvent.click(fullButton());
      const [block] = changes(view.container);
      const inserted = block.querySelectorAll('ins').length;
      for (const element of block.querySelectorAll('ins')) element.replaceWith(...element.childNodes);
      block.normalize();
      const markup = block.innerHTML.replace(/ id="[^"]*"| aria-controls="[^"]*"/g, '');
      view.unmount();
      return { inserted, markup };
    };
    const withMarks = fullMarkup({ marked });
    expect(withMarks.inserted).toBeGreaterThan(0);
    expect(withMarks.markup).toBe(fullMarkup({}).markup);
  });

  it('draws the full view of a table, a list and a removed item as the current content does', () => {
    const table = f.table(f.row(f.cell(f.text('h'))), f.row(f.cell(f.text('2'))));
    const list = f.list(f.listItem(f.paragraph(f.text('kept'))));
    const blocks = [
      f.changed({
        node: table,
        previous: table,
        marked: f.table(f.row(f.cell(f.text('h'))), f.row(f.cell(f.del(f.text('1')), f.ins(f.text('2'))))),
      }),
      f.changed({ node: list, previous: list, marked: f.list(f.listItem(f.paragraph(f.del(f.text('gone')))), f.listItem(f.paragraph(f.text('kept')))) }),
    ];
    const { container } = renderView(blocks);
    fireEvent.click(fullButton());
    const [tableBlock, listBlock] = changes(container);
    expect(tableBlock.querySelector('ins')?.textContent).toBe('2');
    expect(listBlock.querySelector('ins')).toBeNull();
    expect(listBlock.querySelectorAll('li')).toHaveLength(1);
    expect(listBlock.textContent).toContain(plainMarkup(list).trim());
    expect(container.querySelector('del')).toBeNull();
  });

  it('keeps item numbers and both rows of a toggled task in the changed-parts view', () => {
    const task = (checked: boolean, value: unknown) => ({ ...f.listItem(f.paragraph(value)), checked });
    const marked = { ...f.list({ ...task(false, f.del(f.text('job'))), value: 3 }, { ...task(true, f.ins(f.text('job'))), value: 3 }), ordered: true };
    const { container } = renderView([f.changed({ node: f.list(task(true, f.text('job'))), previous: f.list(), marked })]);
    const items = container.querySelectorAll('li');
    expect(items).toHaveLength(2);
    expect(items[0].querySelector('del')).not.toBeNull();
    expect(items[1].querySelector('ins')).not.toBeNull();
  });

  it('labels both sides of a block it could not mark, and strikes the old one', () => {
    const { container } = renderView([f.changed({ node: f.heading('New title'), previous: f.heading('Old title') })]);
    const [block] = changes(container);
    expect(block.textContent).toContain(m['feeds.change.side_before']());
    expect(block.textContent).toContain(m['feeds.change.side_after']());
    expect(block.querySelector('del')?.textContent).toBe('Old title');
  });

  it('shows a long paragraph the server did not split as removed then added, and only the new one in full', () => {
    const marked = f.paragraph(f.del(f.text('old text')), f.ins(f.text('new text')));
    const { container } = renderView([f.changed({ node: f.paragraph(f.text('new text')), previous: f.paragraph(f.text('old text')), marked })]);
    expect(body(container).textContent).toContain('old textnew text');
    fireEvent.click(fullButton());
    expect(body(container).textContent).not.toContain('old text');
    expect(container.querySelector('ins')?.textContent).toBe('new text');
  });

  it('keeps generated flow content of a removed block inside the struck wrapper', () => {
    const code = f.generated('<pre class="shiki"><code><span>const a = 1;</span></code></pre>');
    const card = f.generated('<figure class="crowi-link-card"><a href="https://example.com/">card</a></figure>');
    const { container } = renderView([f.deleted(code), f.deleted(card)]);
    const [removed] = changes(container);
    expect(removed.querySelector('del pre')).not.toBeNull();
    expect(removed.querySelector('del figure')).not.toBeNull();
  });

  it('leaves old artifacts as links and old diagrams as a placeholder', () => {
    const embed = f.paragraph(f.link(ARTIFACT, f.text('sheet')));
    const restored = f.listItem(f.paragraph(f.del(f.link(ARTIFACT, f.text('gone sheet')))), f.del(f.diagram()));
    const restoredRow = f.row(f.cell(f.del(f.diagram())));
    const { container } = renderView([
      f.deleted(embed),
      f.deleted(f.diagram()),
      f.changed({ node: f.list(), previous: f.list(), marked: f.list(restored) }),
      f.changed({ node: f.table(), previous: f.table(), marked: f.table(f.row(f.cell(f.text('h'))), restoredRow) }),
    ]);
    expect(container.querySelector('iframe')).toBeNull();
    expect(screen.getByRole('link', { name: 'sheet' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'gone sheet' })).toBeTruthy();
    expect(screen.getAllByText(m['feeds.change.old_diagram']())).toHaveLength(3);
    expect(container.querySelector('td')?.closest('table')?.textContent).toContain(m['feeds.change.old_diagram']());
    expect(container.querySelector('img')).toBeNull();
  });

  it('plays current media and leaves removed media as links', async () => {
    const url = (c: string) => `/api/attachments/${c.repeat(24)}`;
    const meta = { fileFormat: 'audio/wav', originalName: 'tone.wav', fileName: 'tone.wav', originalUrl: `${url('d')}/original` };
    getMeta.mockImplementation(async () => new Response(JSON.stringify(meta), { status: 200 }));
    const embed = (c: string) => [f.text('@'), f.link(url(c), f.text('audio'))];
    const { container } = renderView([
      f.deleted(f.paragraph(...embed('a'))),
      f.changed({ node: f.paragraph(...embed('d')), previous: f.paragraph(...embed('b')), marked: f.paragraph(f.del(...embed('b')), f.ins(...embed('d'))) }),
    ]);
    await waitFor(() => expect(container.querySelectorAll('ins audio')).toHaveLength(1));
    expect(container.querySelectorAll('audio')).toHaveLength(1);
    const removed = Array.from(container.querySelectorAll('del a'));
    expect(removed.map((a) => a.getAttribute('href'))).toEqual([url('a'), url('b')]);
    expect(removed.map((a) => a.textContent)).toEqual([m['page.attachment_media_audio'](), m['page.attachment_media_audio']()]);
    expect(body(container).textContent).not.toContain('@');
    expect(getMeta).toHaveBeenCalledTimes(1);
  });

  it('draws current diagrams, math and code as the page does', () => {
    const math = f.generated('<span class="katex"><span class="katex-html">x^2</span></span>');
    const { container } = renderView([f.added(f.diagram()), f.added(f.paragraph(math)), f.added(f.code('const b = 2;'))]);
    expect(container.querySelector('.katex')?.textContent).toBe('x^2');
    expect(container.querySelector('img[alt="d"]')).not.toBeNull();
    expect(container.textContent).toContain('const b = 2;');
  });

  it.each([
    ['Markdown headings', f.heading('Same', 'x'), f.heading('Same', 'x')],
    ['raw HTML headings', f.html('<h2 id="x">Same</h2>'), f.html('<h2 id="x">Same</h2>')],
    ['a removed raw heading only', f.html('<h2 id="x">Same</h2>'), null],
  ])('gives the id to the current side only (%s)', (_name, previous, node) => {
    const linking = f.added(f.paragraph(f.link('#x', f.text('jump'))));
    const blocks = node ? [f.changed({ node, previous }), linking] : [f.deleted(previous), f.added(f.heading('Same', 'x')), linking];
    const { container } = renderView(blocks);
    const ids = container.querySelectorAll('[id="x"]');
    expect(ids).toHaveLength(1);
    expect(ids[0].closest('del')).toBeNull();
    const copyLinks = container.querySelectorAll('button[aria-label="Copy link to this section"]');
    expect(copyLinks).toHaveLength(1);
    expect(copyLinks[0].closest('h2')).toBe(ids[0].closest('h2'));
    expect(copyLinks[0].closest('del')).toBeNull();
    Element.prototype.scrollIntoView = vi.fn();
    fireEvent.click(screen.getByRole('link', { name: 'jump' }));
    expect(vi.mocked(Element.prototype.scrollIntoView).mock.contexts[0]).toBe(ids[0]);
  });

  it('resolves reference links and footnotes within the one tree, the current definition winning', () => {
    const reference = { type: 'linkReference', identifier: 'r', label: 'r', referenceType: 'full', children: [f.text('ref')] };
    const footnote = { type: 'footnoteReference', identifier: '1', label: '1' };
    renderView([
      f.added(f.paragraph(reference, footnote)),
      f.changed({ node: f.definition('r', 'https://now.example/'), previous: f.definition('r', 'https://before.example/') }),
      f.unchanged(f.footnoteDefinition('1', 'the note')),
    ]);
    expect(screen.getByRole('link', { name: 'ref' }).getAttribute('href')).toBe('https://now.example/');
    expect(screen.getByRole('link', { name: '1' }).getAttribute('href')).toMatch(/^#.*fn-1$/);
    expect(screen.getAllByText('the note')).toHaveLength(1);
    expect(screen.getByText(count(1))).toBeTruthy();
  });

  it('shows how many changes and when the page was read before, and no time when it is unknown', () => {
    const view = renderView(page);
    expect(screen.queryByText(/前に読んだ|Last read/)).toBeNull();
    const readAt = new Date(Date.now() - 3 * 3_600_000).toISOString();
    view.rerenderWith(makePage(), readAt);
    expect(screen.getByText(m['feeds.change.bar.since']({ time: m['notifications.relative_hours']({ count: 3 }) }))).toBeTruthy();
    expect(screen.getByRole('group', { name: m['feeds.change.bar.mode_label']() }).querySelectorAll('button')).toHaveLength(2);
  });

  it('falls back to the page body when nothing shows as a change', () => {
    const { container, onBarChange } = renderView([f.changed({ node: f.definition('a', '/x'), previous: f.definition('a', '/y') })]);
    expect(screen.getByText(m['feeds.change.unavailable']())).toBeTruthy();
    expect(body(container).textContent).toContain('the whole page');
    expect(screen.queryByRole('group')).toBeNull();
    expect(onBarChange).toHaveBeenLastCalledWith(false);
  });

  it.each([
    ['the old side', [f.changed({ node: f.paragraph(f.text('now')), previous: f.html('</div>secret removed') })]],
    [
      'a mark',
      [
        f.added(f.paragraph(f.text('x'))),
        f.changed({ node: f.paragraph(f.text('n')), previous: f.paragraph(), marked: f.paragraph(f.ins(f.html('</ins>'), f.text('n'))) }),
      ],
    ],
  ])('falls back to the whole page when author HTML breaks %s', (_name, blocks) => {
    const { container, onRenderStatus, onBarChange } = renderView(blocks);
    expect(screen.getByText(m['feeds.change.unavailable']())).toBeTruthy();
    expect(body(container).textContent).toContain('the whole page');
    expect(container.textContent).not.toContain('secret removed');
    expect(screen.queryByRole('group')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(onRenderStatus.mock.calls.flat()).toEqual(['rendered']);
    expect(onBarChange).toHaveBeenLastCalledWith(false);
  });

  it('falls back when only the full view breaks', () => {
    // The changed-parts view draws the old side, the full view the current one.
    const node = f.paragraph(f.html('</p></div>'), f.text('now'));
    const { container } = renderView([f.changed({ node, previous: f.paragraph(f.text('before')), marked: f.paragraph(f.text('fine')) })]);
    expect(screen.getByRole('group')).toBeTruthy();
    fireEvent.click(fullButton());
    expect(screen.getByText(m['feeds.change.unavailable']())).toBeTruthy();
    expect(body(container).textContent).toContain('the whole page');
  });

  it('says the page is empty in the fallback of an emptied page', () => {
    renderView([f.deleted(f.html('</div>x'))], { page: makePage('') });
    expect(screen.getByText('This page has no content.')).toBeTruthy();
    expect(screen.getByText(m['feeds.change.unavailable']())).toBeTruthy();
    expect(screen.queryByRole('group')).toBeNull();
  });

  it.each([
    ['one change', [f.added(f.paragraph(f.text('a')))]],
    ['many changes', Array.from({ length: 40 }, (_, i) => f.added(f.paragraph(f.text(`p${i}`))))],
    ['a long table', [f.added(f.table(f.row(...Array.from({ length: 30 }, (_, i) => f.cell(f.text(`column ${i}`)))))), f.deleted(f.paragraph(f.text('z')))]],
    ['long code', [f.added(f.code('x'.repeat(2000)))]],
  ])('wraps the bar and lets blocks shrink for %s, without motion', (_name, blocks) => {
    const { container } = renderView(blocks);
    expect(screen.getByRole('group').parentElement?.className).toContain('flex-wrap');
    for (const element of changes(container)) expect(element.className).toContain('min-w-0');
    // Only the view's own elements: the body's table and code buttons keep their existing fades.
    const own = [screen.getByRole('group').parentElement as HTMLElement, ...changes(container)];
    for (const element of own) expect(element.className).not.toMatch(/animate-|transition/);
  });
});

describe('next change', () => {
  it('goes round, and starts below the top bar', () => {
    expect(nextChangeIndex(2, 3, 1)).toBe(0);
    expect(nextChangeIndex(0, 3, 2)).toBe(1);
    expect(nextChangeIndex(-1, 3, 2)).toBe(2);
    expect(nextChangeIndex(-1, 3, null)).toBe(0);
  });

  it('scrolls the pane under the top bar to the next change and focuses it', () => {
    const { container } = render(
      <div data-testid="pane">
        <div data-reader-topbar="" />
        <div data-ch="" tabIndex={-1} />
        <div data-ch="" tabIndex={-1} />
      </div>,
    );
    const pane = within(container).getByTestId('pane');
    const [first, second] = changes(container);
    const at = (element: Element, top: number) => {
      element.getBoundingClientRect = () => ({ top }) as DOMRect;
    };
    Object.defineProperty(container.querySelector('[data-reader-topbar]'), 'offsetHeight', { value: 40 });
    Object.defineProperties(pane, { scrollHeight: { value: 1000 }, clientHeight: { value: 400 } });
    at(pane, 100);
    at(first, 150);
    at(second, 500);
    expect(focusNextChange(pane)).toBe(true);
    expect(document.activeElement).toBe(second);
    expect(pane.scrollTop).toBe(340);
    at(second, 160);
    at(first, -200);
    focusNextChange(pane);
    expect(document.activeElement).toBe(first);
  });

  it('does nothing without changes', () => {
    const { container } = render(<div />);
    expect(focusNextChange(container.firstElementChild as HTMLElement)).toBe(false);
    expect(focusNextChange(null)).toBe(false);
  });
});
