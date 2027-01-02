import type { Comment } from '@crowi/api-contract';
import { cleanup, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} data-router-link="" {...rest}>
      {children}
    </a>
  ),
}));

import { CommentItem } from './comment-item';

afterEach(cleanup);

function renderComment(body: string) {
  const comment = {
    _id: 'c1',
    page: 'p',
    creator: 'u1',
    revision: 'r',
    comment: body,
    commentPosition: -1,
    createdAt: '2026-05-01T00:00:00.000Z',
  } as Comment;
  return render(<CommentItem comment={comment} canDelete={false} />);
}

describe('CommentItem — URLs in the body', () => {
  it('links an external URL to a new tab and keeps the text and line breaks as written', () => {
    const body = '1 行目\n詳細はhttps://example.com/a?b=1#cを見てください。\n\n**太字**';
    const { container } = renderComment(body);
    const link = screen.getByRole('link');
    expect(link.textContent).toBe('https://example.com/a?b=1#c');
    expect(link.getAttribute('href')).toBe('https://example.com/a?b=1#c');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
    const text = container.querySelector('.whitespace-pre-wrap');
    expect(text?.textContent).toBe(body);
    expect(text?.className).toContain('break-words');
  });

  it("opens this wiki's own pages in the same tab, as links in a page body do", () => {
    renderComment(`${window.location.origin}/team/guide?a=1#b`);
    const link = screen.getByRole('link');
    expect(link.getAttribute('href')).toBe('/team/guide?a=1#b');
    expect(link.hasAttribute('data-router-link')).toBe(true);
    expect(link.hasAttribute('target')).toBe(false);
  });

  it('does not turn a double slash after this origin into a link to another host', () => {
    const url = `${window.location.origin}//example.com/a`;
    renderComment(url);
    expect(screen.getByRole('link').getAttribute('href')).toBe(url);
  });

  it('does not send an attachment URL through the page router', () => {
    const url = `${window.location.origin}/api/attachments/507f1f77bcf86cd799439011`;
    renderComment(url);
    const link = screen.getByRole('link');
    expect(link.getAttribute('href')).toBe(url);
    expect(link.hasAttribute('data-router-link')).toBe(false);
    expect(link.getAttribute('target')).toBe('_blank');
  });

  it('points a pre-2.0 attachment URL at where the file is served now, and keeps the text', () => {
    const url = `${window.location.origin}/api/v2/attachments/507f1f77bcf86cd799439011`;
    renderComment(url);
    const link = screen.getByRole('link');
    expect(link.textContent).toBe(url);
    expect(link.getAttribute('href')).toBe(url.replace('/api/v2/', '/api/'));
  });

  it('shows markup and other schemes as text', () => {
    const body = '<a href="javascript:alert(1)">x</a> javascript:alert(1) <img src=x onerror=alert(1)>';
    const { container } = renderComment(body);
    expect(screen.queryByRole('link')).toBeNull();
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('.whitespace-pre-wrap')?.textContent).toBe(body);
  });
});
