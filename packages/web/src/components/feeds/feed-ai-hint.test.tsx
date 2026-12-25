import * as m from '@paraglide/messages.js';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { nextLinkMockModule } from '@/lib/test-utils/mocks';
import { FeedAiHint } from './feed-ai-hint';

vi.mock('next/link', () => nextLinkMockModule());

const renderHint = () => render(<FeedAiHint />);
const copyButton = () => screen.getByRole('button', { name: m['feeds.builder.ai_copy']() });

describe('FeedAiHint', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('copies the example and links to the MCP setup', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    renderHint();

    await act(async () => fireEvent.click(copyButton()));

    expect(writeText).toHaveBeenCalledWith(m['feeds.builder.ai_example']());
    expect(screen.getByRole('status')).toHaveTextContent(m['page.code_copied']());
    expect(screen.getByRole('link', { name: m['feeds.builder.ai_setup_link']() })).toHaveAttribute('href', '/me');
    expect(copyButton()).toHaveAttribute('type', 'button');
  });

  it('says why it could not copy', async () => {
    vi.stubGlobal('navigator', {});
    renderHint();

    await act(async () => fireEvent.click(copyButton()));

    expect(screen.getByRole('status')).toHaveTextContent(m['common.copy_unavailable']());
  });
});
