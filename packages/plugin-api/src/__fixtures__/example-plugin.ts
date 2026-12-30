/**
 * Sanity fixture — a non-trivial plugin definition that exercises every
 * extension point and must compile against the public surface of
 * `@crowi/plugin-api`. This file is excluded from the published build
 * via the tsconfig `include` glob; it exists to fail type-check when
 * the contract regresses.
 *
 * Do not import from here at runtime.
 */

import { ImportCheckpointInvalidError } from '@crowi/import-contract';
import { z } from 'zod/v3';

import type { CrowiPlugin, ImportCapabilities, ImportCapability, ImportCheckpointState, ImportReadRequest, ImportSink } from '..';

const capabilities: ImportCapabilities = {
  pages: { permissions: 'absent', history: 'unavailable' },
  attachments: { permissions: 'absent' },
  consistency: { snapshot: 'point-in-time', basis: ['the dataset is a constant of the adapter'] },
  checkpoint: 'resumable',
};

/** An importer over an empty synthetic dataset; the README shows the same code. */
const exampleImporter: ImportCapability = {
  sourceKind: 'example',
  adapter: { name: '@crowi/example', version: '1' },
  contractVersions: ['1.0'],
  inputs: ['directory'],

  check: async (_request) => ({
    source: { instance: 'example-instance', dataset: 'empty' },
    capabilities,
    diagnostics: [],
  }),

  read: async (request, sink) => {
    const identity = 'empty-dataset-v1';
    if (request.checkpoint) {
      const state = request.checkpoint.state as unknown as ImportCheckpointState;
      if (state.identity !== identity) throw new ImportCheckpointInvalidError();
    } else {
      sink.diagnostic({
        kind: 'diagnostic',
        id: 'example:empty',
        code: 'import.example.empty_dataset',
        severity: 'info',
        message: 'The dataset has no pages.',
        information: 'none',
        subject: 'other',
        scope: 'selection',
        disposition: 'info',
        decisionScope: 'none',
      });
      await sink.checkpoint({
        identity,
        cursor: null,
        completedScope: { pages: 0 },
        claims: { capabilities, gaps: [], zeroWork: true },
      });
    }
    return { capabilities, gaps: [], zeroWork: true };
  },
};

/** The request and the sink carry nothing of the target Crowi. */
type TargetKeys = 'ctx' | 'crowi' | 'model' | 'pageId' | 'userId' | 'roleId' | 'authorized' | 'storageKey' | 'targetUrl' | 'writer' | 'dir';
type NoTargetKeys<T> = Extract<keyof T, TargetKeys> extends never ? true : false;
const sourceOnly: [NoTargetKeys<ImportReadRequest>, NoTargetKeys<ImportSink>] = [true, true];

function assertSourceOnly(request: ImportReadRequest, sink: ImportSink): void {
  // @ts-expect-error no model access
  void request.model;
  // @ts-expect-error no plugin context
  void request.ctx;
  // @ts-expect-error no target page
  void request.pageId;
  // @ts-expect-error no authorization decision
  void request.authorized;
  // @ts-expect-error no target storage key
  void sink.storageKey;
}

const examplePlugin: CrowiPlugin = {
  name: '@crowi/example',
  version: '0.0.0',
  requires: [],
  importer: exampleImporter,

  configSchema: z.object({
    region: z.string().describe('AWS region (e.g. ap-northeast-1)'),
    secretAccessKey: z.string().describe('@sensitive AWS secret access key'),
    enabled: z.boolean(),
  }),

  pageMetadataSchema: z.object({
    channel: z.string().optional(),
  }),

  registerStorage: (registry, ctx) => {
    ctx.log.info('registering example storage driver');
    registry.register('example', {
      put: async (key, _body, _meta) => ({ key }),
      get: async (_key) => {
        throw new Error('not implemented');
      },
      delete: async (_key) => {},
    });
  },

  registerSearch: (registry, _ctx) => {
    registry.register('example', {
      index: async (_doc) => {},
      remove: async (_id) => {},
      query: async (_q) => ({ total: 0, hits: [] }),
    });
  },

  registerAuth: (registry, _ctx) => {
    registry.register('example', {
      kind: 'credential',
      fields: [
        { name: 'username', label: 'Username', required: true },
        { name: 'password', label: 'Password', type: 'password', required: true },
      ],
      verify: async (_credentials) => ({ ok: false, reason: 'not implemented' }),
    });
  },

  registerNotifier: (registry, _ctx) => {
    registry.register('example', {
      send: async (_payload) => {},
    });
  },

  registerHooks: (events, ctx) => {
    events.on('page:created', (payload) => {
      ctx.log.info('page created', payload.path);
    });
  },

  registerRoutes: (scope, _ctx) => {
    // A self-authenticating inbound webhook (public — no Crowi session).
    scope.route('POST', '/events', (c) => c.json({ ok: true }), { auth: 'public' });
    // A Crowi-session-gated "Test connection" target (default = authed).
    scope.route('GET', '/test', (c) => c.json({ ok: true }));
  },

  onInstall: async (ctx) => {
    ctx.log.info('example plugin installed');
  },

  onUninstall: async (ctx) => {
    ctx.log.info('example plugin uninstalled');
  },
};

// Re-export to avoid "unused" warning. Pure type-checking fixture.
export { assertSourceOnly, exampleImporter, examplePlugin, sourceOnly };
