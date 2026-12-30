# @crowi/plugin-import-markdown

The data import source for a folder of Markdown files. It reads the files, the links and images between them and the files they refer to, and hands them to the import SDK, which seals them into a bundle. It reads only: it writes no database, storage or search index, and it opens no network connection. See [RFC-0030](https://github.com/crowi/crowi/blob/main/docs/rfcs/0030-data-import-plugin.md).

## Usage

The operator guide, from the folder to an applied import: [English](https://crowi.wiki/en/docs/operations/import-markdown-folder) / [日本語](https://crowi.wiki/ja/docs/operations/import-markdown-folder).

Add the package to your runner project and list it in `crowi.config.json`:

```json
{ "plugins": ["@crowi/plugin-import-markdown"] }
```

It adds only `CrowiPlugin.importer`. It has no configuration and no environment variables, and it does nothing when the server boots.

The input is a directory. Read a copy of the folder that nobody is editing: a file system copy is not an atomic snapshot, so the result is reported as `best-effort`. The listing and every file that was read are compared again at the end, and a change seen in between fails the run. A change that is undone between two comparisons cannot be seen.

## Selection

```json
{ "instance": "team-docs", "dataset": "main", "include": ["**/*.md", "images/**"], "exclude": ["drafts/**"] }
```

- `instance` and `dataset` are required and name the source. Together with each file's relative path they are its identity, so keep them stable, and do not put a URL, an absolute path, a credential or a time in them. Renaming a file makes it a new page.
- `include` and `exclude` are optional lists of relative globs using `*`, `**` and `?`, matched with Node's `path.posix.matchesGlob` (on macOS, wildcard parts ignore case). Without `include` every regular file is selected, dotfiles included. A file is selected when an include matches it and no exclude does. A folder is skipped whole when an exclude is its path or its path followed by `/**`. `.git` is always left out.

## What becomes what

- `.md` and `.markdown` files are pages. A folder's `index.md`, or else its `README.md`, is that folder's portal page. A folder without one gets no page of its own, and the pages under it are reported as having a missing parent.
- A relative link or image that names a selected file becomes a reference to that page or to an attachment of the linking page. The name must match in case. It may differ in Unicode normalization only when no file is written exactly as the link says and exactly one file matches. Percent-encoding is decoded once per path segment. Nothing outside the selected files is ever looked up.
- A linked image (`[![alt](src)](href)`) is rewritten as `<a><img></a>` so that both addresses are kept. Everything else in the body stays byte for byte, front matter included.
- Authors, dates, permissions and history are not in the source, and are reported as diagnostics.

## Limits

- Symlinks that are not excluded, special files, names that are not UTF-8 or contain a backslash, and Markdown files without a stem stop the run.
- A URL with user information, or with a known authentication parameter in its query, stops the run. Remove it from the source. Other secrets in text or attachments are not detected.
- Bodies, attachments, paths and the memory kept about the file list have the limits of the bundle format (`IMPORT_LIMITS` in `@crowi/import-contract`). If the folder does not fit, read it as several selections.
- Comments, tags, Git history, operating system permissions, front matter metadata, wikilinks and aliases, site generator templates, MDX, zip archives and resuming from a checkpoint are not supported.

## Writing an import plugin

This package is meant to be read as an example. The path of one run:

1. **Descriptor** (`src/index.ts`). The default export is a `CrowiPlugin` with an `importer`: `sourceKind`, `adapter`, `contractVersions`, `inputs`, `check` and `read`. The types come from `@crowi/plugin-api`; the runtime errors and helpers from `@crowi/import-contract`.
2. **`check`** validates the selection (`parseSelection` in `src/folder.ts`) and the source, and returns the source identity and provisional capabilities. A refusal is one blocking diagnostic with a fixed code and `source: null`. Keep it small: the SDK bounds the size of what `check` returns, so do not list per-item diagnostics there.
3. **`read`** validates again, takes its own inventory (`scanFolder`) and builds the whole page graph first (`buildPageIndex`), so that links can be resolved while pages are sent one at a time.
4. **Refs and records.** A ref is `encodeBundleRef(kind, id)`, where the id is stable in the source (a file's key) or a digest of a natural key (`derivedRef`). Send `page`, `revision`, `policy` and `attachment` records, and say what the source does not know with `diagnostic` records.
5. **Links** (`src/references.ts`). `enumerateBodyDestinations` lists everything a body points at; the adapter only says what each one means (`LinkEvidence`), and `classifyBodyDestination` makes the record. `validateBodyDestinations` checks the result before anything is sent. A revision's links follow it, in order.
6. **The sink.** Await every `sink.record` and `sink.blob` before the next call. `sink.blob` takes an async iterable, so an attachment is never held whole. `sink.diagnostic` buffers, with a bound, so send many diagnostics with `sink.record`.
7. **Failures** are `ImportSourceFailureError` with a fixed code. The SDK drops every message, so never rely on one, and turn file system errors into codes where they happen, including inside a blob's iterable.
8. **The end.** Return the final capabilities, the gap diagnostics and `zeroWork`. The SDK then checks the bundle and runs the caller's `validateCandidate` before sealing it.

The tests (`src/*.test.ts`) run the real `prepareImport` against temporary folders and read the sealed bundle back with `readManifest`, `verifyBundleFiles` and `readRecords`.
