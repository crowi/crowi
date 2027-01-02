# @crowi/plugin-api

Type-only contract for Crowi 2.0 plugins. A Crowi plugin is an ordinary
npm package that default-exports an object satisfying the `CrowiPlugin`
type from this package; the runtime loads it via `await
import('<plugin-name>')` at boot and calls each `register*` callback it
implements. See
[RFC-0001](https://github.com/crowi/crowi/blob/main/docs/rfcs/0001-plugin-architecture.md)
for the full design and the
[plugin development guide](https://crowi.wiki/en/docs/develop/plugins-developing)
for a walkthrough.

> **Stability**: `@crowi/plugin-api` is versioned together with Crowi: Crowi 2.0.0 ships `@crowi/plugin-api@2.0.0`, Crowi 2.1.0 ships `2.1.0`, and so on. The API stability guarantee starts at `2.0.0`. Pre-release versions and extension points documented as not yet stable (such as `registerHooks`) are not covered. Within `2.x` the contract only grows: a plugin that works on a Crowi 2.x release keeps working on every later 2.x release. A plugin that uses an API added in Crowi 2.y declares that floor in its peer dependency (for example `"@crowi/plugin-api": "^2.1.0"`). Breaking changes to the contract come only with Crowi 3.0.

## Minimal plugin

```ts
import type { CrowiPlugin } from '@crowi/plugin-api';

const myPlugin: CrowiPlugin = {
  name: '@example/crowi-plugin-mystorage',
  version: '0.1.0',

  registerStorage: (registry, ctx) => {
    registry.register('mystorage', {
      put: async (key, body, meta) => ({ key }),
      get: async (key) => { throw new Error('not implemented'); },
      delete: async (key) => {},
    });
  },
};

export default myPlugin;
```

`name` must match the npm package name — it doubles as the namespace
prefix for this plugin's config rows (`plugin:<name>:*`) and per-page
metadata (`page.metadata['<name>']`).

### A source importer (`importer`)

A plugin becomes a source for data import by declaring `importer`. It needs no `register*` hook. The import preparation in `@crowi/import-contract` calls `check`, then `read`, and writes what `read` sends to a bundle directory. It does not open a target Crowi, and nothing of the target reaches the plugin. The server never calls `check` or `read`.

The SDK exports the types. The error classes are runtime values of `@crowi/import-contract`, so an adapter that throws them declares that package in its own `dependencies`. `importer` is new in Crowi 2.2, so declare `"@crowi/plugin-api": "^2.2.0"` as the peer dependency floor.

This example reads an empty synthetic dataset:

```ts
import { ImportCheckpointInvalidError } from '@crowi/import-contract';
import type { CrowiPlugin, ImportCapabilities, ImportCapability, ImportCheckpointState } from '@crowi/plugin-api';

const capabilities: ImportCapabilities = {
  pages: { permissions: 'absent', history: 'unavailable' },
  attachments: { permissions: 'absent' },
  consistency: { snapshot: 'point-in-time', basis: ['the dataset is a constant of the adapter'] },
  checkpoint: 'resumable',
};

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

const plugin: CrowiPlugin = {
  name: '@example/crowi-plugin-source',
  version: '0.1.0',
  importer: exampleImporter,
};

export default plugin;
```

What the adapter is responsible for:

- `adapter.name` is a stable name of the package (the npm name is recommended). `adapter.version` identifies the reading implementation and its checkpoints, independently of the package version.
- Loading the package runs its module top level, and nothing else. Do not depend on anything a `register*` hook or `onInstall` sets up: take what you need from `input`, `selection` and `credentials`. The package is trusted code; this interface does not sandbox it.
- Ask for a secret with `request.credentials(name)`, and await it before you call the sink. Never put a secret in the selection, a record, a diagnostic, checkpoint state or a log. Strip user information and authentication parameters from URLs, download signed attachment URLs as bytes, and do not keep tokens or cookies. The core refuses a value that holds a credential it supplied, but it cannot recognise a secret you obtained yourself or one you transformed.
- Await every `record`, `blob` and `checkpoint` before the next call. A reader that does not await its sends breaks the contract: the run fails, and if the late call arrives while the bundle is being sealed, the bundle may have to be extracted again into a new directory.
- Send a blob before the attachment record that uses its descriptor. Stream it; do not read all pages or attachments into memory, and bound your own concurrent fetches.
- Stop when `request.signal` aborts, and close your connections and files in `finally`.
- Report what you could not read with a diagnostic, and a fixed failure with `new ImportSourceFailureError(code)`. Never present a failed read as an empty or complete result.
- Declare `checkpoint: 'resumable'` only if you can tell that the source, the principal, the scope and the data behind a cursor are unchanged. Keep `identity`, `cursor`, `completedScope` and `claims` in the state, verify `identity` before the first output, and throw `ImportCheckpointInvalidError` when you cannot continue. After a resume, do not send again what the checkpoint already covers, and return claims for the whole selection, not only for what was left. If you cannot do this, declare `checkpoint: 'none'`.

### Optional storage reads (`openRead`)

A `StorageDriver` may also implement `openRead(key)` to let core answer
conditional (`304`, `HEAD`) and byte-range (`206`) requests without reading the
whole object. It returns a `StorageReadSnapshot` (`size`, `version`,
`read(range?)`, `close()`) pinned to the object it found:

- `version` is opaque and must be unique across every location the driver can be
  pointed at (root path, bucket, prefix, ...) and key; opening the same object
  again must give the same value. Core adds the driver's registered name itself.
- `read()` returns that version in full, `read({ start, end })` the inclusive
  range, at most once per snapshot. Reject with an `Error` whose `code` is
  `'STORAGE_READ_VERSION_MISMATCH'` when the version changed or the range cannot be
  honoured; core then falls back to the whole object through `get`.
- `close()` is idempotent and also releases an unconsumed stream.
- Return `null` (or leave `openRead` out) when you cannot guarantee the version,
  size and native range read. Core then serves the whole object through `get`
  exactly as before.

## Authoring a config schema

A plugin declares its configurable values with `configSchema`, a Zod
object schema. The admin UI at `/admin/plugins` walks this schema to
auto-generate a config form, encrypt `@sensitive`-marked fields at
rest, and render `@action`-marked fields with a button.

This package's `peerDependencies` declares `zod: "^4"` — that is the
correct **npm package** to install, because the zod v4 package is the
one that ships a `zod/v3` compat subpath. What `peerDependencies`
cannot express is *which entry point* to import from, and that part
matters:

```ts
// Correct — the v3 compat shim that the v4 package ships.
import { z } from 'zod/v3';

// Wrong — compiles and type-checks, but fails at plugin boot.
import { z } from 'zod';
```

`CrowiPlugin.configSchema` is typed against `zod/v3`'s `z.ZodObject`,
and every runtime helper that reads a plugin's config schema
(`@sensitive` / `@action` marker detection, the admin form field
serializer, `listSensitiveKeys()`) introspects the `zod/v3` internal
shape (`_def.typeName`, `_def.values`, `.description`, …). A schema
built from the top-level `zod` (v4) API has a different internal shape
and none of that introspection can see through it — most importantly,
`@sensitive` fields stop being detected, and the value they guard would
be written to and read from storage as plaintext.

To turn that silent failure mode into a loud one, `PluginManager`
validates every plugin's `configSchema` at boot and throws if it wasn't
built from `zod/v3`:

```
Plugin '<name>' declares configSchema built with the top-level 'zod' (v4) API.
Import from 'zod/v3' instead — @crowi/plugin-api's config-schema introspection
requires the zod v3 compat shape (see @crowi/plugin-api README).
```

If you hit this error, the fix is always the same: change the `zod`
import for the file that builds `configSchema` (and `pageMetadataSchema`,
if you use it) to `import { z } from 'zod/v3'`. No other code needs to
change — `zod/v3`'s `z.object()` / `z.string()` / etc. API surface is
what every first-party Crowi plugin already uses.

```ts
import { z } from 'zod/v3';
import type { CrowiPlugin } from '@crowi/plugin-api';

const myPlugin: CrowiPlugin = {
  name: '@example/crowi-plugin-mystorage',
  version: '0.1.0',

  configSchema: z.object({
    endpoint: z.string().url().describe('Storage endpoint URL'),
    accessKey: z.string().describe('@sensitive Access key'),
  }),

  registerStorage: (registry, ctx) => {
    const config = ctx.config<{ endpoint: string; accessKey: string }>();
    // ... build the driver using config
  },
};

export default myPlugin;
```

## Post-save connectivity verification (`verifyConfig`)

A plugin whose config change needs a real connectivity/permission check (a storage bucket, a search cluster, …) can implement `verifyConfig`. The runtime calls it once after an admin save has already persisted and `reconfigure` has already run — never before, and never as a condition for the save itself:

```ts
import type { CrowiPlugin, PluginConfigVerificationSnapshot, PluginConfigVerificationOptions, PluginConfigVerificationResult } from '@crowi/plugin-api';

const myPlugin: CrowiPlugin = {
  // ...

  verifyConfig: async (
    snapshot: PluginConfigVerificationSnapshot,
    options: PluginConfigVerificationOptions,
  ): Promise<PluginConfigVerificationResult> => {
    const config = snapshot.config<{ endpoint: string; accessKey: string }>();
    try {
      await probeMyBackend(config);
      return { status: 'ok' };
    } catch (err) {
      return { status: 'failed', reason: classifyMyError(err) };
    }
  },
};
```

A few things make this different from every other `register*` / `reconfigure` callback:

- **Snapshot, not `PluginContext`.** `verifyConfig` receives a `PluginConfigVerificationSnapshot` — a read-only, point-in-time view of this plugin's own config (and any declared, `exposesConfigToDependents` dependency's config), frozen at the moment the triggering save was about to persist. It is NOT the live `PluginContext`: there is no `setConfig`, `model`, `state`, or `pageMetadata` on it, and calling `snapshot.config()` later never reflects a different admin request's save that lands while your hook is still running.
- **Fans out to dependents.** If plugin B `requires` plugin A and B implements `verifyConfig`, saving A's config also re-verifies B (same affected-set walk `reconfigure` uses). B's hook only sees A's dependency config if A also set `exposesConfigToDependents: true`.
- **Non-blocking, always.** A failing (or throwing, or never-resolving) `verifyConfig` never fails the save — the save already succeeded by the time this hook runs. `options.timeoutMs` (currently 10 seconds) is a NOTICE the caller stops waiting on your promise after, not a cancellation signal: there is no `AbortSignal` anywhere in this contract, and none is threaded down into any `StorageDriver` call your hook makes. Design your hook's own I/O with a bounded retry/attempt policy (e.g. a single attempt, no retries) so it settles well within that budget on its own.
- **Result is a closed, safe union.** Return `{ status: 'ok' }` or `{ status: 'failed', reason }`, where `reason` is one of `'unreachable' | 'auth-failed' | 'resource-missing' | 'write-denied' | 'unknown'`. Never put raw SDK error text, a stack trace, an endpoint, or credential material anywhere in the result (or in anything you log) — the runtime reports this straight to the admin API response. Anything your hook returns outside this shape is normalized to `{ status: 'failed', reason: 'unknown' }` by the caller, so prefer an honest `'unknown'` yourself over guessing a more specific reason you can't actually confirm.
- **Optional.** A plugin with no `verifyConfig` is completely unaffected — no extra work at boot or save time, no entry in the response's `verificationResults`.
- **Instance-local, not cluster-wide.** The runtime calls `verifyConfig` on whichever api process handled the save request and reports only that process's outcome. It never coordinates with other replicas, so a result reflects reachability/permissions from that one instance at that moment — not the deployment as a whole. If your hook's I/O (network reachability, IAM/role assumption, DNS) can differ between replicas, document that for operators; don't imply a passing result means every replica can reach the backend.

## See also

- [Plugin development guide](https://crowi.wiki/en/docs/develop/plugins-developing) —
  the full walkthrough (markers, `adminPlacement`, `configI18n`,
  `PluginContext`, dependency plugins, renderer plugins).
- [RFC-0001: Plugin architecture](https://github.com/crowi/crowi/blob/main/docs/rfcs/0001-plugin-architecture.md)
