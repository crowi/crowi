import * as m from '@paraglide/messages.js';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { avatarImageMockModule } from '@/lib/test-utils/mocks';
import { UserAvatar } from './user-avatar';

// See avatarImageMockModule (test-utils/mocks.ts) for why AvatarImage is
// stubbed.
vi.mock('@/components/ui/avatar', async (importOriginal) => avatarImageMockModule(await importOriginal<typeof import('@/components/ui/avatar')>()));

const HEX = 'd'.repeat(24);

afterEach(() => {
  cleanup();
});

describe('UserAvatar — sizes', () => {
  it.each([
    ['xs', ['h-5', 'w-5'], '20'],
    ['2xs', ['h-[18px]', 'w-[18px]'], '18'],
    ['sm', ['h-6', 'w-6'], '24'],
    ['md', ['h-8', 'w-8'], '32'],
    ['lg', ['h-20', 'w-20'], '80'],
    ['xl', ['h-14', 'w-14'], '56'],
  ] as const)('draws size %s with its class and fallback art px', (size, classes, px) => {
    const { container } = render(<UserAvatar user={{ username: 'alice' }} size={size} />);
    const root = container.firstElementChild as HTMLElement;
    for (const name of classes) expect(root.classList.contains(name)).toBe(true);
    const art = container.querySelector('svg');
    expect(art?.getAttribute('width')).toBe(px);
    expect(art?.getAttribute('height')).toBe(px);
  });
});

describe('UserAvatar — legacy attachment URL canonicalization (feature-api-v2-path-removal Phase 3)', () => {
  it('passes through a current-prefix user.image untouched', () => {
    render(<UserAvatar user={{ username: 'alice', name: 'Alice', image: `/api/attachments/${HEX}` }} />);
    const img = screen.getByRole('img', { name: 'Alice' });
    expect(img.getAttribute('src')).toBe(`/api/attachments/${HEX}`);
  });

  it('canonicalizes a legacy /api/v2/attachments/by-key/... user.image', () => {
    render(<UserAvatar user={{ username: 'bob', name: 'Bob', image: '/api/v2/attachments/by-key/user%2Favatar.png' }} />);
    const img = screen.getByRole('img', { name: 'Bob' });
    expect(img.getAttribute('src')).toBe('/api/attachments/by-key/user%2Favatar.png');
  });

  it('leaves the initials fallback unchanged when user.image is unset', () => {
    const { container } = render(<UserAvatar user={{ username: 'carol', name: 'Carol' }} />);
    // No AvatarImage is rendered at all (UserAvatar's own `user.image ?`
    // guard) — query the HTML <img> tag specifically, not `role="img"`,
    // since the BoringAvatar fallback SVG also carries `role="img"`.
    expect(container.querySelector('img')).toBeNull();
    expect(screen.getByLabelText('Carol')).toBeTruthy();
  });
});

describe('UserAvatar — deleted users', () => {
  it('draws the same avatar for every deleted user, requests no image and exposes no name', () => {
    const first = render(<UserAvatar user={{ username: '', name: '', image: `/api/attachments/${HEX}`, deleted: true }} />);
    const artOf = (root: HTMLElement) => root.querySelector('svg')?.innerHTML.replace(/_r_[a-z0-9]+_/g, 'id');
    const firstArt = artOf(first.container);
    expect(first.container.querySelector('img')).toBeNull();
    expect(screen.getByLabelText(m['users.deleted_user']())).toBeTruthy();
    first.unmount();
    const second = render(<UserAvatar user={{ username: 'other-old-name', name: 'Other Old', image: null, deleted: true }} />);
    expect(artOf(second.container)).toBe(firstArt);
    expect(screen.queryByLabelText('Other Old')).toBeNull();
  });
});
