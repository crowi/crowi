import type { RenderActor } from '@crowi/plugin-api';

import type { RevisionRenderMeta } from 'src/repository/revision-repository';

export type RevisionRenderInput = Readonly<{
  storedMeta?: RevisionRenderMeta;
  storedAst?: unknown;
  body: string;
  actor: RenderActor;
  storedRendererVersion?: string;
  pageId: string;
}>;

export type RevisionRenderArtifacts = Readonly<{
  meta?: RevisionRenderMeta;
  renderedAst?: unknown;
  renderedAstArtifactKey?: string;
}>;

export type ComputeRevisionRenderArtifacts = (input: RevisionRenderInput) => Promise<RevisionRenderArtifacts>;
