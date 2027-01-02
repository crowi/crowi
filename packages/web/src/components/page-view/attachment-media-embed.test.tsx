import * as m from '@paraglide/messages.js';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeAttachment } from '@/lib/test-utils/factories';

const { useAttachment } = vi.hoisted(() => ({ useAttachment: vi.fn() }));
vi.mock('@/lib/use-attachments', () => ({ useAttachment }));

import { AttachmentMediaEmbed } from './attachment-media-embed';
import { InlineAttachmentProvider } from './inline-attachment-link';

const ID = 'a'.repeat(24);
const OTHER_ID = 'b'.repeat(24);
const HREF = `/api/attachments/${ID}`;

/** Nothing is near the viewport until a test says so. */
class FakeIntersectionObserver {
  static instances: FakeIntersectionObserver[] = [];
  constructor(private readonly callback: (entries: Array<{ isIntersecting: boolean }>) => void) {
    FakeIntersectionObserver.instances.push(this);
  }
  observe() {}
  disconnect() {}
  enter() {
    this.callback([{ isIntersecting: true }]);
  }
}

const enter = () => act(() => FakeIntersectionObserver.instances.forEach((observer) => observer.enter()));

const meta = (overrides: Record<string, unknown> = {}) =>
  makeAttachment({ originalName: 'clip.mp4', fileFormat: 'video/mp4', originalUrl: `${HREF}/original`, ...overrides });

const loaded = (data: unknown) => useAttachment.mockImplementation((id?: string) => ({ data: id ? data : undefined, isError: false }));

const embed = (attachmentId = ID, mediaKind: 'audio' | 'video' = 'audio') => (
  <InlineAttachmentProvider>
    <AttachmentMediaEmbed mediaKind={mediaKind} attachmentId={attachmentId} href={`/api/attachments/${attachmentId}`} />
  </InlineAttachmentProvider>
);

const renderNear = (mediaKind: 'audio' | 'video' = 'audio') => {
  const view = render(embed(ID, mediaKind));
  enter();
  return view;
};

const unavailable = () => screen.getByText(m['page.attachment_detail_preview_unavailable']());

beforeEach(() => {
  FakeIntersectionObserver.instances = [];
  vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe('AttachmentMediaEmbed', () => {
  it('takes the player kind from the real format, with originalUrl as the source and no autoplay', () => {
    loaded(meta());

    const { container } = renderNear('audio');

    const video = container.querySelector('video');
    expect(video?.getAttribute('src')).toBe(`${HREF}/original`);
    expect(video?.hasAttribute('autoplay')).toBe(false);
    expect(container.querySelector('audio')).toBeNull();
  });

  it('reads nothing until it comes near the viewport', () => {
    loaded(meta());

    const { container } = render(embed(ID, 'video'));

    expect(useAttachment).not.toHaveBeenCalledWith(ID);
    expect(container.querySelector('video, audio')).toBeNull();
    expect(screen.getByText(m['page.attachment_media_video']())).toBeInTheDocument();

    enter();
    expect(useAttachment).toHaveBeenCalledWith(ID);
    expect(container.querySelector('video')).not.toBeNull();
  });

  it('falls back to a plain link named after the kind when the attachment cannot be read', () => {
    useAttachment.mockReturnValue({ data: undefined, isError: true });

    renderNear('audio');

    const link = screen.getByRole('link', { name: m['page.attachment_media_audio']() });
    expect(link.getAttribute('href')).toBe(HREF);
    expect(unavailable()).toBeInTheDocument();
  });

  it('links the file name when the format cannot be played', () => {
    loaded(meta({ originalName: 'movie.mov', fileFormat: 'video/quicktime' }));

    const { container } = renderNear('video');

    expect(screen.getByRole('link', { name: 'movie.mov' }).getAttribute('href')).toBe(HREF);
    expect(unavailable()).toBeInTheDocument();
    expect(container.querySelector('video, audio')).toBeNull();
  });

  it('replaces a failing player with the message, and another attachment starts fresh', () => {
    loaded(meta());
    const view = renderNear('video');

    fireEvent.error(view.container.querySelector('video') as HTMLVideoElement);

    expect(view.container.querySelector('video')).toBeNull();
    expect(unavailable()).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'clip.mp4' }).getAttribute('href')).toBe(HREF);

    loaded(meta({ originalUrl: `/api/attachments/${OTHER_ID}/original` }));
    view.rerender(embed(OTHER_ID, 'video'));
    expect(view.container.querySelector('video')).not.toBeNull();
  });

  it('opens the detail view on a plain click on the file name, and leaves a Cmd click to the browser', () => {
    loaded(meta());
    renderNear('video');
    const link = screen.getByRole('link', { name: 'clip.mp4' });

    expect(fireEvent.click(link, { metaKey: true })).toBe(true);
    expect(screen.queryByRole('dialog')).toBeNull();

    expect(fireEvent.click(link)).toBe(false);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });
});
