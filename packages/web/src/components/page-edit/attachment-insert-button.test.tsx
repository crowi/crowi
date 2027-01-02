import * as m from '@paraglide/messages.js';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeAttachment } from '@/lib/test-utils/factories';

const { mutateAsync } = vi.hoisted(() => ({ mutateAsync: vi.fn() }));
vi.mock('@/lib/use-attachments', () => ({ useAddAttachment: () => ({ mutateAsync, isPending: false }) }));

import { AttachmentInsertButton } from './attachment-insert-button';

const URL = '/api/attachments/att-1';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function pick(file: File) {
  const onInsert = vi.fn();
  const onError = vi.fn();
  const { container } = render(<AttachmentInsertButton pageId="page-1" onInsert={onInsert} onError={onError} />);
  fireEvent.change(container.querySelector('input[type="file"]') as HTMLInputElement, { target: { files: [file] } });
  return { onInsert, onError };
}

const smallFile = () => new File([new Uint8Array(4)], 'f');

describe('AttachmentInsertButton', () => {
  it.each([
    ['audio/mpeg', `@[audio](${URL})`],
    ['audio/wav', `@[audio](${URL})`],
    ['video/mp4', `@[video](${URL})`],
    ['video/webm', `@[video](${URL})`],
    ['video/quicktime', `[f](${URL})`],
    ['application/pdf', `[f](${URL})`],
    ['image/png', `![f](${URL})`],
  ])('inserts the snippet for %s', async (fileFormat, snippet) => {
    mutateAsync.mockResolvedValueOnce(makeAttachment({ originalName: 'f', fileFormat, url: URL }));

    const { onInsert } = pick(smallFile());

    await waitFor(() => expect(onInsert).toHaveBeenCalledWith(snippet));
  });

  it('sends a file over 5 MB and reports why the server refused it', async () => {
    mutateAsync.mockRejectedValueOnce(new Error('Request body exceeds the upload limit'));

    const { onError, onInsert } = pick(new File([new Uint8Array(6 * 1024 * 1024)], 'big.mp3', { type: 'audio/mpeg' }));

    await waitFor(() => expect(onError).toHaveBeenCalledWith('Request body exceeds the upload limit'));
    expect(mutateAsync).toHaveBeenCalledTimes(1);
    expect(onInsert).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalledWith(m['edit.attach_failed']());
  });
});
