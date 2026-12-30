# @crowi/plugin-import-notion

The data import source for Notion. It reads the pages, databases and data sources under the roots you name through the Notion API (version `2026-12-01`), together with their people, dates, properties and uploaded files, and hands them to the import SDK, which seals them into a bundle. It only reads Notion, and it writes no database, storage or search index of Crowi. See [RFC-0030](https://github.com/crowi/crowi/blob/main/docs/rfcs/0030-data-import-plugin.md).

It is built from the official Notion documentation and has not been checked against a real Notion workspace.

## Usage

The operator guide, from the connection to an applied import: [English](https://crowi.wiki/en/docs/operations/import-notion) / [日本語](https://crowi.wiki/ja/docs/operations/import-notion).

The package is private and not published to npm, so it cannot be added to your own runner project or the slim image. It is included only in the official full image and in a build from this repository, where `crowi.config.json` lists it:

```json
{ "plugins": ["@crowi/plugin-import-notion"] }
```

It adds only `CrowiPlugin.importer`. It has no configuration and no environment variables, and it does nothing when the server boots.

The input is `--input-kind api --input https://api.notion.com/v1`. The credentials file holds `{ "token": "..." }`, the token of an internal connection or a personal access token. The connection needs the Read content capability. Read comments and user information (including email) are optional, and what they would give is reported as missing without them. Add the connection to the roots; what it cannot see is not imported.

```bash
crowi-admin import prepare @crowi/plugin-import-notion --input-kind api --input https://api.notion.com/v1 \
  --selection ./work/selection.json --credentials ./work/credentials.json --out ./work/bundle
crowi-admin import check ./work/bundle
```

Then plan, apply and verify as for any source (see the operator guide).

## Selection

```json
{ "instance": "soumu-notion", "dataset": "guide", "roots": [{ "kind": "page", "id": "00000000-0000-4000-8000-000000000001" }] }
```

- `instance` and `dataset` are required and name the source. Keep them stable for the same workspace and selection, and do not put a URL, credential or time in them.
- `roots` has one or more `{ "kind": "page" | "database" | "data_source", "id": "<UUID>" }`.
- `workspaceId` is optional and is checked against the workspace of the token.

## Limits

- Only the current version is read, and access settings are not available from the API.
- The text of comments, icons, covers, database views and the live behaviour of formulas, relations, rollups and automations are not migrated. Files at external URLs are not downloaded, attachments over 50 MiB are skipped with a diagnostic, and one data source may hold at most 10,000 rows.
- A read cannot be resumed. The run fails, and nothing is sealed, when something changes between the walk and the final comparison, or when a named root cannot be read.
- A place that cannot be converted becomes a visible line, and a diagnostic says so.

## Unverified behaviour

The test responses (`src/api-fixtures.ts`) are built by hand from the examples of the official reference and are not verified against the running service. The documentation leaves these points open, and the current handling is provisional:

| # | Open point | Current handling |
| --- | --- | --- |
| U1 | How folders appear in the block tree | Detected in the Markdown answer; a placeholder line, the content is not read |
| U2 | Hosts, redirects and compression of file URLs | Only known Notion and S3 hosts are downloaded; redirects and unknown lengths fail |
| U3 | Telling apart signed embeds of uploaded files from other embeds | Every embed with credentials in its URL is a placeholder line |
| U4 | Whether a duplicated synced block returns its children | Without children, the original block's children are read |
| U5 | Responses for views of linked databases | 400, 404, empty `data_sources` and partial objects become a placeholder line |
| U6 | The shape of `database_parent` of wiki databases | The walked path is used |
| U7 | Parents of pages inside folders, meeting notes and custom pages | The walked path is used and a missing parent is reported |
| U8 | Whether a custom page has a body and a page ID | A placeholder line; it is not read as a page |
| U9 | Reading meeting notes sections and transcript sizes | A placeholder line when unreadable; a limit stops the run |
| U10 | Partial user objects without capabilities | `Notion user <ID>` |
| U11 | Real responses that differ from the OpenAPI types | A wrong list frame stops the run; a wrong payload becomes a placeholder line |
