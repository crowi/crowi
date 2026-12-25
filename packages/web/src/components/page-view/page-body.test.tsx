import type { PageWithRevision } from '@crowi/api-contract';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { type ComponentProps, createElement, createRef, type PropsWithChildren } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PageBody } from './page-body';
import { PageContent } from './page-content';

vi.mock('@/lib/api-client', () => ({
  apiClient: { attachment: { getAttachmentMeta: vi.fn() } },
  apiOrigin: () => '',
}));
vi.mock('@/lib/use-html-sanitization-policy', () => ({
  useHtmlSanitizationPolicy: () => ({ snapshot: { policy: 'strict' }, status: 'strict' }),
}));
vi.mock('next/navigation', () => ({
  usePathname: () => '/_feeds/abc',
  useSearchParams: () => new URLSearchParams(''),
}));

const renderedAst = {
  type: 'root',
  children: [
    { type: 'heading', depth: 2, data: { hProperties: { id: 'part' } }, children: [{ type: 'text', value: 'Part' }] },
    {
      type: 'paragraph',
      children: [
        { type: 'link', url: '#part', children: [{ type: 'text', value: 'jump' }] },
        { type: 'link', url: './a#part', children: [{ type: 'text', value: 'self' }] },
      ],
    },
  ],
};

const makePage = (revision: Record<string, unknown> | undefined) => ({ _id: 'page-1', path: '/X/logs/a', revision }) as unknown as PageWithRevision;
const page = makePage({ _id: 'rev-1', body: 'x', renderedAst });

const cyclic: { type: string; children: unknown[] } = { type: 'root', children: [] };
cyclic.children.push(cyclic);

function withClient({ children }: PropsWithChildren) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return createElement(QueryClientProvider, { client }, children);
}

function renderBody(props: Partial<ComponentProps<typeof PageBody>> = {}) {
  return render(<PageBody page={page} linkContext={{ path: page.path, hasQuery: false }} targetHash="" sanitizationKey="k" {...props} />, {
    wrapper: withClient,
  });
}

const writeText = vi.fn(() => Promise.resolve());
const scrollIntoView = vi.fn();
Element.prototype.scrollIntoView = scrollIntoView;
Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  window.history.replaceState(null, '', '/');
});

describe('PageBody', () => {
  it.each(['jump', 'self'])('scrolls the given container for the same-page link "%s" without touching the URL', (name) => {
    const container = createRef<HTMLDivElement>();
    render(
      <div ref={container}>
        <PageBody page={page} linkContext={{ path: page.path, hasQuery: false }} targetHash="" sanitizationKey="k" hashScrollContainer={container} />
      </div>,
      { wrapper: withClient },
    );
    const prevented = !fireEvent.click(screen.getByRole('link', { name }));
    expect(prevented).toBe(true);
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'start' });
    expect(scrollIntoView.mock.contexts[0]).toBe(document.getElementById('part'));
    expect(window.location.hash).toBe('');
  });

  it('leaves same-page links to the browser without a container', () => {
    renderBody();
    expect(fireEvent.click(screen.getByRole('link', { name: 'jump' }))).toBe(true);
  });

  it('copies the section link of sectionLinkPath, and of the current pathname without it', () => {
    window.history.replaceState(null, '', '/_feeds/abc');
    renderBody({ sectionLinkPath: '/X/logs/a' });
    fireEvent.click(screen.getByRole('button', { name: 'Copy link to this section' }));
    expect(writeText).toHaveBeenLastCalledWith(`${window.location.origin}/X/logs/a#part`);
    cleanup();

    renderBody();
    fireEvent.click(screen.getByRole('button', { name: 'Copy link to this section' }));
    expect(writeText).toHaveBeenLastCalledWith(`${window.location.origin}/_feeds/abc#part`);
  });

  it('highlights nothing when the target hash is empty', () => {
    window.history.replaceState(null, '', '/#part');
    const { container } = renderBody();
    expect(container.querySelector('.is-target')).toBeNull();
    expect(scrollIntoView).not.toHaveBeenCalled();
  });

  it.each([
    ['rendered', { _id: 'r', body: 'x', renderedAst }],
    ['missing', { _id: 'r', body: 'x' }],
    ['failed', { _id: 'r', body: 'x', renderedAst: cyclic }],
    ['empty', { _id: 'r', body: '' }],
  ])('reports %s', (status, revision) => {
    const onRenderStatus = vi.fn();
    renderBody({ page: makePage(revision), onRenderStatus });
    expect(onRenderStatus).toHaveBeenCalledExactlyOnceWith(status);
  });

  it('reports again for a new revision that renders the same way', () => {
    const onRenderStatus = vi.fn();
    const props = { linkContext: { path: page.path, hasQuery: false }, targetHash: '', sanitizationKey: 'k', onRenderStatus };
    const { rerender } = render(<PageBody page={page} {...props} />, { wrapper: withClient });
    rerender(<PageBody page={makePage({ _id: 'rev-2', body: 'y', renderedAst })} {...props} />);
    expect(onRenderStatus).toHaveBeenCalledTimes(2);
  });
});

describe('PageContent over PageBody', () => {
  it('passes onRenderStatus through and keeps the page-screen defaults', () => {
    window.history.replaceState(null, '', '/X/logs/a');
    const onRenderStatus = vi.fn();
    const { container } = render(<PageContent page={page} onRenderStatus={onRenderStatus} />, { wrapper: withClient });
    expect(onRenderStatus).toHaveBeenCalledWith('rendered');
    expect(fireEvent.click(screen.getByRole('link', { name: 'jump' }))).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Copy link to this section' }));
    expect(writeText).toHaveBeenLastCalledWith(`${window.location.origin}${window.location.pathname}#part`);
    expect(container.querySelector('[data-crowi-content-boundary="document"]')).not.toBeNull();
  });
});
