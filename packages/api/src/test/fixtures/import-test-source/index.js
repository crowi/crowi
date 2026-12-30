'use strict';

/**
 * An import source for the tests of `crowi-admin import`. It needs no package, so a temporary runner project can load a
 * copy of it. `selection.mode` picks what it does; every failing mode puts the credential and the input locator where
 * the CLI must not repeat them.
 */
const fs = require('node:fs');
const path = require('node:path');

const NAME = '@crowi/plugin-import-test-source';

const capabilities = {
  pages: { permissions: 'complete', history: 'available' },
  attachments: { permissions: 'complete' },
  consistency: { snapshot: 'point-in-time', basis: ['Read from a fixed copy'] },
  checkpoint: 'resumable',
};

const secretText = async (request) => `${await request.credentials('token')} ${request.input.locator} SENTINEL-source-body`;
/** For what the SDK keeps: it refuses a value that carries the credential. */
const kept = (request) => `${request.input.locator} SENTINEL-source-body`;

const diagnostic = (id, secret, rest) => ({
  kind: 'diagnostic',
  id,
  code: 'import.test.excluded',
  message: secret,
  severity: 'blocking',
  information: 'missing',
  subject: 'other',
  scope: 'selection',
  sourceLocation: secret,
  disposition: 'blocking',
  decisionScope: 'extraction-loss',
  ...rest,
});

const importer = {
  sourceKind: 'test',
  adapter: { name: NAME, version: '1.0.0' },
  contractVersions: ['1.0'],
  inputs: ['directory', 'api'],

  async check(request) {
    const { mode } = request.selection ?? {};
    const secret = await secretText(request);
    if (mode === 'print') {
      console.log(secret);
      console.warn(secret);
      console.error(secret);
      process.stdout.write(secret);
      process.stderr.write(secret);
      process.emitWarning(secret);
    }
    if (mode === 'check-throws') throw new Error(secret, { cause: new Error(secret) });
    if (mode === 'check-blocked') {
      return {
        source: null,
        capabilities,
        diagnostics: [diagnostic('test:denied', kept(request), { code: 'import.source.access_denied', information: 'none', decisionScope: 'none' })],
      };
    }
    return { source: { instance: 'test', dataset: 'test' }, capabilities, diagnostics: [] };
  },

  async read(request, sink) {
    const { mode, marker } = request.selection ?? {};
    const secret = await secretText(request);
    if (mode === 'read-throws') throw new Error(secret);
    if (mode === 'stray-rejection') Promise.reject(new Error(secret));
    if (mode === 'stray-exception') {
      setTimeout(() => {
        throw new Error(secret);
      }, 0);
      await new Promise(() => {});
    }
    if (request.checkpoint === null) {
      const claims = { capabilities, gaps: [], zeroWork: true };
      await sink.checkpoint({ identity: { dataset: 'test' }, cursor: 1, completedScope: {}, claims });
      if (mode === 'wait') {
        if (marker) fs.writeFileSync(marker, 'saved');
        await new Promise((_resolve, reject) => {
          request.signal.addEventListener('abort', () => reject(new Error(secret)), { once: true });
        });
      }
    }
    const diagnostics = mode === 'blocking' ? [diagnostic('test:excluded', kept(request), {})] : [];
    return { capabilities, diagnostics, gaps: [], zeroWork: true };
  },
};

const hook = () => fs.writeFileSync(path.join(__dirname, 'hook-called'), 'called');

module.exports.default = {
  name: NAME,
  version: '1.0.0',
  importer,
  registerStorage: hook,
  registerSearch: hook,
  registerAuth: hook,
  registerNotifier: hook,
  registerMailSender: hook,
  registerRenderer: hook,
  registerHooks: hook,
  registerRoutes: hook,
  onInstall: async () => hook(),
};
