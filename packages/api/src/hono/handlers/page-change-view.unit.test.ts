import type { GetPageChangeView } from 'src/service/page-change-view';

import { handlePageChangeView } from './page-change-view';

const actorId = 'e'.repeat(24);
const pageId = 'a'.repeat(24);
const baseRevisionId = 'b'.repeat(24);

const getter = () => jest.fn<ReturnType<GetPageChangeView>, Parameters<GetPageChangeView>>();

describe('page change view http handler', () => {
  it('rejects malformed ids without calling the service', async () => {
    const service = getter();
    const bad = (message: string) => ({ status: 400, body: { error: { code: 'INVALID_REQUEST', message } } });
    expect(await handlePageChangeView({ pageId: 'ABC', baseRevisionId, actorId }, service)).toEqual(bad('Invalid page id'));
    expect(await handlePageChangeView({ pageId, baseRevisionId: baseRevisionId.toUpperCase(), actorId }, service)).toEqual(bad('Invalid base_revision_id'));
    expect(service).not.toHaveBeenCalled();
  });

  it('answers 404 for a hidden page', async () => {
    const service = getter().mockResolvedValue({ kind: 'hidden' });
    expect(await handlePageChangeView({ pageId, baseRevisionId, actorId }, service)).toEqual({
      status: 404,
      body: { error: { code: 'PAGE_NOT_FOUND', message: 'Page not found' } },
    });
    expect(service).toHaveBeenCalledWith({ pageId, baseRevisionId, actorId });
  });

  it('maps the response fields and blocks one to one', async () => {
    const blocks = [{ kind: 'changed', node: { type: 'paragraph' }, marked: { type: 'paragraph' }, previous: { type: 'paragraph' }, inline: true }] as const;
    const service = getter().mockResolvedValue({
      kind: 'ok',
      body: { currentRevisionId: 'c'.repeat(24), rendererVersion: '9', mode: 'changes', reason: null, blocks, changedBlocks: 1 },
    });
    expect(await handlePageChangeView({ pageId, baseRevisionId, actorId }, service)).toEqual({
      status: 200,
      body: {
        page_id: pageId,
        current_revision_id: 'c'.repeat(24),
        base_revision_id: baseRevisionId,
        renderer_version: '9',
        mode: 'changes',
        reason: null,
        blocks: [...blocks],
        changed_blocks: 1,
      },
    });
  });
});
