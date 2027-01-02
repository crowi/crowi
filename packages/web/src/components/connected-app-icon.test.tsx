import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { AI_SERVICE_HOSTS } from '@/lib/ai-service-hosts';
import { ConnectedAppIcon } from './connected-app-icon';

afterEach(cleanup);

const draw = (props: { clientId?: string; host: string | null }) => {
  const { container } = render(<ConnectedAppIcon {...props} />);
  // Gradient ids differ per instance.
  return container.innerHTML.replace(/_r_\w+_/g, 'ID');
};
const fallback = () => draw({ host: 'other.example.com' });

describe('ConnectedAppIcon', () => {
  it('gives every preset AI service and every app Crowi ships its own icon', () => {
    const icons = [
      ...AI_SERVICE_HOSTS.map(({ host }) => draw({ host })),
      ...['crowi-ios', 'crowi-cli', 'crowi-mcp'].map((clientId) => draw({ clientId, host: null })),
      fallback(),
    ];
    expect(new Set(icons).size).toBe(icons.length);
  });

  it('shows the plain icon for a host or an id it does not know', () => {
    for (const host of ['evil-claude.ai', 'claude.ai.example.com', 'constructor']) expect(draw({ host })).toBe(fallback());
    expect(draw({ clientId: 'toString', host: null })).toBe(fallback());
  });

  it('never takes the icon of a Crowi app when the client has a host', () => {
    expect(draw({ clientId: 'crowi-ios', host: 'other.example.com' })).toBe(fallback());
  });
});
