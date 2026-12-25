import * as m from '@paraglide/messages.js';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CreatePageDialog } from './create-page-dialog';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/lib/use-auth', () => ({ useAuth: () => ({ user: { username: 'ann' } }) }));
vi.mock('@/lib/use-page-path-candidates', () => ({ usePagePathCandidates: () => ({ data: { prefixes: [], existingPaths: [] } }) }));

afterEach(cleanup);

const openDialog = () => {
  render(<CreatePageDialog defaultDir="/docs" trigger={<button type="button">open</button>} />);
  fireEvent.click(screen.getByRole('button', { name: 'open' }));
  return screen.getByRole('textbox', { name: m['create_page.input_aria']() });
};

describe('CreatePageDialog path completion', () => {
  it('cycles the candidates with Tab', () => {
    const input = openDialog();
    fireEvent.keyDown(input, { key: 'Tab' });
    expect(input).toHaveValue('/');
  });

  it.each([{ isComposing: true }, { keyCode: 229 }])('leaves the typed path alone for a Tab that belongs to the IME (%o)', (ime) => {
    const input = openDialog();
    fireEvent.keyDown(input, { key: 'Tab', ...ime });
    expect(input).toHaveValue('/docs/');
  });
});
