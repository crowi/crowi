import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WIKI_GUIDELINES_MAX_LENGTH } from '@crowi/api-contract';
import { overwriteGetLocale } from '@paraglide/runtime.js';
import * as m from '@paraglide/messages.js';

const { useWikiGuidelines, useUpdateWikiGuidelines } = vi.hoisted(() => ({
  useWikiGuidelines: vi.fn(),
  useUpdateWikiGuidelines: vi.fn(),
}));
vi.mock('@/lib/use-wiki-guidelines', () => ({ useWikiGuidelines, useUpdateWikiGuidelines }));

import { WikiGuidelinesForm } from './wiki-guidelines-form';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  overwriteGetLocale(() => 'en');
});

function setup(data: { guidelines: string; source: 'default' | 'custom' }) {
  const mutateAsync = vi.fn().mockResolvedValue({ guidelines: '', source: 'default' });
  useWikiGuidelines.mockReturnValue({ data, isLoading: false, isError: false, refetch: vi.fn() });
  useUpdateWikiGuidelines.mockReturnValue({ mutateAsync, isPending: false, isError: false, error: null });
  render(<WikiGuidelinesForm />);
  return {
    mutateAsync,
    textarea: screen.getByRole('textbox') as HTMLTextAreaElement,
    save: screen.getByRole('button', { name: m['admin.wiki_guidelines.save']() }),
  };
}

describe('WikiGuidelinesForm', () => {
  it('shows the current text, the source, the count and the visibility notice', () => {
    const { textarea, save } = setup({ guidelines: 'abc', source: 'default' });
    expect(textarea.value).toBe('abc');
    expect(screen.getByText((text) => text.includes(m['admin.wiki_guidelines.source_default']()))).toBeTruthy();
    expect(screen.getByTestId('wiki-guidelines-count').textContent).toBe(`3 / ${WIKI_GUIDELINES_MAX_LENGTH}`);
    expect(screen.getByText(m['admin.wiki_guidelines.visibility_notice']())).toBeTruthy();
    // Unchanged from the loaded value: nothing to save.
    expect(save).toHaveProperty('disabled', true);
  });

  it('saves an edited text', async () => {
    const { textarea, save, mutateAsync } = setup({ guidelines: 'abc', source: 'custom' });
    fireEvent.change(textarea, { target: { value: 'abcd' } });
    expect(save).toHaveProperty('disabled', false);
    fireEvent.click(save);
    await waitFor(() => expect(mutateAsync).toHaveBeenCalledWith({ guidelines: 'abcd' }));
  });

  it('disables saving over the limit (counted by string length)', () => {
    const { textarea, save } = setup({ guidelines: 'abc', source: 'custom' });
    fireEvent.change(textarea, { target: { value: 'あ'.repeat(WIKI_GUIDELINES_MAX_LENGTH + 1) } });
    expect(save).toHaveProperty('disabled', true);
    expect(screen.getByText(m['admin.wiki_guidelines.too_long']())).toBeTruthy();
  });

  it("says a failed save in the reader's language, never in the words of the error", () => {
    overwriteGetLocale(() => 'ja');
    useWikiGuidelines.mockReturnValue({ data: { guidelines: 'abc', source: 'custom' }, isLoading: false, isError: false, refetch: vi.fn() });
    useUpdateWikiGuidelines.mockReturnValue({
      mutateAsync: vi.fn(),
      isPending: false,
      isError: true,
      error: new Error('Failed to update the wiki guidelines'),
    });
    render(<WikiGuidelinesForm />);
    expect(screen.getByRole('alert').textContent).toBe('方針の保存に失敗しました');
  });

  it('resets to the default by PUTting an empty string after confirmation', async () => {
    const { mutateAsync } = setup({ guidelines: 'abc', source: 'custom' });
    fireEvent.click(screen.getByRole('button', { name: m['admin.wiki_guidelines.reset']() }));
    expect(mutateAsync).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('button', { name: m['admin.wiki_guidelines.reset_confirm_action']() }));
    await waitFor(() => expect(mutateAsync).toHaveBeenCalledWith({ guidelines: '' }));
  });
});
