import type { Backlink, Comment, PageLinkClaimants } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { avatarImageMockModule } from '@/lib/test-utils/mocks';

vi.mock('@/components/ui/avatar', async (importOriginal) => avatarImageMockModule(await importOriginal<typeof import('@/components/ui/avatar')>()));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const { backlinks, claimants, revokeMutate } = vi.hoisted(() => ({
  backlinks: vi.fn(),
  claimants: vi.fn(),
  revokeMutate: vi.fn(),
}));
vi.mock('@/lib/use-backlinks', () => ({ BACKLINKS_FETCH_LIMIT: 50, useBacklinks: () => backlinks() }));
vi.mock('@/lib/use-page-link-share', () => ({
  usePageLinkShareKey: () => ({ data: undefined, isError: false }),
  useRegeneratePageLinkShare: () => ({ mutate: vi.fn(), isPending: false, isError: false }),
  usePageLinkClaimants: () => claimants(),
  useRevokePageLinkClaim: () => ({ mutate: revokeMutate, isPending: false }),
}));

import { PageLinkShareSection } from '@/components/editor/page-link-share-section';
import { CommentItem } from '@/components/page-comments/comment-item';
import { BacklinkList } from '@/components/page-view/backlink-list';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const GONE = { _id: 'u-gone', id: 'u-gone', username: '', name: '', email: '', image: null, createdAt: '2026-01-01T00:00:00.000Z', deleted: true as const };
const LABEL = () => m['users.deleted_user']();

describe('CommentItem — deleted creator', () => {
  it('shows the shared label and no stored profile, and the unknown label stays distinct', () => {
    const comment = {
      _id: 'c1',
      page: 'p',
      creator: GONE,
      revision: 'r',
      comment: 'hello @olduser',
      commentPosition: -1,
      createdAt: '2026-05-01T00:00:00.000Z',
    } as Comment;
    const { container } = render(<CommentItem comment={comment} canDelete={false} />);
    expect(screen.getByText(LABEL())).toBeTruthy();
    expect(container.querySelector('a')).toBeNull();
    // The body is shown as written.
    expect(screen.getByText('hello @olduser')).toBeTruthy();
    cleanup();
    render(<CommentItem comment={{ ...comment, creator: 'u-missing' }} canDelete={false} />);
    expect(screen.queryByText(LABEL())).toBeNull();
    expect(screen.getByText(m['page_comments.unknown_user']())).toBeTruthy();
  });
});

describe('BacklinkList — deleted author', () => {
  it('puts the label only on the avatar, adding no visible text', () => {
    backlinks.mockReturnValue({
      isLoading: false,
      isFetching: false,
      data: {
        hasNext: false,
        backlinks: [
          {
            _id: 'b1',
            page: 'p',
            fromPage: { _id: 'f1', path: '/from' },
            fromRevision: { _id: 'r1', author: GONE },
            updatedAt: '2026-05-01T00:00:00.000Z',
          } as Backlink,
        ],
      },
    });
    render(<BacklinkList pageId="p" />);
    expect(screen.getByLabelText(LABEL())).toBeTruthy();
    expect(screen.queryByText(LABEL())).toBeNull();
  });
});

describe('PageLinkShareSection — deleted claimant', () => {
  it('labels the row and its revoke button without the old username, and revokes the chosen row by id', () => {
    const list: PageLinkClaimants = {
      claimantCount: 2,
      claimants: [
        { userId: 'u-gone', username: '', name: '', deleted: true },
        { userId: 'u-gone-2', username: '', name: '', deleted: true },
      ],
      claimantsTruncated: false,
    };
    claimants.mockReturnValue({ data: list, isError: false });
    render(<PageLinkShareSection pageId="p" />);
    expect(screen.getAllByText(LABEL())).toHaveLength(2);
    const buttons = screen.getAllByRole('button', { name: m['edit.page_access.link_share_revoke_deleted_user']() });
    expect(buttons).toHaveLength(2);
    fireEvent.click(buttons[1]);
    expect(revokeMutate).toHaveBeenCalledWith('u-gone-2');
  });
});
