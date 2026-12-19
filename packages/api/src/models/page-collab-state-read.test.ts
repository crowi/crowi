import { Types } from 'mongoose';
import { readRawPageRowForAuthorization } from 'src/models/page';
import { crowi } from 'src/test/setup';

/**
 * A Page's stored collaborative-editing state can grow to megabytes. Only the realtime editor needs it, so the
 * authorization read (run for every page view and every attachment served) and ordinary model reads leave it on
 * the server; the editor asks for it explicitly.
 */
describe('reading a Page leaves its collaborative-editing state behind unless asked', () => {
  const pageId = new Types.ObjectId();
  const state = Buffer.alloc(64 * 1024, 7);

  beforeAll(async () => {
    await crowi
      .model('Page')
      .collection.insertOne({ _id: pageId, path: '/collab-state-read/page', status: 'published', grant: 1, yjsState: state, yjsCheckpointAt: new Date() });
  });

  it('the authorization read does not load it', async () => {
    const row = (await readRawPageRowForAuthorization(crowi, pageId)) as Record<string, unknown> | null;
    expect(row).not.toBeNull();
    expect(Object.keys(row ?? {})).not.toContain('yjsState');
    expect(Object.keys(row ?? {})).toContain('yjsCheckpointAt');
  });

  it('the realtime editor gets it when it asks', async () => {
    const row = (await readRawPageRowForAuthorization(crowi, pageId, { collabState: true })) as Record<string, unknown> | null;
    const stored = row?.yjsState as { buffer: Uint8Array } | undefined;
    expect(stored?.buffer.length).toBe(state.length);
  });

  it('a model read does not load it', async () => {
    const Page = crowi.model('Page');
    const doc = await Page.findById(pageId);
    expect(doc).not.toBeNull();
    expect(doc?.yjsState === undefined).toBe(true);
    const lean = await Page.findById(pageId).lean<Record<string, unknown>>();
    expect(Object.keys(lean ?? {})).not.toContain('yjsState');
  });
});
