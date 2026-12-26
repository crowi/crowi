import type { FeedResponseDefinition } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { FeedDefinitionPanel } from './feed-definition-panel';

const user = (id: string, name: string) => ({ id, username: id, name });

const values = (match: unknown[]) => {
  const definition = { schemaVersion: 1, match, exclude: [], sort: { by: 'updatedAt', dir: 'desc' } } as unknown as FeedResponseDefinition;
  const { container } = render(<FeedDefinitionPanel definition={definition} visibility="private" />);
  // The last row is the visibility, not a condition.
  return Array.from(container.querySelectorAll('dd'), (node) => node.textContent).slice(0, -1);
};

describe('FeedDefinitionPanel condition values', () => {
  it('shows only the paths, one to a line, noting the mode only when it is that page alone', () => {
    expect(values([{ field: 'path', op: 'prefix', values: ['/a/', '/b/'] }])).toEqual(['/a//b/']);
    expect(values([{ field: 'path', op: 'glob', values: ['/user/*/memo'] }])).toEqual(['/user/*/memo']);
    expect(values([{ field: 'path', op: 'exact', values: ['/a'] }])).toEqual([`/a${m['feeds.view.this_page_only']()}`]);
  });

  it('runs people, roles and the reader together, keeping what a hidden role means', () => {
    const [value] = values([{ field: 'author', users: [user('u1', 'Sato'), user('u2', 'Kato')], roles: [{ hidden: true }], viewer: true }]);

    expect(value).toBe(`Sato、Kato、${m['feeds.roles.hidden']()}、${m['feeds.builder.viewer']()}`);
  });

  it('writes a relative period as one phrase', () => {
    expect(values([{ field: 'updatedAt', after: { within: '14d' } }])).toEqual([m['feeds.view.within']({ period: `14 ${m['feeds.builder.time_unit_d']()}` })]);
  });

  it('names who a restricted feed is shared with when the server says, and only the choice otherwise', () => {
    const audience = { users: [{ id: 'u1', username: 'ito', name: '伊藤 大輔' }], roles: [{ id: 'r1', name: '開発チーム' }, { hidden: true as const }] };
    const definition = { schemaVersion: 1, match: [], exclude: [], sort: { by: 'updatedAt', dir: 'desc' } } as unknown as FeedResponseDefinition;
    const owner = render(<FeedDefinitionPanel definition={definition} visibility="restricted" audience={audience} />);
    for (const text of [m['feeds.builder.role_chip']({ name: '開発チーム' }), m['feeds.roles.hidden'](), '伊藤 大輔']) {
      expect(owner.container).toHaveTextContent(text);
    }
    owner.unmount();

    const reader = render(<FeedDefinitionPanel definition={definition} visibility="restricted" />);
    expect(reader.container).toHaveTextContent(m['feeds.builder.visibility_restricted']());
  });
});
