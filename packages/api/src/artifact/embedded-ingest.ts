/**
 * Ingest for an artifact uploaded as an attachment. It runs once, at upload: an attachment has no replace route, so
 * the stored bytes never change and delivery does not ingest again.
 */
import { readFile, stat, writeFile } from 'node:fs/promises';

import { embeddedArtifactMaxBytes } from './constants';
import { isCompleteArtifactDocument, wrapArtifactFragment } from './embedded-skeleton';
import { type ArtifactWriteFailure, ingestHtmlArtifact } from './ingest';
import type { ArtifactPolicySnapshot } from './policy';
import { AI_R01_BODY_TOO_LARGE } from './write-rejection';

export type EmbeddedArtifactIngestResult = { ok: true; bytes: Uint8Array; wrapped: boolean } | { ok: false; failure: ArtifactWriteFailure };

type EmbeddedArtifactSnapshot = Pick<ArtifactPolicySnapshot, 'allowWebFonts' | 'maxBytes'>;

const NOT_UTF8: ArtifactWriteFailure = { ruleId: 'AI-R03', reason: 'HTML_PARSE_ERROR', httpStatus: 400 };

export async function ingestEmbeddedArtifact(input: string, snapshot: EmbeddedArtifactSnapshot): Promise<EmbeddedArtifactIngestResult> {
  const wrapped = !isCompleteArtifactDocument(input);
  const document = wrapped ? wrapArtifactFragment(input.replace(/^\uFEFF/, '')) : input;
  const result = await ingestHtmlArtifact(document, {
    source: 'author',
    allowWebFonts: snapshot.allowWebFonts,
    maxBytes: embeddedArtifactMaxBytes(snapshot.maxBytes),
  });
  if (!result.ok) return { ok: false, failure: result.rejection };
  return { ok: true, bytes: result.bytes, wrapped };
}

/** Ingests the upload at `tmpPath` and, when accepted, replaces the file with the normalized bytes. */
export async function ingestEmbeddedArtifactFile(
  tmpPath: string,
  snapshot: EmbeddedArtifactSnapshot,
): Promise<{ ok: true; bytes: number } | { ok: false; failure: ArtifactWriteFailure }> {
  if ((await stat(tmpPath)).size > embeddedArtifactMaxBytes(snapshot.maxBytes)) return { ok: false, failure: AI_R01_BODY_TOO_LARGE };
  const raw = await readFile(tmpPath);
  let input: string;
  try {
    input = new TextDecoder('utf-8', { fatal: true }).decode(raw);
  } catch {
    return { ok: false, failure: NOT_UTF8 };
  }
  const result = await ingestEmbeddedArtifact(input, snapshot);
  if (!result.ok) return result;
  await writeFile(tmpPath, result.bytes);
  return { ok: true, bytes: result.bytes.byteLength };
}
