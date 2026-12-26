import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { sha256Token, VALID_ARTIFACT_HTML } from 'src/test/artifact-fixtures';

import { DEFAULT_ARTIFACT_MAX_BYTES } from './constants';
import { prepareArtifactDelivery } from './delivery';
import { ingestEmbeddedArtifact, ingestEmbeddedArtifactFile } from './embedded-ingest';
import type { ArtifactPolicySnapshot } from './policy';

const snapshot: ArtifactPolicySnapshot = {
  deliveryMode: 'separate-origin',
  artifactOrigin: 'https://artifacts.test',
  crowiOrigin: 'http://localhost:13001',
  writeEnabled: true,
  allowWebFonts: false,
  maxBytes: DEFAULT_ARTIFACT_MAX_BYTES,
};

describe('embedded artifact ingest', () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'crowi-embedded-ingest-'));
  });
  afterAll(() => rm(dir, { recursive: true, force: true }));

  it('AC-3: a wrapped fragment passes the real ingest, and the CSP names the skeleton style by its digest', async () => {
    const result = await ingestEmbeddedArtifact('<button>ok</button>', snapshot);
    if (!result.ok) throw new Error(`rejected: ${result.failure.ruleId} ${result.failure.reason}`);
    expect(result.wrapped).toBe(true);

    const delivery = prepareArtifactDelivery(Buffer.from(result.bytes).toString('utf8'), snapshot);
    if (!delivery.ok) throw new Error('delivery rejected the normalized document');
    const styleSrc = delivery.header.split(';').find((directive) => directive.trim().startsWith('style-src'));
    expect(styleSrc).toContain(`'${sha256Token(':root{color-scheme:light dark}')}'`);
  });

  it('does not wrap a complete document', async () => {
    const result = await ingestEmbeddedArtifact(`\uFEFF${VALID_ARTIFACT_HTML}`, snapshot);
    if (!result.ok) throw new Error('rejected');
    expect(result.wrapped).toBe(false);
    expect(Buffer.from(result.bytes).toString('utf8')).not.toContain('color-scheme:light dark');
  });

  it('replaces the file with the normalized bytes', async () => {
    const file = path.join(dir, 'ok');
    await writeFile(file, '<p>hi</p>');
    const result = await ingestEmbeddedArtifactFile(file, snapshot);
    const stored = await readFile(file);
    expect(result).toEqual({ ok: true, bytes: stored.byteLength });
    expect(stored.toString('utf8')).toContain('<p>hi</p>');
    expect(stored.toString('utf8')).toContain('crowi-artifact-style-digests-v1');
  });

  it('refuses bytes that are not UTF-8 and leaves the file alone', async () => {
    const file = path.join(dir, 'not-utf8');
    const raw = Buffer.from([0x3c, 0x70, 0x3e, 0xff, 0xfe]);
    await writeFile(file, raw);
    expect(await ingestEmbeddedArtifactFile(file, snapshot)).toMatchObject({ ok: false, failure: { ruleId: 'AI-R03', reason: 'HTML_PARSE_ERROR' } });
    expect(await readFile(file)).toEqual(raw);
  });
});
