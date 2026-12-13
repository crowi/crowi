import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { PropsWithChildren } from 'react';
import { createElement } from 'react';
import type { PageWithRevision } from '@crowi/api-contract';
import { PageContent } from './page-content';

vi.mock('@/lib/api-client', () => ({
  apiClient: { attachment: { getAttachmentMeta: vi.fn() } },
  apiOrigin: () => '',
}));
vi.mock('@/lib/use-html-sanitization-policy', () => ({
  useHtmlSanitizationPolicy: () => ({ snapshot: { policy: 'strict' }, status: 'strict' }),
}));

// `data-next-link` tells a router `<Link>` apart from a plain `<a>`.
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: { href: string; children?: React.ReactNode }) => (
    <a href={href} data-next-link="" {...props}>
      {children}
    </a>
  ),
}));

const { searchRef } = vi.hoisted(() => ({ searchRef: { value: '' } }));
vi.mock('next/navigation', () => ({
  usePathname: () => '/X/logs/a',
  useSearchParams: () => new URLSearchParams(searchRef.value),
}));

const link = (url: string, label: string) => ({ type: 'link', url, children: [{ type: 'text', value: label }] });

function renderPage() {
  const sameOrigin = `${window.location.origin}/Y/z`;
  const renderedAst = {
    type: 'root',
    children: [
      {
        type: 'paragraph',
        children: [
          link('sibling', 'sibling'),
          link('../x#h', 'parent'),
          link('b?q=1', 'query'),
          link('50%-off', 'percent'),
          link('./c#s', 'wikilink'),
          link('./a#section', 'self'),
          link('#h', 'anchor'),
          link('mailto:x', 'mail'),
          link('https://example.com/p', 'foreign'),
          link('%FF', 'broken'),
          link(sameOrigin, 'same-origin'),
        ],
      },
      { type: 'html', value: '<p><a href="sibling">raw</a></p>' },
    ],
  };
  const page = { path: '/X/logs/a', revision: { _id: 'rev-1', body: 'x', renderedAst } } as unknown as PageWithRevision;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client }, children);
  return render(<PageContent page={page} />, { wrapper });
}

/** `[is a router <Link>, href]` of the link labelled `name`. */
const target = (name: string) => {
  const anchor = screen.getByRole('link', { name });
  return [anchor.hasAttribute('data-next-link'), anchor.getAttribute('href')];
};

afterEach(() => {
  cleanup();
  searchRef.value = '';
});

describe('PageContent — relative links', () => {
  it('routes relative Markdown links and wikilinks from the directory of the page', () => {
    const { container } = renderPage();
    expect(target('sibling')).toEqual([true, '/X/logs/sibling']);
    expect(target('parent')).toEqual([true, '/X/x#h']);
    expect(target('query')).toEqual([true, '/X/logs/b?q=1']);
    expect(target('percent')).toEqual([true, '/X/logs/50%25-off']);
    expect(target('wikilink')).toEqual([true, '/X/logs/c#s']);
    expect(target('same-origin')).toEqual([true, '/Y/z']);
    expect(container.querySelector('[data-crowi-md-link]')).toBeNull();
  });

  it('keeps a same-page section link inside the document', () => {
    renderPage();
    expect(target('self')).toEqual([false, '#section']);
  });

  it('opens the latest revision from a history view instead of staying on the old one', () => {
    searchRef.value = 'revision_id=old';
    renderPage();
    expect(target('self')).toEqual([true, '/X/logs/a#section']);
  });

  it('leaves everything else, including raw HTML anchors, as written', () => {
    renderPage();
    expect(target('anchor')).toEqual([false, '#h']);
    expect(target('mail')).toEqual([false, 'mailto:x']);
    expect(target('foreign')).toEqual([false, 'https://example.com/p']);
    expect(target('broken')).toEqual([false, '%FF']);
    expect(target('raw')).toEqual([false, 'sibling']);
  });
});
