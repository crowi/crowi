# @crowi/plugin-import-confluence

A data import source for Crowi 2.x: it reads the current published content of selected Confluence Cloud spaces or pages over the REST API and hands it to the import SDK as a bundle. The package is private and is not published.

## Scope

- Pages with their hierarchy, the homepage, non-page items (folder, whiteboard, database, embed) as placeholder pages, the current version of each body, people, dates, every current attachment and the links between them.
- Not read: Data Center and Server, past versions, permissions and restrictions, blog posts, comments, labels, drafts, archived and trashed content, the internal data of whiteboards, databases and embeds, and external URLs.
- Only what the authenticated account can see is read. Restricted pages the account can see are included; who may read them afterwards is decided by the import plan.

## Selection and credentials

The locator is `https://<site>.atlassian.net` or the same with `/wiki`. The selection is

```json
{ "instance": "example-wiki", "dataset": "handbook", "email": "migration@example.com", "roots": [{ "kind": "space", "id": "10" }] }
```

`roots` are space or page IDs. The API token is passed as the credential `token`; use a token without scopes. `--report-out` writes a diagnostic file that holds no content.

## Basis and what is unverified

The requests and responses follow the official documentation:

- REST API v2: https://developer.atlassian.com/cloud/confluence/rest/v2/
- REST API v1 (users, attachment download): https://developer.atlassian.com/cloud/confluence/rest/v1/
- Basic auth: https://developer.atlassian.com/cloud/confluence/basic-auth-for-rest-apis/
- Storage format: https://confluence.atlassian.com/doc/confluence-storage-format-790796544.html

Nothing has been checked against a real Confluence Cloud site. The response fixtures in `src/test-fixtures.ts` are made by hand from these descriptions, with made-up names, addresses and tokens; the tests send no request outside the process.

The points below are not confirmed. The current behavior is a working assumption, and the diagnostic file shows where a real site differs.

| # | Unconfirmed | Current behavior | What the diagnostic file shows |
| --- | --- | --- | --- |
| U1 | The host a download redirects to | `api.media.atlassian.com`, or a DNS name ending in `.atlassian.com` or `.atl-paas.net`; anything else stops | a successful request `file.media` or `file.atlassian`; otherwise the shape field `location.*` |
| U2 | Whether a download passes through the same site | the `/wiki/download/attachments/` path of the page only, as a 200 or one 302 | request `attachments.downloadSite`; `location.path:site` |
| U3 | Whether the v2 attachment ID works in the v1 download path | the ID as v2 returned it; three or more confirmed attachments all failing stops after the bodies | request `attachments.download` status 404; field `attachments.unavailable` |
| U4 | Whether the bytes match `fileSize`, and how long a signed URL lives | the sizes must match; a 401 or 403 of the file is asked for once more | the reason of `file.media` / `file.atlassian` (`file_length`, `file_headers`, `status`) |
| U5 | The spelling of `_links.next` and the `Link` header | only the `cursor` is taken | shape field `links.next` |
| U6 | The `type` values of a direct children listing | an unknown type becomes a placeholder page and is not walked | shape field `results[].type` (`enum`); conversion category `block` |
| U7 | Whether items without pages directly below a space can be listed | only what the homepage and the pages lead to is found | diagnostic `coverage_limit`; compare the tree on both sides |
| U8 | The shape of storage bodies in practice (user references, time, emoticons, comments, ADF) | the storage converter's rules; what does not fit gets a visible substitute | conversion kinds `ri:user:*` and the element results |
| U9 | The storage of a live doc | read like a page; an empty body gets a notice | conversion property `subtype:live` |
| U10 | The shapes of same-site URLs in bodies | only the forms below are matched by ID | the `import.link.unresolved_*` counts |
| U11 | Whether a failed authentication answers anonymously instead of 401 | the principal is checked at the start and the end | shape field `type` of `users.current` (`enum`) |

Same-site URLs matched by ID: `/wiki/spaces/<key>/pages/<id>[/<slug>]`, `/wiki/pages/viewpage.action?pageId=<id>` and `/wiki/download/attachments/<pageId>/<filename>`.

## Diagnostics

All codes are `import.confluence.<suffix>`.

| Suffix | Meaning |
| --- | --- |
| `coverage_limit` | only what the account can see was read; hidden pages are not counted |
| `snapshot_limit` | the source was not read as one atomic snapshot |
| `missing_permission`, `missing_permissions_scope` | the access rules of the source were not requested |
| `missing_history` | only the current version is imported |
| `missing_author`, `missing_dates`, `date_precision` | an author or a date is missing, or a time was rounded down to milliseconds |
| `person_attributes` | an attribute of some people is missing (the reason is on each person) |
| `missing_parent`, `missing_homepage` | a parent or a homepage cannot be read |
| `hierarchy_projection`, `path_shortened` | a page was moved under the homepage, or a path was shortened or a title replaced |
| `body_conversion` | part of a body is written in another form, or removed (credential URLs) |
| `oversized_file`, `unavailable_file` | an attachment is not imported |
| `omitted_data` | a confirmed item (such as an archived child) is not imported |
| `unavailable_page_data` | a kind of data that is not read, with an unknown count |
| `empty_space` | a selected space has no current page |

URLs carrying credentials (user info or an authentication query parameter) are removed from bodies, titles and names, and the run goes on. The credentials of the run and the authentication values of signed download URLs stop the run if they appear in what would be written.
