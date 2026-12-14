/**
 * Shared by the two embedded artifact route suites. Lives outside any `*.test.ts` file because two test files
 * importing from each other would register each other's `describe` blocks twice.
 */
import { DEFAULT_ARTIFACT_MAX_BYTES } from 'src/artifact/constants';
import { app, crowi } from 'src/test/setup';
import { bearerAuthHeaders } from 'src/test/test-helpers';
import request from 'supertest';

export const ARTIFACT_ORIGIN = 'https://artifacts.test';

/** Separate-origin delivery. The spy is undone by jest's `restoreMocks`; the config row by the suite's snapshot restore. */
export const enableArtifactDelivery = async (maxBytes: number = DEFAULT_ARTIFACT_MAX_BYTES): Promise<void> => {
  jest.spyOn(crowi, 'getArtifactDeliveryEnv').mockReturnValue({ artifactOrigin: ARTIFACT_ORIGIN, crowiOrigin: 'http://localhost:13001' });
  await crowi.getConfigService().saveConfig('crowi', { 'artifact:policy': { sameOriginEnabled: false, allowWebFonts: false, maxBytes } });
};

export const uploadAttachment = (
  token: string,
  pageId: string,
  content: string | Buffer,
  opts: { artifact?: boolean; filename?: string; contentType?: string } = {},
) => {
  const req = request(app).post(`/api/pages/${pageId}/attachments`).set(bearerAuthHeaders(token));
  if (opts.artifact ?? true) req.field('artifact', 'true');
  return req.attach('file', Buffer.from(content), { filename: opts.filename ?? 'widget.html', contentType: opts.contentType ?? 'text/html' });
};
