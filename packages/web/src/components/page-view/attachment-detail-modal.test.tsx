import * as m from '@paraglide/messages.js';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { formatAbsoluteDateTime } from '@/lib/date-utils';
import { makeAttachment } from '@/lib/test-utils/factories';
import { AttachmentDetailModal } from './attachment-detail-modal';

const removeLabel = m['page.attachments_remove']();
const downloadLabel = m['page.attachment_detail_download']();

const noopDelete = () => Promise.resolve();

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('AttachmentDetailModal', () => {
  it('renders nothing when attachment is null', () => {
    const { container } = render(
      <AttachmentDetailModal attachment={null} open={false} onOpenChange={() => {}} canDelete onDelete={noopDelete} isDeleting={false} />,
    );
    expect(container.firstChild).toBeNull();
  });

  it('shows an image enlarged with object-contain for an image attachment, sourced from originalUrl (not the display-priority canonical url)', () => {
    render(<AttachmentDetailModal attachment={makeAttachment()} open onOpenChange={() => {}} canDelete onDelete={noopDelete} isDeleting={false} />);
    const img = screen.getByRole('img', { name: 'diagram.png' });
    // feature-image-derivative-optimization Phase 2 §4 — the preview must
    // use `originalUrl`, which is deliberately a different string from
    // `url` in the fixture (`/original` suffix) so this assertion actually
    // proves the modal reads the right field rather than passing by
    // coincidence.
    expect(img.getAttribute('src')).toBe('/api/attachments/att-1/original');
    expect(img.getAttribute('src')).not.toBe('/api/attachments/att-1');
    expect(img.className).toContain('object-contain');
  });

  it('embeds a PDF in an iframe (with a fallback link) titled with the file name, both sourced from originalUrl', () => {
    const pdf = makeAttachment({
      fileName: 'spec.pdf',
      originalName: 'spec.pdf',
      fileFormat: 'application/pdf',
      url: '/api/attachments/att-2',
      originalUrl: '/api/attachments/att-2/original',
    });
    // The Dialog mounts into a portal on document.body, so query there.
    render(<AttachmentDetailModal attachment={pdf} open onOpenChange={() => {}} canDelete onDelete={noopDelete} isDeleting={false} />);
    // No enlarged <img> preview for a PDF. querySelector('img') is intentional: we are
    // checking for the HTML <img> preview element specifically — BoringAvatar SVGs also carry
    // role="img", so queryByRole('img') would produce false positives in the negative check.
    expect(document.body.querySelector('img')).toBeNull();
    // `iframe` has no ARIA role — querySelector is the only portable way to reach it.
    const iframe = document.body.querySelector('iframe');
    expect(iframe).not.toBeNull();
    expect(iframe?.getAttribute('src')).toBe('/api/attachments/att-2/original');
    expect(iframe?.getAttribute('title')).toBe('spec.pdf');
    // The fallback `<a>` (rendered as the iframe's React children, present
    // in the DOM regardless of whether jsdom "loads" the iframe) also uses
    // `originalUrl`.
    const fallbackLink = iframe?.querySelector('a');
    expect(fallbackLink?.getAttribute('href')).toBe('/api/attachments/att-2/original');
  });

  it.each([
    ['clip.mp4', 'video/mp4', 'VIDEO'],
    ['clip.webm', 'video/webm', 'VIDEO'],
    ['song.mp3', 'audio/mpeg', 'AUDIO'],
    ['sound.wav', 'audio/wav', 'AUDIO'],
  ])('plays %s with native controls sourced from originalUrl and keeps the download link', (fileName, fileFormat, tag) => {
    const media = makeAttachment({
      _id: 'att-m',
      fileName,
      originalName: fileName,
      fileFormat,
      url: '/api/attachments/att-m',
      originalUrl: '/api/attachments/att-m/original',
    });
    render(<AttachmentDetailModal attachment={media} open onOpenChange={() => {}} canDelete onDelete={noopDelete} isDeleting={false} />);
    const player = document.body.querySelector(tag.toLowerCase());
    expect(player?.getAttribute('src')).toBe('/api/attachments/att-m/original');
    expect(player?.hasAttribute('controls')).toBe(true);
    expect(player?.getAttribute('preload')).toBe('metadata');
    expect(player?.hasAttribute('autoplay')).toBe(false);
    expect(player?.getAttribute('aria-label')).toBe(fileName);
    expect(screen.getByRole('link', { name: downloadLabel }).getAttribute('href')).toBe('/api/attachments/att-m/original');
  });

  it('falls back to the unavailable notice when playback fails, and starts fresh for another attachment', () => {
    const first = makeAttachment({
      _id: 'att-a',
      fileName: 'a.mp4',
      originalName: 'a.mp4',
      fileFormat: 'video/mp4',
      originalUrl: '/api/attachments/att-a/original',
    });
    const second = makeAttachment({
      _id: 'att-b',
      fileName: 'b.mp4',
      originalName: 'b.mp4',
      fileFormat: 'video/mp4',
      originalUrl: '/api/attachments/att-b/original',
    });
    const { rerender } = render(<AttachmentDetailModal attachment={first} open onOpenChange={() => {}} canDelete onDelete={noopDelete} isDeleting={false} />);
    fireEvent.error(document.body.querySelector('video') as HTMLVideoElement);
    expect(document.body.querySelector('video')).toBeNull();
    expect(screen.getByText(m['page.attachment_detail_preview_unavailable']())).toBeTruthy();
    expect(screen.getByRole('link', { name: downloadLabel })).toBeTruthy();

    rerender(<AttachmentDetailModal attachment={second} open onOpenChange={() => {}} canDelete onDelete={noopDelete} isDeleting={false} />);
    expect(document.body.querySelector('video')?.getAttribute('src')).toBe('/api/attachments/att-b/original');
  });

  it.each(['video/quicktime', 'audio/ogg'])('does not preview %s', (fileFormat) => {
    const other = makeAttachment({ fileName: 'x.bin', originalName: 'x.bin', fileFormat });
    render(<AttachmentDetailModal attachment={other} open onOpenChange={() => {}} canDelete onDelete={noopDelete} isDeleting={false} />);
    expect(document.body.querySelector('video, audio')).toBeNull();
    expect(screen.getByText(m['page.attachment_detail_preview_unavailable']())).toBeTruthy();
  });

  it('shows a deleted uploader as the shared label with no @username', () => {
    const deletedUploader = makeAttachment({
      creator: { _id: 'u9', username: '', name: '', email: '', image: null, createdAt: '2026-01-01T00:00:00.000Z', deleted: true },
    });
    render(<AttachmentDetailModal attachment={deletedUploader} open onOpenChange={() => {}} canDelete onDelete={noopDelete} isDeleting={false} />);
    expect(screen.getByText(m['users.deleted_user']())).toBeTruthy();
    expect(screen.queryByText(/^@/)).toBeNull();
  });

  it('shows a file-type icon and no preview for other file types', () => {
    const zip = makeAttachment({ fileName: 'data.zip', originalName: 'data.zip', fileFormat: 'application/zip' });
    render(<AttachmentDetailModal attachment={zip} open onOpenChange={() => {}} canDelete onDelete={noopDelete} isDeleting={false} />);
    // No image / iframe preview for a generic file type. querySelector('img') is intentional:
    // we are checking for the HTML <img> preview element — BoringAvatar SVGs also carry
    // role="img", so queryByRole('img') would produce false positives here.
    expect(document.body.querySelector('img')).toBeNull();
    // `iframe` has no ARIA role — querySelector is the only portable way to reach it.
    expect(document.body.querySelector('iframe')).toBeNull();
    expect(screen.getByText(m['page.attachment_detail_preview_unavailable']())).toBeTruthy();
    // The file-type icon renders as an aria-hidden <svg> with no accessible role — querySelector is the only portable way.
    expect(document.body.querySelector('svg')).not.toBeNull();
  });

  it('shows file metadata: type, size, uploader and uploaded-at', () => {
    render(<AttachmentDetailModal attachment={makeAttachment()} open onOpenChange={() => {}} canDelete onDelete={noopDelete} isDeleting={false} />);
    expect(screen.getByText('image/png')).toBeTruthy();
    expect(screen.getByText('2.0 KB')).toBeTruthy();
    expect(screen.getByText('Alice')).toBeTruthy();
    expect(screen.getByText('@alice')).toBeTruthy();
    // Uploaded-at uses the locale-stable YYYY-MM-DD HH:mm formatter.
    expect(screen.getByText(formatAbsoluteDateTime('2026-05-01T09:30:00.000Z'))).toBeTruthy();
  });

  it('renders a download link pointing at originalUrl (not the display-priority canonical url) with a download attribute', () => {
    render(<AttachmentDetailModal attachment={makeAttachment()} open onOpenChange={() => {}} canDelete onDelete={noopDelete} isDeleting={false} />);
    const link = screen.getByRole('link', { name: downloadLabel });
    expect(link.getAttribute('href')).toBe('/api/attachments/att-1/original');
    expect(link.getAttribute('href')).not.toBe('/api/attachments/att-1');
    expect(link.hasAttribute('download')).toBe(true);
  });

  it('invokes onDelete after confirmation when the delete button is clicked', async () => {
    const onDelete = vi.fn().mockResolvedValue(undefined);
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    render(<AttachmentDetailModal attachment={makeAttachment()} open onOpenChange={() => {}} canDelete onDelete={onDelete} isDeleting={false} />);
    fireEvent.click(screen.getByRole('button', { name: removeLabel }));
    await waitFor(() => expect(onDelete).toHaveBeenCalledTimes(1));
    confirmSpy.mockRestore();
  });

  it('does not invoke onDelete when confirmation is cancelled', () => {
    const onDelete = vi.fn();
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    render(<AttachmentDetailModal attachment={makeAttachment()} open onOpenChange={() => {}} canDelete onDelete={onDelete} isDeleting={false} />);
    fireEvent.click(screen.getByRole('button', { name: removeLabel }));
    expect(onDelete).not.toHaveBeenCalled();
    confirmSpy.mockRestore();
  });

  it('hides the delete button when canDelete is false', () => {
    render(<AttachmentDetailModal attachment={makeAttachment()} open onOpenChange={() => {}} canDelete={false} onDelete={noopDelete} isDeleting={false} />);
    expect(screen.queryByRole('button', { name: removeLabel })).toBeNull();
  });
});
