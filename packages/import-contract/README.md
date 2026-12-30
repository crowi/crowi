# @crowi/import-contract

The bundle format of Crowi's data import: a directory that holds what an importer read from a source system, independent of the Crowi it will be imported into. This package has the wire types, runtime schemas, source reference encoding, limits, and the reader and writer of that directory. It needs no database and no Crowi server. The design is [RFC-0030](https://github.com/crowi/crowi/blob/main/docs/rfcs/0030-data-import-plugin.md).

## Layout

```
<bundle-dir>/
  manifest.json
  records/{person,role,roleMembership,page,revision,policy,attachment,link,diagnostic}.ndjson
  blobs/sha256/<first two digits>/<digest>
```

A sealed bundle holds exactly these entries: all nine streams (empty ones included), `blobs/sha256/` even when there is no blob, and only the blobs the manifest lists. Unknown files, symlinks and non-regular files are layout errors. Every name is fixed ASCII or a SHA-256 digest; source file names, titles and identifiers are only record values and never become paths.

- Each NDJSON record and the manifest are RFC 8785 (JCS) UTF-8 followed by one LF. An empty stream is zero bytes. A BOM, a duplicate key, CRLF, an empty line or a missing final LF is rejected.
- Numbers are safe integers, strings are Unicode scalar values, and dates are `YYYY-MM-DDTHH:mm:ss.sssZ` (UTC).
- `manifest.json` lists each stream's size, record count and SHA-256, and each blob's size. The bundle digest is the SHA-256 of the manifest bytes. Two extractions of the same data need not produce the same digest.
- `schemaVersion` and `contractVersion` are `1.0`. Version 1.0 defines no `requiredFeatures`, so any name there is refused. `extensions` are kept as they are and never change access, coverage, loss or completeness. Records are otherwise strict: an unknown field is rejected.

## Records

`ImportRecord` is the union of `PersonRecord`, `RoleRecord`, `RoleMembershipRecord`, `PageRecord`, `RevisionRecord`, `PolicyRecord`, `AttachmentRecord`, `LinkRecord` and `ImportDiagnostic`, discriminated by `kind`. Every record except a diagnostic has a `ref`. For membership, policy and link, which have no identifier in the source, the adapter uses `derived:` followed by the SHA-256 of the JCS array of the natural key.

Stream order is free except for revisions and links. The revisions of a page are contiguous, their ordinals start at 0 without gaps, and exactly one is current. The links of a revision come after it and before the next revision, ascending and without overlap; `location` is a UTF-16 code unit range of the body (end exclusive).

Diagnostics describe what is missing or was converted. A lossy or unknown value is never reported as `info`; data that is not imported at all (comments, tags, reactions, watches) is `subject: 'omitted-page-data'` and needs the operator's decision. A missing diagnostic is not proof that the source had nothing.

## Permissions

Policies and historical revision access record what was observed in the source. `complete` means the adapter knows the access of every relevant principal; `null` means unknown and `none` a confirmed denial. `partial` holds only the known part, so an import plan has to replace the unknown access. The one exception: a plan that can identify the source's records may let the operator adopt the signed-in range explicitly, under the conditions that plan defines. The format itself gives `partial` no other meaning. Whole-bundle validation cannot tell whether people or restrictions exist that never appeared in the source data.

## Source references

`encodeBundleRef(kind, sourceId)` writes `<kind>/<percent-encoded id>`: only `A-Z a-z 0-9 - . _ ~` stay as they are, every other UTF-8 byte is uppercase `%HH`. Identifiers are not Unicode-normalized. `qualifyRef`, `encodeQualifiedRef`, `canonicalRefBytes` and `sourceRefDigest` add the source instance and dataset.

## Writing a bundle

```ts
const writer = await BundleWriter.open(dir, input);
const descriptor = await writer.blob(fileStream);
await writer.record(record);
await writer.checkpoint({ version: 1, adapter: input.source.adapter, state });
await writer.seal(completion, validateBundleCandidate);
```

