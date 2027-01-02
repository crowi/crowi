import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as m from '@paraglide/messages.js';
import { ConsentCard } from './consent-card';

afterEach(cleanup);

describe('ConsentCard feed scopes', () => {
  it('names each requested feed scope with its own label', () => {
    render(<ConsentCard clientName="CLI" scopes={['feeds:read', 'feeds:write']} error={null} isApproving={false} onApprove={vi.fn()} onDeny={vi.fn()} />);

    for (const [scope, label] of [
      ['feeds:read', 'フィードの閲覧'],
      ['feeds:write', 'フィードの作成・編集'],
    ]) {
      expect(screen.getByText(scope).closest('li')).toHaveTextContent(label);
    }
    expect(m['oauth.consent.scope_feeds_read']({}, { locale: 'en' })).toBe('View feeds');
    expect(m['oauth.consent.scope_feeds_write']({}, { locale: 'en' })).toBe('Create and edit feeds');
  });
});