- Await every call before the next one. A failed call, an overlapping call or a cancel leaves the writer unusable and the directory unsealed; call `abort()` to release it.
- An attachment record is accepted only after `blob` returned its descriptor.
- `checkpoint` resolves only after the data it covers is on disk. `open(dir, input, { resume: true })` returns the directory to the last checkpoint and exposes it as `resumedCheckpoint`; writes after it are discarded. Resume only after the previous process has stopped. A missing or damaged checkpoint is refused, and nothing restarts from the beginning on its own.
- Call `seal` only after the source was read completely. It runs the physical checks and the validator you pass (`validateBundleCandidate`, see [Validating a bundle](#validating-a-bundle)), and publishes `manifest.json` last. If it stopped after writing `manifest.tmp`, run `BundleWriter.recoverSeal(dir, validateBundleCandidate)` instead of resuming.
- `import.bundle.seal_uncertain` means the manifest was published but the final directory sync failed. Check the bundle yourself; do not seal it again.

## Reading a bundle

`readManifest` checks the manifest and the layout, `readRecords` and `verifyBlob` check one file each, and `verifyBundleFiles` checks all of them including stream order. Records yielded by `readRecords` are provisional until the iteration ends normally. These are physical checks; `validateBundle` adds what no single record can tell.

## Validating a bundle

```ts
const report = await validateBundle({ kind: 'sealed', dir, signal });
if (report.status === 'invalid') show(report.issues);
```

`validateBundle` reads the manifest, checks the files (`preparing: false`) and then checks the whole bundle: duplicate and unresolved references, parent cycles, revisions, history access and order, policies, attachments and blobs, declared coverage, diagnostics, extraction decisions and every destination of every revision body. `validateBundleCandidate` runs the same function on the candidate the writer is about to publish and rejects with the first issue; warnings and decisions left for the import plan do not stop a seal. Open a sealed bundle with `validateBundle` again each time, before reading it for a plan.

A report has a `phase`:

- `manifest`: the manifest could not be read. `bundleDigest`, `capabilities`, `counts` and `blobCount` are `null`.
- `physical`: the files did not match the manifest or broke a schema. Only `bundleDigest` is known. Both of these hold exactly one issue, because nothing after the first damaged byte is trusted.
- `whole`: the files were sound. Up to 200 issues are collected (`issuesTruncated`), and `diagnosticCountsComplete` says whether every diagnostic was counted.

Defects (`issues`) are separate from `warnings`, `losses`, `requiredDecisions` (every diagnostic the import plan has to decide, never truncated) and `acceptedExtractionDecisions`, which a valid bundle can have. `warnings`, `losses` and `acceptedExtractionDecisions` show at most 200 entries and count the rest. A report holds identifiers, closed values and digests only: the source location and conversion policy of a diagnostic appear as SHA-256 digests (read the record itself for the text), and no body, address, e-mail, file name, message or reason is copied.

The index the validator builds is charged against `indexBudgetBytes` (default 512 MiB; bodies and link text are not kept). The writer's own set of written pages, and `IMPORT_LIMITS.indexBudgetBytes` that a plugin is told, stay at 64 MiB. When it does not fit, the report has the single issue `import.bound.exceeded` and nothing partial, and a candidate is not sealed. Extract a smaller selection, or reduce the links of the one page that is too large and extract again.

The test sources under `src/__fixtures__` (a paged API and an export folder, with invented data) are for this package's tests only: they are not exported, and no sealed bundle is committed beside them.

## Limits

`IMPORT_LIMITS` has the values: manifest 4 MiB, record line 10 MiB, body 8 MiB, blob 50 MiB, selection and checkpoint state 64 KiB, checkpoint file 5 MiB, JSON depth 64, 32,768 nodes per record and 524,288 per manifest or checkpoint. Exceeding one fails the whole operation; nothing is truncated. When the index budget is exceeded, extract a smaller selection.

`parseCanonicalJson` reads the canonical form this package writes. For JSON a person or another tool wrote (whitespace, any key order), use `parseBoundedJson(bytes, maxBytes, maxNodes)`: it refuses invalid UTF-8, a BOM, duplicate keys (compared after unescaping), depth, node and byte overruns before parsing, and accepts only safe integers. `guardBoundedJson` applies the same structural checks and returns the text, for source files that hold fractions or large numbers; parse it yourself. Both are for bounded input only; they are not a schema check.

## Links in page bodies

A migrated link must not quietly open something else, so every destination of every revision body is recorded and classified.

1. The adapter converts the source to Markdown and removes secrets.
2. `enumerateBodyDestinations(body)` lists every destination: Markdown links, images and definitions (unused ones too), `a[href]` / `img[src]` / `iframe[src]` of the HTML the sanitizer keeps, `[[wikilinks]]`, raw-space links and `@mentions`. Code blocks and inline code are not read. Each has a `location` (UTF-16 range of the body as given), `expectedText`, the written `raw` value with the `query` / `fragment` of the address (before any percent decoding), and the `address` the renderer reads. If one cannot be tied to one place in the body it fails with `import.link.unlocated_destination`; rewrite that part and run again.
3. If ranges overlap, rewrite the body so that they do not. Compute `bodySha256` from the final body.
4. `classifyBodyDestination(revision, destination, evidence)` returns the `LinkRecord` and, when unresolved, an `ImportDiagnostic` that asks for a decision. Write them to the bundle after their revision, by ascending `location.start`.
5. Before sealing, call `validateBodyDestinations(revision, links)` for every revision, including ones with no link. It parses the body again and fails on a missing, extra, shifted or overlapping record, or a classification that contradicts its destination.

Code that rewrites bodies calls `enumerateBodyRewriteSites(body)` instead. Its `sites` are the same destinations in the same order, each with what a rewrite replaces (the URL, label, title and identifier tokens, the whole element of an `iframe`, the references that use a definition) and the text it shows. `rendered` lists what every way of showing the page puts on screen, `tables` and `codeRanges` where those are, so that a rewritten body can be read the same way and compared. A token that cannot be tied to one place is `null` (title tokens: an empty array); it does not fail the listing, and the rewriting code decides whether that stops it. All locations are UTF-16 offsets of the body as given.

Adapters that write bodies from a source share these: `renderAtoms` (with `plainAtom`, `renderLink`, `renderImage`, `escapeText`, `codeSpan`) writes source strings so that they read back as the same characters and reports each destination to a `MarkdownSink`; `MarkdownWriter` builds lines inside lists and quotes and `joinBodies` concatenates bodies; `normalizeSourceText` and `startsWithScheme` hold the rules for source strings and reserved schemes. `linkBodyDestinations(revision, written, evidenceFor)` runs steps 2 to 5 and refuses a body whose destinations differ from the ones written; `sourceDiagnostic` builds an adapter's diagnostic.

### Evidence

- A stable ID counts only once the source instance and dataset of its evidence are shown to match `manifest.source.instance` / `dataset` (the API endpoint, export origin, site and context path, and aliases the source itself states). The same number on another site is `external`, or unresolved, never a local candidate. Resolve relative URLs against the referring page's source URL first. A missing target is not replaced by another with the same name.
- A relative export file name is resolved against the referring file's directory (`.` / `..`) and must match a collected file exactly. Percent decode once per segment; `+` stays unless the source format says otherwise. Do not match on a base name.
- A title matches only within its source namespace, all exact matches as candidates; an unknown namespace means no candidate. People are resolved by the source's user ID, never by name or e-mail.
- A relative (`./`, `../`) wikilink address is the spelling of a page name: do not decode it or split it at `?`. For an absolute (`/`) one, split at `#` and `?` and decode the path once, as page URLs are decoded. The source has no wikilink syntax, so `[[…]]` that was not a link there becomes inline code or unresolved.

### How to write the body

- Point at the source with ordinary Markdown links and images or the three HTML attributes. Leave no source-only tags such as `<page>` or `ac:link`; Crowi shows unknown tags as text.
- Keep the source address (with secrets removed) as the destination of an unresolved reference: the report shows `destination.raw`. Where the source has no address, write a percent-encoded one whose scheme names the kind (`confluence-title:SPACE/Title`), and do not claim `external`. Never invent a `/` or relative address.
- Avoid overlaps: `[![alt](src)](href)` becomes `<a href="href"><img src="src" alt="alt"></a>`, and a `[[…]]` inside link text moves out.
- Where a destination is unlocated, use `<https://…>` or an inline link, write escapes and character references of that paragraph as plain characters, or put text that must not be a construct in inline code.
- An `@word` that was not a mention (`@types/node`) is one in Crowi: make it inline code or an unresolved (`unsupported`) record.

### Writing into Crowi

The importer receives the checked revision, its link records, the decisions on unresolved ones and the manifest's source. It takes `kind`, `definitionUses` and `address` from `enumerateBodyDestinations` again (matched on `location.start`) and the `query` / `fragment` from the record.

- `source` is replaced once all pages, people and attachments are mapped. The source query (`pageId=…`) is dropped; the fragment stays only when the target has a matching heading or anchor, otherwise the loss is reported.
- `external` stays only after the destination origin and scheme checks.
- `unresolved` is not applied without a decision. Approved, the visible text and the address become inline code, `@name` of a mention too; HTML loses the attribute and keeps its text. Before removing a definition, turn every reference to it into text, or a later definition with the same label would open something else.
- Rewrite from the largest `location.start` downwards, then list the result again and check that only destinations it wrote or approved external ones remain. Backlink detection also reads addresses in code and `[/path]`: check that the text made non-linking does not create backlinks.

## Fetching from a service

An adapter that reads a service over HTTPS uses `createSourceHttp`, so that all of them space, retry, bound and fail the same way.

```ts
const http = createSourceHttp({
  origin: 'https://api.example.com',
  routes: [{ method: 'GET', path: /\/v1\/pages\/[0-9a-f]{32}/ }],
  headers: { Authorization: `Bearer ${key}` },
  minIntervalMs: 350,
  maxJsonBytes: 4 * 1024 * 1024,
  maxJsonNodes: IMPORT_LIMITS.jsonNodes,
  signal,
});
const page = await http.json({ path: `/v1/pages/${id}`, numbers: 'text' });

const file = await http.openFile({ url, allowedHosts: ['files.example.com'], maxBytes, expectedBytes });
try {
  await writer.blob(file.bytes());
} finally {
  await file.cancel();
}
```

- `json` and `redirectLocation` send `headers` to `origin` only, and only for a method and whole pathname listed in `routes`. `path` must be exactly the pathname that is sent; the query goes in `query`. A `POST` is retried like a `GET`, so list only endpoints that read. `numbers: 'text'` keeps every number as a `NumberLiteral` of its original spelling.
- `redirectLocation` returns the target of a 302 without following it. It can be a signed URL: never write it to a log, a diagnostic or a record. Fetch it with `openFile`.
- `openFile` sends `Accept-Encoding: identity` and nothing else, never `headers`, to an `https:` URL on the default port whose host is in `allowedHosts`, and follows no redirect. A compressed response is accepted only with `expectedBytes`, because a truncated one looks complete. `bytes()` can be read once; always `cancel()` in a `finally`.
- Request starts are `minIntervalMs` apart. An attempt times out after 30 seconds (API) or 300 seconds (file). 429, 5xx, network failures and timeouts are retried up to 5 times, waiting for `Retry-After` or else 1, 2, 4, 8 and 16 seconds; a `Retry-After` over 300 seconds fails at once. Nothing is retried once `bytes()` has started.
- `jsonPage` is `json` plus `nextLink`, the URI reference of the first `rel="next"` link of the `Link` header, or `null`. It is neither resolved nor checked: check where it points before following it.
- `openRoute` sends a `GET` of an allowed route of `origin` with `headers`, `Accept: */*` and `Accept-Encoding: identity`, and follows no redirect. A 200 gives a `SourceFile` under the same header and length rules as `openFile`; a 302 gives the resolved `Location`. It never takes a URL of another origin, so `headers` never leave `origin`.
- `runtime` replaces `fetch`, the clock and the sleep in tests.

Every failure is a `SourceHttpError`, an `ImportSourceFailureError` that adds only the HTTP `status` (or `null`) and `reason`, a fixed word for where the request failed. `access_denied` is an API 401 or 403; `invalid_response` a request the routes do not allow or a response that is not the expected JSON; `result_limit` a size over its bound; `read_failed` everything else. Translate by `status` where the service means something more, such as a 404 on the selected root or a 403 on an expired signed URL. An aborted `signal` is thrown as its `reason`.

The helper writes no logs, and its errors carry no URL, header, body or original exception. Keep it that way in the adapter: never log the key, a signed URL or an error `fetch` threw, which can quote a header value.

`urlCarriesCredential(address, extraParameters)` tells whether a URL found in source content has user info or an authentication query parameter; refuse such content with `import.source.credential_in_content`. `credentialUrlRanges(text, extraParameters)` finds such URLs in running text, for a source that replaces them by a notice.

## Observing a run without its content

`crowi-admin import prepare --report-out` writes a diagnostic file that holds no content of the source. A source reports what it does through `request.observe`, which is present only while such a file is made. It changes neither the result of `check` and `read` nor their failure code, and `observe` is used only during those two calls.

```ts
const observation: ImportObservationVocabulary = {
  requests: ['users.me', 'page.get', 'page.markdown', 'blocks.children', 'file.download'],
  fields: ['results', 'results[].id', 'results[].type', 'has_more', 'next_cursor'],
  kinds: {
    block: ['paragraph', 'heading_1', 'table', 'synced_block'],
    property: ['title', 'rich_text', 'people', 'relation'],
    macro: ['code', 'info', 'toc', 'jira'],
  },
  diagnostics: ['import.notion.body_conversion', 'import.notion.property_loss'],
};

const http = createSourceHttp({
  ...options,
  observe: request.observe,
  routes: [{ method: 'GET', path: /\/v1\/pages\/[0-9a-f-]{36}/, label: 'page.get' }],
});
await http.openFile({ url, allowedHosts, maxBytes, label: 'file.download' });

request.observe?.({ type: 'phase', phase: 'content' });
request.observe?.({ type: 'shape', request: 'blocks.children', field: 'results[].type', expected: 'string', problem: 'enum', value: block.type });
request.observe?.({ type: 'convert', category: 'block', kind: block.type, result: 'unsupported' });
```

- Declare `observation` as a module constant on the importer (the descriptor), never built from a response, the selection or the input. A test of the plugin should check that the descriptor lists what the constant holds. Every word outside the lists is counted as `other`. A plugin whose name does not start with `@crowi/` has no list used at all.
- `field` is the declared spelling of a path of the response, with arrays written `[]`; never a real index or key.
- `kind` may be the name the source uses for a type (an undeclared one becomes `other`). Never pass a title or a property name: for a property pass the name of its type.
- `count` is only the number of items the plugin handled, never a value of the source (an ID, a number, a size).
- Pass `request.observe` to `createSourceHttp` as it is: a function wrapping it gets no request events. The plugin does not make request events; label routes and file requests.
- Emit `shape` before failing on the shape of a response. `problem` is `type` (wrong type), `enum` (unknown value), `format` (bad spelling or format) or `inconsistent` (contradicts another value).
- Emit `phase` each time the work enters it; moving back and forth is fine, the times are added up.
- Do not let the presence of `observe` change what is read or how the read fails.

## Errors

Every failure of the bundle functions is an `ImportBundleError` with a stable `code`, a fixed message and a `context` of stream, line, ref, digest, field, limit or `offset` (a UTF-16 offset in a revision body). It never carries source content, paths or the original exception, and the library writes no logs.

## Protecting a bundle

Bodies, attachments, e-mail addresses, permissions, diagnostics and checkpoints are confidential.

- The writer creates directories as `0700` and files as `0600`, and refuses to resume a directory that group or others can reach. Reading does not change modes; protect a copied bundle yourself.
- Keep bundles, their copies and failed `.preparing/` directories where access is restricted, on a POSIX file system you administer. The format does not defend against a hostile local process and is not signed.
- An adapter must not put credentials into a bundle: remove user info, signed query parameters, cookies and tokens from URLs, and replace attachment download URLs with the bytes. Passwords, hashes, sessions and sharing tokens are never serialized. Known credential fields are rejected by the strict schemas, but free text is not scanned.
- Delete the source export, the bundle, failed directories and reports yourself once the migration is verified. The writer deletes nothing outside the bundle directory and never deletes a sealed bundle.
