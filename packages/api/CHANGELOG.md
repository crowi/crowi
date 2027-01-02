# @crowi/api

## 2.1.0-rc.7

### Minor Changes

- 0c45018: Attached MP3 and WAV audio and MP4 and WebM video can now be played inside a page body, written as `@[audio](url)` or `@[video](url)`. Adding such a file from the editor, or through the MCP signed-URL upload, writes that notation. The editor's attach button no longer refuses files over 5 MB; it now follows the server's upload limit, as drag-and-drop and paste already did.

### Patch Changes

- 75ded56: Includes everything released in 2.0.15. Editing together on deployments with several servers is more reliable: a page's old text no longer mixes into a new one, unsaved edits survive when one server goes down, and a save goes through after someone on another server has saved. The editor opens with the page's text while Redis is unreachable. Attaching a WAV file from Firefox or Safari, or a zip file from Windows, is no longer refused, Mermaid diagrams keep their styles, and pages no longer stay hidden after an upgrade when the search server briefly refused the index mapping.
- 87370d7: An update from the API, the CLI or an AI tool that is refused because someone else saved first no longer leaves its text stored as a revision, which a page history repair could later list as if it had been saved.
- Updated dependencies [0c45018]
- Updated dependencies [75ded56]
  - @crowi/api-contract@2.1.0-rc.7
  - @crowi/collab@0.2.0-rc.3
  - @crowi/plugin-api@2.1.0-rc.7

## 2.1.0-rc.6

### Patch Changes

- 87c07dc: Includes everything released in 2.0.12. Moving pages together with their sub-pages is much faster, and a move interrupted partway, for example by a restart, now finishes when it is sent again instead of staying pending. Moving a page tree while keeping the page's current permissions now warns about the individual permissions of sub-pages that the move removes. The preview of `crowi-admin access-repair`'s `repoint-page` and `adopt-marker` shows how many active users can read the page under each target and whether it is readable through a link share, and names the policy of the page itself when it is too broken to be offered.
- ebc3a42: Includes everything released in 2.0.13. A move or rename that takes more than a couple of seconds no longer shows as failed: the dialog shows how many pages are done, the move continues if you close it or reload, and a move, trash, restore or permanent delete that the server stopped part-way is resumed automatically within about 90 seconds. When the server was killed while a page move or a permission change was updating the search index, the recovery listing and `crowi-admin rebuild search-work --repair` now find the pages left unreadable, so the change can be finished. On narrow screens, a folder's header shows its name in a smaller size without overlapping the buttons.
- 4b78658: Includes everything released in 2.0.14. Edits made together in the editor are no longer lost: an edit made just before closing the tab, just before a restart, or recovered after the server was killed now stays in the stored draft, and a page's text no longer appears twice. The server keeps running when Redis is unreachable or the database fails to record an edit while someone is typing. An editor that is open during the upgrade can still show the text twice once, so ask people to close the editor before you upgrade. Closing a dialog with the keyboard returns the focus to the button that opened it, a page's visibility can be changed with the Enter key again, and a user page creation that could never finish no longer stays in the admin recovery listing.
- Updated dependencies [4b78658]
  - @crowi/collab@0.2.0-rc.2
  - @crowi/api-contract@2.1.0-rc.6
  - @crowi/plugin-api@2.1.0-rc.6

## 2.1.0-rc.5

### Patch Changes

- 1cb1144: Includes everything released in 2.0.10. You can now always manage your own user page and every page below it, even when the wiki-wide default permissions are narrowed; after upgrading, the server updates existing user pages in the background. A single page with broken permission information no longer stops page creation, moves and permission changes across the whole wiki, and `crowi-admin access-repair` now starts on a wiki with a page that lost its access policy. The user page of an account activated during a large permission change is now finished by the server, running a CLI command again with the `--idempotency-key` it printed no longer fails now and then, and `ws` is updated to 8.23.4, which fixes several denial-of-service vulnerabilities reported in it. Update if your server can be reached by people you do not trust.
- aa905e9: Includes everything released in 2.0.11. A permission change that took longer than the browser waits no longer shows as failed while it is still running: the permission panel and the change review screen show its progress (pages done out of all), it keeps going if you close the screen, and it continues automatically after a server restart. Saving, moving or deleting a page no longer reads every backlink in the wiki; the server adds the index it needs when it starts. `crowi-admin access-repair` no longer quietly moves a page onto wider permissions: `repoint-page` and `adopt-marker` can point a page at its own policy, and a target that may let more people read the page needs `acknowledgeWiden` in the apply request. `adopt-marker` no longer fails on ordinary pages while blocking page creation and permission changes across the wiki; a repair stopped this way by 2.0.10 is finished by `resume`, or by applying the same request with the same idempotency key.
- @crowi/api-contract@2.1.0-rc.5
  - @crowi/plugin-api@2.1.0-rc.5

## 2.1.0-rc.4

### Patch Changes

- 9025b77: Saving the AI integrations policy no longer overwrites a change another administrator made in the meantime: the save is refused and the latest settings are shown. The client list and each user's authorized apps now say when the current policy stops a service. With the maximum access set to read only, approving a tool on your own computer also offers read only.
- cc64cb2: Updated `ws`, the WebSocket library used for realtime editing, presence and live notifications, to 8.23.4, which fixes several denial-of-service vulnerabilities reported in it (GHSA-w7p6-25gg-jppr, GHSA-rx28-c24h-x234, GHSA-25qv-j4h4-x525, GHSA-8862-65x6-997w). Update if your server can be reached by people you do not trust.
- 9025b77: Embedding an HTML file that starts with a comment works, reading a page section with a malformed page id answers "not found" instead of a server error, attachments served from storage without version support tell caches to check again before reuse, and the consent screen no longer says that an app with write access cannot read.
- ad92936: Includes everything released in 2.0.7: saved Artifact settings apply without a reload, and mongoose is updated to 9.13.6. Both were already in 2.1.0-rc.3.
- 0f34d06: Includes everything released in 2.0.8. MCP results no longer carry the email addresses of the people attached to a page, an app or CLI sign-in approved before a password reset can no longer be completed afterwards, the device sign-in screen shows the code and account with a warning, link cards connect only to addresses that passed the check for internal networks, and the API refuses oversized request bodies.
- 8971f22: Includes everything released in 2.0.9. The review screen of a proposed permission change says in words what approving it will do, a proposal waits for approval for 24 hours and one made with a token also appears in your in-wiki notifications, permission changes with many pages below them are much faster, saving a new page for the first time no longer shows "page not found" for a moment, and a changed profile picture or name shows everywhere without a reload.
- Updated dependencies [9025b77]
  - @crowi/api-contract@2.1.0-rc.4
  - @crowi/plugin-api@2.1.0-rc.4

## 2.1.0-rc.3

### Patch Changes

- 65365c4: Update the mongoose dependency to 9.13.6, which fixes a reported vulnerability in how it copies query and aggregate options (GHSA-5cx5-32j5-vrmm). Crowi never passes request data as those options.
- d6721ad: Muse can connect to the wiki over OAuth. Muse asks for a client ID when it adds a custom connector; enter `crowi-muse`, which the personal settings now show next to Muse. It works while an administrator allows the host `muse.ai`.
- Updated dependencies [65365c4]
- Updated dependencies [d6721ad]
  - @crowi/collab@0.2.0-rc.1
  - @crowi/api-contract@2.1.0-rc.3
  - @crowi/plugin-api@2.1.0-rc.3

## 2.1.0-rc.2

### Patch Changes

- bd0d05d: Includes the fix released in 2.0.6: "Mark all as read" now clears the unread mark on every notification as well as the badge.
- b391f24: The iOS app can now ask for the "propose page access changes" permission (`page-access:propose`) through the consent screen, so page managers can propose permission changes from the app and approve them in the in-app browser. The permission is only granted when the user allows it on the consent screen, and the server advertises it through `capabilities` in `GET /app/info`.
- Updated dependencies [b391f24]
  - @crowi/api-contract@2.1.0-rc.2
  - @crowi/plugin-api@2.1.0-rc.2

## 2.1.0-rc.1

### Patch Changes

- 0496c77: Includes the changes released in 2.0.5: rendered diagrams and link cards stay on screen when the service behind them is briefly down, and each screen downloads only its own texts, so the first load is smaller.
- @crowi/api-contract@2.1.0-rc.1
  - @crowi/plugin-api@2.1.0-rc.1

## 2.1.0-rc.0

### Minor Changes

- 669321c: Attachments are re-fetched far more cheaply. Images and files now carry an ETag and are revalidated against the current page permission on every request, so a browser that already has the file gets a body-less 304, and PDFs, video, audio and resumed downloads can fetch just the bytes they need with Range requests. MP4, WebM, MP3 and WAV attachments play (and seek) in the attachment detail view, with the original download always available. Local and AWS S3 storage support this; GCS and external storage plugins keep delivering the whole file. External storage plugins can opt in through the new optional `StorageDriver.openRead`. Reverse proxies must not compress raw attachment responses (the Caddy and nginx examples are updated).
- 45322fe: HTML artifacts can now be embedded in the text of a Markdown page. Store the HTML with `crowi attach add --artifact` or the MCP tool `crowi_embed_html`, which takes the HTML directly so that AI services without other access to the wiki can use it, put the returned line in the body as its own paragraph, and it runs there in an isolated sandbox, with buttons to open it full screen and to reload it. The HTML is validated at upload by the artifact rules, is limited to 256 KiB, and needs artifact delivery to be configured on the server.
- b7a4707: Administrators can let external MCP clients such as ChatGPT and Claude.ai connect over OAuth from the new "AI integrations" admin screen: turn the feature on, list the allowed client metadata hosts (one click for ChatGPT, Claude, Muse, Perplexity, Grok and Google Antigravity), and cap external access at read-only or read/write. A service on an allowed host connects as soon as a user consents, with no separate approval; administrators review the connected clients, see who is connected and revoke a client from the same screen. External access stays off until an administrator turns it on. Users see each connection's host and MCP resource under their OAuth sessions and can revoke it there. External clients always show a consent screen naming the client, its host and the signed-in account, where the user chooses read-only or read/write access (read/write covers changing pages and adding files); Crowi now publishes Protected Resource Metadata for the MCP URL and adds `iss` to authorization responses, issues a refresh token only to clients whose metadata document allows it, and no longer serves the public `/oauth/client-info` endpoint.
- eb294f6: Claude Code and the Codex CLI can now connect to a wiki's MCP server without an access token: the command shown in personal settings opens Crowi in the browser, where the user picks read only or read and write and approves. It works without any administrator setup, including on wikis where AI integrations are off, and the connection appears under Authorized apps as `MCP client (Claude Code, Codex, etc.)`. Its token only works for MCP and only for reading and writing pages and adding files. The wiki must be served over https (or opened on localhost); elsewhere personal settings explains why and shows the access token steps, which also remain available, folded, for CI and permission proposals. Personal settings also lists the AI services an administrator allowed, with how to add the MCP URL to each service's custom connector.
- 29ec2ba: AI agents and scripts can read a long markdown page one section at a time. `crowi toc <path-or-id>` lists the page's headings with their anchorIds and `crowi section <path-or-id> <anchor>` prints just that section, and the MCP tools `crowi_get_toc` and `crowi_get_section` do the same, backed by the new `GET /pages/section` route. Both refuse artifact (HTML) pages with the new `PAGE_CONTENT_TYPE_UNSUPPORTED` error, and a missing anchor answers `PAGE_SECTION_NOT_FOUND`.

### Patch Changes

- 73f3f28: Writing to a page someone is editing no longer reloads their editor. When an AI agent (MCP), the CLI or the API updates such a page, only that change is merged into the document being edited, unsaved typing stays, and the result is saved as one revision. A change that overlaps unsaved edits is refused with the new 409 `PAGE_LIVE_EDIT_CONFLICT` (`crowi update --force` does not override it); since reading the page again does not show those edits, the error names the lines being edited and the revision they are numbered in (also in `details`), so the change can be sent again around them, and a change that was applied but could not be saved answers the new 503 `PAGE_LIVE_WRITE_NOT_SAVED`, which is safe to send again. The editor shows such a write as it lands: the changed text is coloured in the writer's colour for 10 seconds with a name tag such as "alice's Claude Code", a notice says how many places changed and offers to show them, and the AI appears among the people on the page for 3 minutes. When an AI reads a page over MCP while its own user has that page open in the editor, only that user sees it among the people on the page.
- 6d770cc: An HTML artifact now says "Part of this content was blocked" above its frame when the sandbox policy stops something in it. Until now only the browser console said so, and a broken chart looked like a finished one.
- c97bbd4: Update the MCP transport. Two responses of the `/mcp` endpoint change to follow the Streamable HTTP specification: a POST that carries only notifications is answered with `202` and an empty body (previously the body was `null`), and an unsupported `mcp-protocol-version` header is rejected with `400` instead of `404`.
- a74b606: Reduce database round trips when opening a page by parallelizing independent reads and reusing its authorization snapshot.
- Updated dependencies [73f3f28]
- Updated dependencies [6d770cc]
- Updated dependencies [669321c]
- Updated dependencies [45322fe]
- Updated dependencies [b7a4707]
- Updated dependencies [eb294f6]
- Updated dependencies [c4ee9ae]
- Updated dependencies [29ec2ba]
  - @crowi/collab@0.2.0-rc.0
  - @crowi/api-contract@2.1.0-rc.0
  - @crowi/plugin-api@2.1.0-rc.0
  - @crowi/runner@0.1.1-rc.0

## 2.0.15

### Patch Changes

- fce418a: An unexpected failure while handling an edit or a disconnecting editor no longer stops the server.
- b822690: Fixed the server querying the database once a minute, until it was restarted, for every page whose text someone had deleted without saving.
- 52652ca: Fixed a page's old text mixing into its new text on deployments with several servers. When a page was updated through the API or reverted while people had it open on different servers, the editor could show the old and the new body joined together, and that text was stored in the draft.
- 52652ca: Fixed the editor opening empty while Redis was unreachable. The page now opens with its text, and its edits reach the other servers once Redis is back.
- d29861e: Fixed edits not reaching people connected to another server when two containers had the same host name.
- 424cd25: Fixed unsaved edits that could be lost although everyone saw them. An edit that reached a second server was not stored by it when the server it was typed on went down first. An edit typed within a second and a half after the page was updated from outside the editor could be missing from the stored draft as well, with a single server too.
- 1a8e8a4: Fixed a closed page occasionally staying in the server's memory when its text was replaced from outside the editor just as its last edit was being stored.
- ab4955a: Fixed saving on deployments with several servers: once someone connected to another server had saved the page, your own save was refused as an external change, and reloading right away did not help. The save now goes through and keeps what the other person saved.
- ccc882f: Fixed a save that could leave the page's stored draft empty when someone else had deleted all of the text without saving, and a save that did not go through leaving an extra entry in the page history.
- ccc882f: Fixed a page staying in the server's memory after everyone had closed it, when its text was replaced from outside the editor within a second of a close. This affected servers that use Redis.
- 44bf69c: Fix Mermaid diagrams that lost part of their look. Actor names in sequence diagrams are centred in their box, and a long note over several actors stays inside its box. Colors set with `style` and `classDef`, pie chart legends, journey section titles and C4 diagrams are drawn as written. Pages that already contain a diagram pick this up the next time they are saved.
- 79990f9: Moving a page together with more than 4,096 pages below it now says that the limit was exceeded instead of blaming the destination path, and a move refused because of a page you may not move says so. The permission data list on the Access admin screen no longer shows an internal name, and "Redirected from" and the close button of dialogs follow the screen's language.
- f293180: Fixed pages staying hidden after an upgrade when Elasticsearch or OpenSearch briefly refused to update the index mapping. The server now tries again by itself, sends the mapping once instead of once per page, and logs the kind of failure.
- 7f9dbf7: Attaching a WAV file from Firefox or Safari, or a zip file from Windows, is no longer refused. A file declared under another name of an allowed type is stored under the usual name.
- 80e2d5f: Fixed a user page creation staying in the recovery listing when two servers created the same missing user page at the same time and the second one was still waiting for the first. Creations already left behind this way are cleared after the server starts.
- Updated dependencies [fce418a]
- Updated dependencies [b822690]
- Updated dependencies [52652ca]
- Updated dependencies [424cd25]
- Updated dependencies [1a8e8a4]
- Updated dependencies [ab4955a]
- Updated dependencies [ccc882f]
- Updated dependencies [ccc882f]
- Updated dependencies [79990f9]
- Updated dependencies [f293180]
- Updated dependencies [7f9dbf7]
  - @crowi/collab@0.1.3
  - @crowi/api-contract@2.0.15
  - @crowi/plugin-api@2.0.15

## 2.0.14

### Patch Changes

- 2bb6fb1: Fixed a page's text appearing twice in the editor. It happened on a page that had not been edited in the editor since it was created or last changed elsewhere, when the connection was re-established or two people opened it on different servers. Edits made shortly before a server restart on such a page are also no longer left out. An editor that is open during the upgrade can still show it once, so ask people to close the editor before you upgrade.
- bfb2e57: Fixed the server stopping when the database failed to record an edit while someone was typing. Editing now continues, and the edit is stored with the next automatic save.
- 94206fd: Fixed the server stopping when someone edited a page while Redis was unreachable for more than about ten seconds. Editing now continues, edits are kept right away, and servers exchange what they missed once Redis is back.
- 8a3b986: Fixed edits recovered after the server was killed disappearing again an hour later unless someone typed on the page.
- 80e01e3: Fixed edits that could be missing from the stored draft after a restart. The server now waits a few seconds for open pages to be stored before it stops.
- 0af5942: Fixed unsaved collaborative edits that could disappear an hour later on deployments that use Redis. When one server was storing a page, another server skipped its own store of that page and never retried it, so an edit made just before closing the tab could be missing from the stored draft.
- f2ee53d: Fixed: when two server processes created the same missing user page at the same time, a creation that could never finish stayed in the admin recovery listing. It is now withdrawn once the user page exists.
- Updated dependencies [2bb6fb1]
- Updated dependencies [bfb2e57]
- Updated dependencies [8a3b986]
- Updated dependencies [80e01e3]
  - @crowi/collab@0.1.2
  - @crowi/api-contract@2.0.14
  - @crowi/plugin-api@2.0.14

## 2.0.13

### Patch Changes

- ea8c7c5: A move or rename that takes more than a couple of seconds no longer shows as failed: the dialog shows how many pages are done, the move continues if you close it or reload, and a move, trash, restore or permanent delete that the server stopped part-way is resumed automatically within about 90 seconds.
- 5cfaed6: Fixed: when the server was killed while a page move or a permission change was updating the search index, some pages could stay unreadable, and neither the recovery listing nor `crowi-admin rebuild search-work --repair` found them. Both now do, so the change can be finished.
- Updated dependencies [ea8c7c5]
  - @crowi/api-contract@2.0.13
  - @crowi/plugin-api@2.0.13

## 2.0.12

### Patch Changes

- 56aa1f8: Moving pages together with their sub-pages is much faster: the move now works 100 pages at a time, and its preview reads pages in groups. When a page with its own permissions is moved, trashed or restored, updating which permissions the other pages follow is also batched. A move of a page with its sub-pages interrupted partway, for example by a restart, now finishes when it is sent again instead of staying pending, and a resumed move or trash no longer rewrites the path of the redirect it left behind.
- 563314e: Moving a page tree while keeping the page's current permissions now warns about the individual permissions of sub-pages that the move removes, including when the moved page had no permissions of its own.
- fbb0bda: The preview of `crowi-admin access-repair`'s `repoint-page` and `adopt-marker` now shows, for each target, how many active users can read the page under it, how many of them cannot under the other target, and whether it is readable through a link share. `evidence.unusableOwnPolicyId` names the policy of the page itself when it is too broken to be offered, so that it can be repaired first. The upgrade guide says how to choose between the two targets.
- Updated dependencies [fbb0bda]
  - @crowi/api-contract@2.0.12
  - @crowi/plugin-api@2.0.12

## 2.0.11

### Patch Changes

- 8798e12: Saving, moving or deleting a page no longer reads every backlink in the wiki to find the ones that page made. The server adds the index it needs when it starts.
- ca3a980: Fixed: a permission change that took longer than the browser waits showed as failed while it was still running. It now shows its progress (pages done out of all) on the permission panel and the change review screen, keeps going if you close the screen, and continues automatically after a server restart.
- e4d0d08: `crowi-admin access-repair` no longer quietly moves a page onto wider permissions. `repoint-page` and `adopt-marker` can now point a page at its own policy as well as the one above it, and a target that may let more people read the page needs `acknowledgeWiden` in the apply request. The preview lists the targets it compared and the evidence for choosing between them.
  
  Fix `adopt-marker` failing on ordinary pages while keeping the wiki-wide permission gate, which blocked page creation and permission changes until it was released. A repair stopped this way by 2.0.10 is finished by `resume`, or by applying the same request with the same idempotency key.
- Updated dependencies [ca3a980]
- Updated dependencies [e4d0d08]
  - @crowi/api-contract@2.0.11
  - @crowi/plugin-api@2.0.11

## 2.0.10

### Patch Changes

- 9c7a563: Fixed: on a wiki installed with 2.0 or later, one page that had lost its access policy kept both the server and `crowi-admin access-repair` from starting, so it could not be repaired. `crowi-admin access-repair` now starts in that state, and the startup error names the pages and says how to repair them. A proposed permission change that fails because of such a page now says so as well. The repair no longer connects such a page to the permissions above it when the page still has permissions of its own, which could have made a private page visible.
- 3bb2d88: Fixed: when the permission information of a single page was broken, changing permissions above it could leave page creation, moves and permission changes stopped across the whole wiki. Such a change now fails on its own and changes nothing, and "Permission data that needs attention" under Admin > Access shows the page to repair.
- cc64cb2: Updated `ws`, the WebSocket library used for realtime editing, presence and live notifications, to 8.23.4, which fixes several denial-of-service vulnerabilities reported in it (GHSA-w7p6-25gg-jppr, GHSA-rx28-c24h-x234, GHSA-25qv-j4h4-x525, GHSA-8862-65x6-997w). Update if your server can be reached by people you do not trust.
- cb67568: You can now always manage your own user page (`/user/<username>`) and every page below it, even when the wiki-wide default permissions are narrowed. Where no individual permission is set there, other people keep getting exactly the default permissions. This also applies to the user pages you already have: after upgrading, the server updates them in the background once it is running, keeping the individual permissions set on them.
- 4b7279a: Fixed: when someone's account was activated while the permissions of many pages were being changed, their user page could stay missing until an administrator retried it. The server now finishes it by itself shortly afterwards, and also finishes the ones left over when it starts.
- Updated dependencies [3bb2d88]
  - @crowi/api-contract@2.0.10
  - @crowi/plugin-api@2.0.10

## 2.0.9

### Patch Changes

- 2eb4ca9: The review screen of a proposed permission change now says in words what approving it will do: a title, one conclusion, who can do what before and after, and the affected pages by folder. It reads the current state when it opens and again when you approve, and does not approve something other than what it showed. Every proposal now waits for approval for 24 hours instead of 15 minutes, and stays usable when pages are added below its target or the number of affected people changes. After an approval, the approver keeps seeing the numbers and pages they approved, limited to the pages they can still read. A proposal made with a token now also appears in your in-wiki notifications. The notification endpoints return these rows only when called with `includeAccessChanges=true`.
- 6c21036: The OAuth device authorization endpoint now accepts `application/x-www-form-urlencoded` requests, as RFC 8628 specifies, in addition to JSON.
- 52feb60: Changing a page's permissions between inherited and its own is now much faster when many pages sit below it. Those pages become readable again 100 at a time as their search entries are updated, instead of all at the end.
- b89a6a1: Changing or deleting your profile picture, or changing your name, now updates the header and the other places that show it without reloading the page.
- Updated dependencies [2eb4ca9]
  - @crowi/api-contract@2.0.9
  - @crowi/plugin-api@2.0.9

## 2.0.8

### Patch Changes

- b18d4ab: Saving an HTML artifact whose CSS has a very large number of rules no longer keeps the server busy. The check now takes time in proportion to the size of the CSS, and empty rules and comments are now limited to 100,000 per document.
- c564f4a: Fonts embedded in an HTML artifact as data: URIs are now shown. They were accepted when saving but blocked when the artifact was displayed.
- c564f4a: HTML artifacts are now served with instructions to the browser not to open WebRTC connections and not to look up the hosts of links in advance; a browser that does not support them ignores them. The guide now says that the sandbox makes it harder for an artifact to send data elsewhere, not that it prevents it, and the admin screen no longer describes artifacts without Google Fonts as fully offline.
- 5ad90ba: Listing your bookmarks (`GET /api/bookmarks/me`), adding one (`POST /api/bookmarks`) and rendering a preview (`POST /api/pages/preview`) now need the `pages:read` scope, the first two in addition to their bookmark scope. A token that holds only `bookmarks:read` or `bookmarks:write` is refused there with `INSUFFICIENT_SCOPE`. Browser sessions are unaffected, and the `crowi bookmark` commands now name both scopes when they ask you to log in again.
- 565f063: An attachment or profile picture upload that fails while the file is being written no longer leaves a partial temporary file on the server.
- eef6f44: Link cards now connect only to the addresses that passed the check for private and internal networks. Every address of the site is checked, the connection uses exactly those addresses, and IPv6 addresses that embed an IPv4 address are judged by that IPv4 address.
- 8e5d68a: `GET /api/auth/providers/identities`, which lists the sign-in providers linked to an account, now answers only a web session. Personal access tokens and OAuth access tokens get `403`, like the other linked-account routes.
- f66c8e6: `GET /api/pages` with a malformed `page_id` now answers 404, and `GET /api/pages/list` with a malformed `user` answers an empty list. Both used to fail with a 500.
- 5b85d52: The per-user MCP rate limit now counts every message of a JSON-RPC batch. A batch used to count as a single call however many it carried.
- c586149: MCP listings, search results, path completions and operation previews now return page paths and snippets inside the same "data, not instructions" delimiters as page bodies. Their structured data, and that of the permission tools, carries the same `trust: "untrusted"` flag. New pages, drafts and renames refuse a path that contains a control character such as a line break; pages that already have one can still be read and renamed.
- 28b7f36: MCP tool results now describe the people attached to a page (its creator, last editor, revision authors) by id, username and name only. Listings, page history, search results and backlinks also carried the whole profile, including the email address. `crowi_whoami` still returns your own address to a token with `profile:read`.
- 5db5ca5: A pending app or CLI sign-in that was authorized before a password change or reset can no longer be completed afterwards. Start the sign-in again to connect.
- 5db5ca5: Responses from the OAuth endpoints are now marked `Cache-Control: no-store`, so a proxy or browser does not keep the codes and tokens in them.
- 495ef49: The authorized apps list no longer shows the same connection twice when an app refreshed its sign-in from two places at once.
- 8ac4841: Page path completion now always offers the best matches first. When more than 200 pages matched what was typed, the page with exactly that path or name could be missing from the suggestions. A path typed without its leading slash (`docs/api`) is matched as the path itself as well.
- a5de440: The API now refuses an oversized request body with `413 REQUEST_TOO_LARGE` instead of loading it into memory: 64 KiB on the sign-in, OAuth, installer and invitation routes, and 32 MiB on the other routes. Attachment uploads keep their own limit (`CROWI_UPLOAD_MAX_BYTES`).
- Updated dependencies [8e5d68a]
  - @crowi/api-contract@2.0.8
  - @crowi/plugin-api@2.0.8

## 2.0.7

### Patch Changes

- 65365c4: Update the mongoose dependency to 9.13.6, which fixes a reported vulnerability in how it copies query and aggregate options (GHSA-5cx5-32j5-vrmm). Crowi never passes request data as those options.
- Updated dependencies [65365c4]
  - @crowi/collab@0.1.1
  - @crowi/api-contract@2.0.7
  - @crowi/plugin-api@2.0.7

## 2.0.6

### Patch Changes

- efc5b56: "Mark all as read" now clears the unread mark on every notification as well as the badge. Until now the marks stayed, so the button looked as if it had done nothing.
- @crowi/api-contract@2.0.6
  - @crowi/plugin-api@2.0.6

## 2.0.5

### Patch Changes

- 75e0e52: Rendered diagrams and link cards stay on screen when the service behind them is briefly down: the last good result is shown for up to 24 hours, and an expired one is shown at once while a new one is prepared in the background. Until now the saved result was deleted about a minute after it expired, so readers waited for a new render or saw an error in its place. Existing installations switch over when the server first starts on the new version.
- @crowi/api-contract@2.0.5
  - @crowi/plugin-api@2.0.5

## 2.0.4

### Patch Changes

- 5da0186: An HTML artifact page can now use the CSS that Tailwind CSS and most current tools generate: `:not()`, `:has()`, `:is()`, `:where()`, `:nth-child()` and similar functions in selectors, and font names in quotes as a `var()` fallback. Such a page used to be refused when it was saved.
- 49034f6: Style attributes now work in HTML artifact pages. A chart or table whose script writes `style="height: 40px"` into the page was saved without an error but shown without that style; writing the attribute directly in the HTML was refused. A style attribute is checked for external references when the page is saved, like the rest of the CSS. Existing pages need no change.
- 4712959: An open HTML artifact no longer starts over when its page is updated: the new content swaps in once it has loaded, a maximized or full-screen view stays as it is and shows who updated the page, and the scroll position and `location.hash` carry over.
- @crowi/api-contract@2.0.4
  - @crowi/plugin-api@2.0.4

## 2.0.3

### Patch Changes

- 66aa575: The server no longer depends on `date-fns`, which makes installations smaller.
- 284b1e7: Inviting many users at once now sends the invitation mails one at a time, so fewer are lost to the mail provider's rate or connection limits, and the log reports how many failed to send.
- 0304e47: A mail that could not be sent, and a search entry, notification, watch or backlink that failed after a page was saved, now leave a warning in the API log. Before, nothing showed the cause unless `DEBUG` was set. Signing in through an OAuth2 provider gives up on the token request after 10 seconds when the provider does not answer.
- a990761: Page results over MCP now carry their path and the available ids, content type and access in the text as well as in the structured data. AI clients that pass only the text to the model could not see the `revision_id` of a page they had read, so an update sent without it could silently overwrite an edit someone else had just made.
- f0645c4: `GET /pages` with both `page_id` and `revision_id` now returns the requested revision instead of silently returning the latest one, so `crowi get <page id> --revision <id>` and the MCP `crowi_get_page` tool show the past version. A `revision_id` that is not a valid id is now answered with 404, by id and by path.
- 284b1e7: A page list holding exactly one full page of results no longer offers an empty next page, or reports the count as "50 or more" when there are exactly 50.
- 5dd2f9c: Read less from MongoDB when saving a page, listing notifications, permanently deleting a page, searching with the MongoDB driver and showing attachment usage. Responses and notifications are unchanged. Two indexes (on `watchers` and `notifications`) are created automatically at startup.
- 284b1e7: While Redis is unreachable, uploads, preview, path completion and the per-page editor cap check respond instead of waiting for Redis to come back; rate limits and the cap are relaxed (or counted per instance) during the outage, as they already were when a Redis command failed.
- fb01b83: Removed the `UpdatePost` and `Tracking` models left over from Crowi v1, which nothing in Crowi uses. Their data stays in the database. A plugin of your own that lists either of them in `modelAccess` has to drop it, or it is not activated.
- a316de1: Smaller downloads. `@crowi/api-contract` no longer ships source maps or the unused `.d.mts` declarations (about 25.7 MB to 10.5 MB unpacked), and `@crowi/api` no longer ships test-only files. The api images drop third-party source maps and type declarations, and all images drop the preinstalled pnpm: the full api image is about 170 MB to 135 MB to pull. Running `pnpm` as root inside an image now downloads it on first use.
- 892cab7: **Check mail after this upgrade.** The SMTP mail sender now verifies the server's certificate. If your SMTP server has a self-signed, expired or mismatched certificate, mail is no longer sent: fix the certificate, pass your CA with `NODE_EXTRA_CA_CERTS`, or turn on the new "Skip certificate verification" setting to send as before. A server on the same machine (`localhost`, `127.0.0.1` or `::1`) is not verified, and `localhost` always connects to `127.0.0.1`. Send a test mail from the admin screen once you have upgraded. A server that does not answer a connection is now given up on after 30 seconds.
- Updated dependencies [a316de1]
- Updated dependencies [4d230f5]
  - @crowi/api-contract@2.0.3
  - @crowi/plugin-api@2.0.3

## 2.0.2

### Patch Changes

- 5bd71aa: Return the documented error body when the admin app or mail settings are rejected. `PUT /admin/app`, `PUT /admin/mail` and `POST /admin/mail/test` answered a body that failed validation with the generic error shape instead of the `bodyResult` shape in the OpenAPI spec, so a client could not tell which nested field was wrong.
- a89614a: Send a valid `Content-Disposition` header for attachments whose file name contains `'`, `(`, `)` or `*`. Such names could be dropped or cut by strict clients when an attachment was opened.
- 7361018: Update the `hono` dependency to 4.13.28, which contains fixes for reported vulnerabilities in hono. Requests whose `Content-Type` names more than one media type are now rejected with `400` instead of being handled as if the body were empty.
- 8a2d461: The setup screen, the titles of the pages before sign-in, and the connection error messages were always in Japanese. They now follow the viewer's language.
  The setup screen also says so when it refuses the entered values, instead of silently doing nothing.
- 8fa238c: Keep the page you were heading to when signing in with an external account fails partway. Signing in again now takes you there, and lets an app that sent you to sign in continue.
- c0150b9: Build the HTML of built-in mails without mjml. mjml and the packages it brought in are no longer installed, which also clears the dependency advisory reports about packages that could not be upgraded while mjml needed them. Mails look the same, except that opening one no longer loads a web font from Google Fonts.
- 9a56da7: Emails sent by Crowi (invitations, password resets, email confirmations and the other built-in messages) now carry their preview line, the short text many mail apps show next to the subject in the inbox. It was always left empty, so mail apps showed the start of the message body or nothing instead. The HTML title is filled with the subject as well.
- b6e3bfa: Fix misplaced and clipped text in Mermaid diagrams. Labels on arrows now sit on their background, boxes grow to fit labels with several lines, and long Japanese, Chinese and Korean labels wrap inside their box. Pages that already contain a diagram pick this up the next time they are saved.
- ce3af64: Stop writing password hashes to the debug log. With `DEBUG` set to include `crowi:models:user`, signing in with a password still stored in the Crowi 1.x format logged the stored hash and the hash of the submitted password. If you have run with that setting, treat those logs as sensitive.
- 52487ba: Fix pages that could stay out of search after catching up the search index. `crowi-admin rebuild search-work --retry` and the permission recovery sweep in the admin screen skipped one page each time a batch reached its 5 second limit, and still reported success. If search is missing recently edited pages, run `crowi-admin rebuild search-work --retry` once after upgrading.
- 671ff66: Answer `400` with a `VALIDATION_ERROR` body when a request body cannot be read, such as malformed JSON. The API returned `500` and logged a server error for these client mistakes.
- Updated dependencies [7361018]
  - @crowi/api-contract@2.0.2
  - @crowi/plugin-api@2.0.2

## 2.0.1

### Patch Changes

- cac5b89: Update the HTML parser dependency `parse5` to 8.1.1, which fixes a reported denial of service (GHSA-wp8c-jm64-5g84: two consecutive low surrogates make the parser throw). Crowi feeds it HTML that comes from page content — HTML documents published as pages, the HTML sanitizer, and Slack link previews — so the parser is reachable from what users write. `hast-util-raw` moves to 9.2.2 so the sanitizer and the editor preview use the fixed parser too. The copy that the mail-template CSS inliner (`juice` through `cheerio`) uses stays on 7.x, because `cheerio` has no release on the fixed major yet; it only parses Crowi's own mail templates.
- Updated dependencies [cac5b89]
  - @crowi/api-contract@2.0.1
  - @crowi/plugin-api@2.0.1

## 2.0.0

### Major Changes

- e21e836: The first stable release of Crowi 2: a self-hosted Markdown wiki for people and AI, rebuilt on a new API and web app.
  
  **What you get**
  
  - **Write together.** Several people can edit a page at once, and you can see who is viewing it.
  - **Connect your AI tools.** Claude Code, Codex and other AI tools search, read and update the wiki through the built-in MCP server or the `crowi` command, within the permissions of the person who issued the token.
  - **Page permissions.** Roles, users and everyone get their own level on a page, and pages below it without their own settings follow.
  - **HTML pages.** Publish a whole HTML document, such as a chart or slides made by an AI tool, as a page. An administrator turns this on first: https://crowi.wiki/en/docs/operations/configuration.
  - **History.** Page versions, moves and permission changes are recorded, and you can compare versions and go back.
  - **Plugins.** Storage, search, email, sign-in and extra markup are npm packages you choose, and the stable parts of the plugin API stay compatible throughout 2.x.
  - **One version number.** The `crowi` and `crowi-admin` commands now carry the same version as the server.
  
  **Upgrading from Crowi 1.x**
  
  Existing pages, revisions, users and comments carry over. Take a backup, rehearse on a copy of your data, and follow the guide: https://crowi.wiki/en/docs/operations/upgrading-from-v1. `SECRET_TOKEN` is required, storage and mail credentials are entered again in the plugin settings, and two data migrations must be applied before the server starts. The previous visibility settings stay in effect until an administrator turns on page permissions.
  
  **Upgrading from a 2.0 release candidate**
  
  Take a backup, stop every api replica, move the api and web images to 2.0.0, and start them together, as described in https://crowi.wiki/en/docs/operations/upgrade. The latest release candidate needs no version-specific steps; from an earlier one, read the notes on that page first.
  
  Only the latest minor version is supported: once 2.1 is out, fixes go to 2.1.x. The changes made during the prereleases are listed under each `2.0.0-rc` and `2.0.0-alpha` version in the package changelogs.

### Patch Changes

- @crowi/api-contract@2.0.0
  - @crowi/plugin-api@2.0.0
  - @crowi/runner@0.1.0
  - @crowi/collab@0.1.0

## 2.0.0-rc.44

### Patch Changes

- ac197a3: Comments can be posted again on pages carried over from older data that have no status recorded. Posting there was rolled back right after saving and answered "Page not found".
- bb436e8: Liking a page now notifies the people watching it (the page creator watches it unless they stopped), and the notification reaches the notifier plugins. Unliking removes the like from those notifications in Crowi again; messages a notifier plugin already delivered elsewhere are not withdrawn.
- @crowi/api-contract@2.0.0-rc.44
  - @crowi/plugin-api@2.0.0-rc.44

## 2.0.0-rc.43

### Patch Changes

- Updated dependencies [e0d7c0b]
- Updated dependencies [ee5ab27]
  - @crowi/plugin-api@2.0.0-rc.43
  - @crowi/runner@0.1.0-rc.4
  - @crowi/api-contract@2.0.0-rc.43

## 2.0.0-rc.42

### Patch Changes

- 5d4733e: Suspended users' past contributions now show their usual name and avatar in page history and everywhere else, and deleted users' contributions show as "Deleted user" with a neutral avatar and no name, email, image or profile link outside the admin screens.
- 7c2b260: Bookmarks now record the time they were made, so "My bookmarks" lists them newest first instead of in the order of the server's last restart. The notification list, the unread notification count, the bookmark list and the newest-first page list are now served from database indexes instead of sorting every row in memory.
- 6e732af: Opening a page and serving its attachments no longer load the page's stored realtime-editing state, which can reach several megabytes; only the realtime editor reads it.
- Updated dependencies [5d4733e]
  - @crowi/api-contract@2.0.0-rc.42

## 2.0.0-rc.41

### Patch Changes

- 5576d5c: The rendered page tree returned to API clients and the iOS app no longer lets a link or image keep a `javascript:` URL hidden behind a tab, a newline or a leading control character, and no longer treats a backslash-prefixed host as a relative link. Such links are replaced with `#`, as other disallowed links already were. The web app was not affected.
- d55c9fa: Page listings and moving a page together with its descendants now match the page path literally. A path containing `.`, `(`, `|` or other regular-expression characters no longer takes in pages outside that path, and a malformed path no longer fails the request with a server error.
- d80a331: SVG sanitization (diagrams and plugin images) now removes any external resource reference it cannot verify as a local `#id` fragment, including quoted `url(...)` values containing `)` or the other quote, and `image-set()`, `image()`, `cross-fade()` and `src()` in `<style>` text. `@import` written in pieces or behind escaped backslashes in `<style>` text is also neutralised.
- Updated dependencies [d80a331]
  - @crowi/plugin-api@1.0.0-rc.14
  - @crowi/api-contract@2.0.0-rc.41

## 2.0.0-rc.40

### Patch Changes

- @crowi/api-contract@2.0.0-rc.40

## 2.0.0-rc.39

### Patch Changes

- b67d7a0: Changing a page's permissions now asks for confirmation when the change affects link sharing: when people who joined through a shared link would lose access, or when shared links of the pages that switch settings would stop working. The page permission panel and the web approval of a proposed change show how many people lose access at that moment (or that the number could not be determined) and apply the change only after it is confirmed; adding settings of its own to a page or returning it to inherited settings now retires the shared-link registrations and keys of the pages that move, even when the new settings also share by link. Opening a shared URL whose link no longer works, by someone who already knows the page exists, now shows a dedicated "this shared link no longer works" screen instead of the generic permission message.
- b5b7622: A Page that starts following a different access policy now loses its link share and link claims before it becomes readable under the new policy, whether a move, rename, trash, restore or maintenance recovery repair caused it. Before, a move retired them only after the Page was released and ignored a retirement that could not finish (a Page with more than 200 claimants, or a stop in between), and two recovery repair paths never retired them, so a link key or claim taken under the old policy could keep granting access under the new one when it also shared by link. A retirement that cannot finish now keeps the Page in transition until a resume completes it. A link claim whose key was checked just before the Page moved on is also no longer granted at the Page's new state.
- Updated dependencies [b67d7a0]
  - @crowi/api-contract@2.0.0-rc.39

## 2.0.0-rc.38

### Patch Changes

- c84a548: Fix mention notifications being silently lost when one save mentions several users. An index on the activity log rejected entries created in the same millisecond; it is now removed automatically the next time the api starts, with no operator action.
- 17cedcf: Relative links now work: Markdown links such as `](sibling)` or `](..)` and explicit relative wikilinks (`[[./x]]`, `[[../x]]`) open the page they name from the current page's directory without a full reload, and appear in that page's backlinks. Pages written earlier get their backlinks the next time they are saved.
- Updated dependencies [17cedcf]
  - @crowi/api-contract@2.0.0-rc.38

## 2.0.0-rc.37

### Patch Changes

- 482e6a3: Allow PATCH in the CORS preflight, so a web app served from a different origin than the api can update a profile or edit a user as an admin.
- @crowi/api-contract@2.0.0-rc.37

## 2.0.0-rc.36

### Patch Changes

- 667cd7c: Security: values inserted into notification emails, such as a newly registered user's name in the mail sent to administrators, are now escaped, so they always show as plain text and can no longer add links, images or buttons to the email.
- 8be982b: Publish `@crowi/collab` to npm. `@crowi/api` depends on it, so installing `@crowi/api` from npm failed with `E404`. The official Docker images were not affected.
- Updated dependencies [f73a4ab]
- Updated dependencies [8be982b]
  - @crowi/collab@0.1.0-rc.10
  - @crowi/api-contract@2.0.0-rc.36

## 2.0.0-rc.35

### Patch Changes

- 106909b: Page lists, the sidebar page tree, backlinks and search are fast again on wikis that use the page access model with many access policies: checking what a reader may see no longer reads each access policy one at a time, and a page list or a search checks the reader's access once per request instead of twice.
- 6c7ef35: Page lists, the sidebar page tree, backlinks and search respond faster on wikis that use the page access model with many access policies: an access setting that has already been read and verified is reused instead of being read from the database on every request. Changes to a page's access still take effect on the next request.
- @crowi/api-contract@2.0.0-rc.35

## 2.0.0-rc.34

### Patch Changes

- cea7bcf: An administrator's password reset now mails the user a reset link, signs them out and disables their current password; no screen shows an administrator a password any more, including when unlinking an external account. Invitations are always mailed. Password resets and invitations now require mail to be configured. An administrator cannot reset their own password from the user list, and a reset is refused while `CLIENT_URL` is not set. Sending a reset link, unlinking an external account, changing a user's email address and cancelling a pending page creation are recorded in the administrator audit history.
- 2105513: The server and the admin CLI now refuse to start on a database whose pages point to access policies while the authorization activation record is missing, and the permission backfill migration stops there without writing. The remedy shown when legacy data is loaded into a wiki installed with the new page permissions has been corrected.
- 183da12: Hardened realtime collaboration connections: what a read-only connection can send to editors is now restricted, only people who actually edited are recorded as collaborators, and revoking a credential now closes the collaboration, presence and notification connections opened with it.
- 850ce17: Listing comments for a page_id that names no page now answers 404 PAGE_NOT_FOUND, the same as a page the caller cannot read, instead of 400.
- 168e24d: Creating a page or a draft where you have no permission to create, fetching an attachment of a page you cannot read, and deleting a comment on such a page no longer answer differently depending on whether the page or attachment exists. Page creation now stores the normalized path.
- 1a1213b: Link-share URLs now carry an unguessable key, and only the people who manage the share can see it, replace it, and remove participants. URLs handed out before this release no longer admit new people, and turning link sharing off removes those who joined. On wikis using the new page permissions, rebuilding the search index is recommended.
- 8425d17: Security: PlantUML SVG diagrams are now embedded as images, the same way Mermaid diagrams are. Links inside a diagram are no longer clickable, and its text can no longer be selected or found with in-page search. The SVG sanitizer no longer keeps comments. Existing pages show the new form the next time they are opened; `crowi-admin rebuild rendered-ast` also updates the stored copies.
- 301a4ae: Security fix: the profile picture route no longer returns files other than profile pictures.
- 43a121e: Moving a folder no longer places pages into an area with its own access policy inside the destination, or onto a user's home page path; the move dialog says to move such pages separately. Restore now accepts only pages that are in the trash, and rename only pages that are not.
- ed12407: Token scopes now also apply to attachment delivery, bookmarks, user pages, recently viewed pages and your own Role list (which now requires `pages:read`), so a token limited to other scopes can receive `403 INSUFFICIENT_SCOPE` there; adding a bookmark returns the page as a list row. A token without `profile:read` no longer receives your email address from the signed-in user endpoint.
- Updated dependencies [cea7bcf]
- Updated dependencies [183da12]
- Updated dependencies [84d626d]
- Updated dependencies [1a1213b]
- Updated dependencies [8425d17]
- Updated dependencies [ed12407]
  - @crowi/api-contract@2.0.0-rc.34
  - @crowi/collab@0.1.0-rc.9
  - @crowi/plugin-api@1.0.0-rc.13

## 2.0.0-alpha.33

### Major Changes

- 2b90b6c: API, CLI and MCP clients can see and work with the new page permissions. New routes under `/pages/{pageId}/access/*`, `/admin/roles`, `/admin/access/*`, `/me/roles` and `/access/me` serve the page Access panel, Role administration and your own Roles, and `GET /app/info` reports `authorityMode`. Page reads (`GET /pages`, `GET /pages/list`, `GET /pages/children`, `GET /search`) carry `access` for each page with your account's level, the level your credential's scopes reach and six operations (read, comment, edit, revert, attachments, policy change), or `null` when it is unknown; the MCP read tools and `crowi get --json` carry the same field. `GET /access/me`, `crowi access me` and the `crowi_get_my_access` MCP tool list your Roles, your level at the wiki default and the readable pages whose own policy names you, and `crowi whoami` and the `crowi_whoami` MCP tool report the credential the server saw.
  
  Updating a page or restoring a revision you can read but not edit answers `403 PAGE_NOT_GRANTED` with `details.requiredLevel: "edit"`, a missing scope answers `403 INSUFFICIENT_SCOPE`, and the CLI and MCP tools show the required level. AI agents change permissions by proposal: `crowi access plan|apply|status|restore-plan`, `crowi roles plan` and matching MCP tools store a change that a person approves on the Web, using the new explicit scopes `page-access:propose`, `roles:read` and `roles:propose`, which existing tokens and the `read` / `write` umbrellas do not include, so log in again with every scope you need (MCP needs a new personal access token).
  
  Moves, trash, restore and permanent delete gain preview routes (`/pages/move-preview`, `/pages/trash-preview`, `/pages/restore-preview`), optional `previewToken`, `strategy` and confirmation fields, `Idempotency-Key`, a `202 pending` answer and new 409 codes; `crowi mv` / `crowi rm` and the MCP tools take the same options. Page creation may answer `202 pending` and is resumed or cancelled by id (`crowi create --resume` / `--cancel`).
  
  Breaking: `PUT /pages` no longer accepts `grant`, and create and update bodies reject unknown fields; `crowi update` / `crowi edit` and the MCP update tool send the body only. A token can no longer change a page policy, set a password or change an email. Under the new permissions `PUT /pages/grant` and a creation with a non-public grant answer `409 AUTHORIZATION_FROZEN`. Stop every API replica and start them on the same build when upgrading.
- 2b90b6c: Pages now have role-based permissions with hierarchical inheritance (RFC-0026). There are four levels, read, comment, edit and manage, given to Roles and users on a page's access policy; a user entry overrides that user's Roles, including with "none", and anyone with the link can be given read, comment or edit. A page without its own policy follows the nearest page above it that has one, and otherwise the wiki-wide default, which always includes everyone and is edited on the admin Access page; the top page `/` always follows that default. A wiki installed on an empty database starts under these permissions with everyone at manage, so it stays as open as before. Administrators get no implicit access to page content.
  
  Every page and portal has an Access panel, opened from the page header or the editor's settings drawer. Anyone who can read the page sees their own level, where the settings come from and who has which level; a manager adds Role and user entries chosen by name, gives link access, and goes back to inheriting, and a save that would leave nobody, or no longer the person saving, able to manage the page asks for confirmation first. On a portal the panel lists the pages below that follow it. Readers and commenters no longer see Edit, and Rename, Make this a portal and Delete are greyed out without manage, and opening the editor of a page you cannot edit returns to the page view with a notice. A page's history shows each access change with the levels before and after, including changes caused elsewhere by a parent's policy, a move, trash, restore or a repair. The page header chip changes the legacy visibility on a wiki that has not switched yet.
  
  Every place that shows a page decides who may read it the same way: the page view, lists and counts, the sidebar tree, autocomplete, backlinks, bookmarks, recently viewed pages, history, attachments, presence and search. Opening a page you cannot read answers 403 `PAGE_NOT_GRANTED` and the web app says so. Notifications go only to people who can read the page, for watchers and mentions alike, so nothing reaches notifier plugins on behalf of anyone else. Realtime editing re-checks open connections on every permission or lifecycle change and every 15 seconds, closes a connection that loses access, and keeps the unsaved text for the user to copy, download or discard. Moves, trash and restore can be previewed and ask which policy a page should follow when it crosses into a different scope. Page bodies are rendered through a closed HTML policy inside an isolated box, so someone who can edit a page cannot run code, submit forms or imitate the page's controls through its content. Raw HTML forms, buttons, inputs, scripts, `<style>` blocks, iframes and other active embeds no longer render, positioning, z-index, transforms, `url()` and custom properties are dropped from inline styles, and inline SVG is shown as an image, so links inside SVG or PlantUML diagrams are no longer clickable; stored Markdown is not changed.
  
  Administrators manage Roles and their members on the new Roles page, and on the Access page edit the wiki-wide default, read the audit trail, and see what is broken or stuck in the permission state, including pending page creations. An existing wiki keeps its legacy visibility until its operator switches it: `crowi-admin migrate apply --id <id>` enables three protection stages and runs the cutover migrations while every API replica is stopped, `crowi-admin access` finishes, cancels or rolls back the cutover, and `crowi-admin access-repair` repairs broken permission state. Search index writes are queued per page and a failed write is held rather than retried; `crowi-admin rebuild search-work` lists held work and retries or repairs it.
  
  Upgrading: stop every API and web server, start them on the same release, and ask users to reload open tabs (a tab on the previous web build is not protected, and collaborative editing tokens from earlier versions are refused). To roll back, do it before enabling the new permissions, and never roll back only the web app after enabling them. Before the cutover, make `/` public (the migrations stop with `top-page-not-public:<page id>` otherwise) and rebuild search, since the cutover records a reconciliation taken after a full rebuild. On a fresh install, restore any legacy data before the first start: a deployment started on an empty database refuses to start with `cutover-unmigrated-data` once it finds a page without a policy. Startup now stops with a controlled error when an index Crowi declares already exists with different options (see the operations guide "Repairing the authorization indexes"). Permission changes reach other replicas over the Redis channel `crowi:authorization:invalidate:v1`; when `REDIS_URL` is set but Redis is not ready at boot, the API still starts and answers permission changes with 202 `AUTHORIZATION_INVALIDATION_PENDING` until Redis is restored and the API restarted.

### Patch Changes

- dc181c3: Restoring a page from the trash no longer fails with "not found" when nothing is left at its original path, for example after the redirect left there by the delete was removed.
- Updated dependencies [2b90b6c]
- Updated dependencies [2b90b6c]
- Updated dependencies [2b90b6c]
  - @crowi/api-contract@2.0.0-alpha.33
  - @crowi/plugin-api@1.0.0-alpha.12

## 2.0.0-alpha.32

### Minor Changes

- 7694ae3: MCP clients can now attach files to a page: `crowi_begin_attachment_upload` issues a 10-minute upload URL, the client PUTs the raw bytes to it, and the response carries a Markdown snippet for `crowi_update_page`. Also raises the web proxy's request-body limit so large uploads through the Next rewrite are no longer truncated.

### Patch Changes

- 309989e: Move the transitive `glob` to 14.0.7, which fixes an advisory where `ignore` patterns lacked the brace-expansion limit applied to search patterns. Crowi pulls `glob` in only through the email template library's formatter, which uses it in its command-line tool and not when Crowi renders mail.
- 24ccf7a: Update dependencies that had reported vulnerabilities: `ws` to 8.23 (memory exhaustion from unbounded automatic pong replies, which applied to Crowi's real-time collaboration and notification sockets), `mongoose` to 9.13 (bypasses of `sanitizeProjection` and `sanitizeFilter`, which Crowi does not enable), and the transitive `dompurify` to 3.5 (a `SAFE_FOR_TEMPLATES` bypass; the diagram renderer does not turn that option on), `fast-xml-parser` to 5.12.1 (slow validation of crafted XML attributes) and `cross-spawn` to 7.1 (development tooling only).
- Updated dependencies [7694ae3]
  - @crowi/api-contract@2.0.0-alpha.32

## 2.0.0-alpha.31

### Patch Changes

- ee5f9bd: Changing a page's visibility now ends the real-time editing session of anyone it shuts out. Previously a user who lost access could keep editing the page, and keep receiving other people's edits, through the collaborative editor for a while afterwards.
- Updated dependencies [ee5f9bd]
  - @crowi/collab@0.1.0-alpha.8
  - @crowi/api-contract@2.0.0-alpha.31

## 2.0.0-alpha.30

### Patch Changes

- d810545: Updated hono to 4.13.18, which fixes vulnerabilities reported in hono: the default router could skip wildcard middleware for some route sets and for paths containing an encoded line terminator, `mount()` could forward a path that bypassed middleware scoped inside the mount prefix, `validator('form')` skipped validation for some `multipart/form-data` requests, `csrf()` did not check hyperlink-auditing requests, and the `css` helper did not escape a closing tag split across an interpolated value. Crowi uses the default router, so the first applied; it does not use `mount()`, the form validator, `csrf()` or the `css` helper, so the others were not reached.
- 46ae2be: Updated @hono/node-server to 2.1.8, which fixes vulnerabilities reported in @hono/node-server: a backslash in the request path was read as a path separator, so a request could reach a path that a reverse proxy's path-based rules did not apply to (such requests are now rejected with `400 Bad Request`), and a connection reset during an asynchronous WebSocket upgrade could crash the process. Crowi handles its WebSocket upgrades itself rather than through @hono/node-server, so the second was not reached.
- 1f30089: Updated mongoose to 9.12.1, which fixes vulnerabilities reported in mongoose: prototype pollution through `Schema.prototype.virtual()`, inherited properties being walked when hydrating, setting and merging documents, discriminator key values that match inherited properties bypassing schema casting, and `sanitizeFilter` not being applied to `countDocuments` or when set on a connection. Crowi does not enable `sanitizeFilter`, so the last two were not reached.
- Updated dependencies [d810545]
  - @crowi/api-contract@2.0.0-alpha.30

## 2.0.0-alpha.29

### Patch Changes

- ae06895: Updated dependencies that had reported vulnerabilities: `@hono/node-server` to 2.1.5 (static-file middleware bypass; Crowi does not use its `serveStatic`), `katex` to 0.18.11 (prototype pollution bypassing trust restrictions), and the transitive `qs` to 6.17.1 (DoS in `stringify` with `arrayFormat: 'comma'`, which Crowi does not call).
- fd4e160: The MCP endpoint now answers `GET` with 405 instead of opening the server-to-client stream, so the listening stream that MCP clients keep open no longer makes the api's memory grow over time.
- @crowi/api-contract@2.0.0-alpha.29

## 2.0.0-alpha.28

### Minor Changes

- 5616565: Add unauthenticated `/healthz` (liveness) and `/readyz` (readiness: DB connected and not shutting down) endpoints, a `HEALTHCHECK` in the official Docker image, and make SIGTERM/SIGINT stop accepting connections and wait up to 8 seconds for in-flight HTTP requests and post-save background work (search index updates, notifications) before exiting.

### Patch Changes

- @crowi/api-contract@2.0.0-alpha.28

## 2.0.0-alpha.27

### Patch Changes

- 6acd1c6: Update the dependencies zod to 4.6.7 and nodemailer to 10.2.1, and move undici, body-parser and fast-uri to patched releases. These fix advisories in those packages: memory exhaustion in zod when validating oversized constrained collections, recipient parsing errors in nodemailer's address parser, denial of service in body-parser through trailing bytes after a compressed request body, denial of service in undici through excessive content encodings or an unbounded event stream along with a Subresource Integrity bypass, and URI parsing errors in fast-uri.
- dbebd0a: Cancelling the OAuth consent screen no longer redirects to an unregistered redirect URI; the server now validates the redirect URI and builds the access_denied redirect, and the screen shows an error instead of navigating when the request is invalid.
- 4506c88: OAuth refresh tokens are now grouped by an immutable per-sign-in family id. Revoking an authorized app (or reuse detection) revokes every refresh token of that sign-in at once, including tokens that fell out of the rotation chain and tokens created by a refresh still in flight, without walking the rotation history. The authorized-apps list also gets a dedicated index. An already-issued access token stays valid until it expires (one hour by default).
  
  Upgrade note: on boot, every existing refresh token without a family id is revoked, so existing OAuth clients such as the CLI must sign in once again after upgrading. Stop all old replicas before starting the new version.
- 15c3ae1: Resetting a password through the emailed link now also revokes the account's OAuth sign-ins (such as the CLI and MCP connections) and its personal access tokens, not only its web sessions. An OAuth access token that was already issued keeps working until it expires (one hour by default).
- Updated dependencies [dbebd0a]
  - @crowi/api-contract@2.0.0-alpha.27

## 2.0.0-alpha.26

### Patch Changes

- 1773ab0: Update `hono` to 4.13.11 or later. A vulnerability had been reported in earlier releases where `serveStatic` decoded the request path a second time and let a request skip middleware on static paths; Crowi does not serve files through `serveStatic`.
- Updated dependencies [1773ab0]
  - @crowi/api-contract@2.0.0-alpha.26

## 2.0.0-alpha.25

### Minor Changes

- 2f353d3: Administrators can now switch HTML sanitization for Markdown from the Security admin page (on by default): turning it off allows decorative style/class, passive layout elements and external HTTPS iframes in page bodies and the edit preview from the next time a page is opened, without modifying stored bodies. Even when off, author CSS background images (URL and other resource references) and CSS variables stay unavailable, and a style whose parsing does not match or that repeats a declaration is dropped as a whole attribute. External HTTPS iframes receive a fixed permission grant and only an initial Web, API or artifact origin is excluded, while ordinary Web pages can no longer be framed under either setting (the artifact relay document is the only exception). The Security settings API now also accepts partial updates, saving only the fields that are sent.

### Patch Changes

- 52a2d23: The web app now always renders page, history and preview HTML through a strict allow-list sanitizer, so arbitrary HTML and CSS written in a page body (scripts, event handlers, `style`, custom `class`, unknown attributes) no longer take effect, while generated output such as code highlighting, math, diagrams, link cards and URL expansion keeps its current look, and the stored page body is never changed. The renderer stamps generated HTML with an origin mark and its pipeline version moves to 2.0.0, so existing pages are recomputed on read. Markdown and HTML links with `javascript:`, `vbscript:` or `data:` URLs lose their href and show their label as plain text while ordinary links such as `tel:`, `file://` and `slack://` are kept, and images with a non-raster `data:` URL (such as SVG) or a disallowed scheme are shown as their alt text. `@crowi/api-contract` gains the shared `html-sanitizer` subpath.
- f8fc038: Page list rows (page lists, bookmarks, profile pages, search results and recently viewed pages) no longer load or return the latest revision's body, rendered AST and metadata, which makes long lists lighter and faster. The revision object is still present on each row with its id, path, author and content type; fetch the page itself to read its body. The portal page shown above a list is unchanged, and `crowi recent --json` and `{{revision.body}}` templates no longer include the body.
- 7779fff: Page list rows (page lists, bookmarks, profile pages, search results and recently viewed pages) no longer read each page's stored collaborative-editing state from the database, which can be several megabytes per page. Long lists load faster and use less memory; the response is unchanged.
- Updated dependencies [2f353d3]
- Updated dependencies [52a2d23]
- Updated dependencies [f8fc038]
  - @crowi/api-contract@2.0.0-alpha.25

## 2.0.0-alpha.24

### Major Changes

- 24e3fcf: Artifact authors now get the link rules before they write and a fixed correction message when a save is refused. The MCP write tools describe the allowed link forms, the query and reserved-route bans, and the `%25` spelling for a literal percent sign, and a rejection carries an optional `diagnosticCode` that REST, MCP and the CLI show the same way. An absolute link to a reserved route is now refused at save time, which also applies when restoring an older revision that contains one; the web "restore this revision" action now shows the rejection reason together with how to fix the body through MCP or the CLI and save it with the current revision ID.

### Minor Changes

- 885d09f: Add `crowi recent` to list the pages you can read in order of last update, newest first, without a search query or a search plugin. `--prefix <path>` narrows the list to pages whose path literally starts with the given text (case-sensitive, no regular expressions), and `--limit` / `--offset` page through it. The list endpoint `GET /api/pages/list` gains the matching `path_prefix` query and an `appliedPathPrefix` response field; the CLI refuses to print a prefix result the server did not confirm, so an older server fails clearly instead of returning an unfiltered list.

### Patch Changes

- 1636111: Update the dependencies sharp to 0.35.5, which ships a librsvg with a fixed vulnerability, and the MCP TypeScript SDK to 1.32.1, which fixes an advisory in its OAuth client. Crowi uses the SDK only as an MCP server, so it did not reach that client code.
- 8e845a1: Artifact pages can no longer be edited by mistake as Markdown: the Web hides every body-edit entry for an artifact page and shows a notice that points to the CLI or MCP when its edit URL is opened directly, and the server now checks the current revision's type on every body save (including internal writers and the realtime collaboration save path) so an artifact body is only stored together with a validated HTML write, while CLI / MCP updates that omit the type, version restore, history, download, rename and permission changes keep working.
- 0978619: A fresh install no longer flips from Japanese to English with a page reload right after setup. Without a language cookie the web app now picks the language from the browser's Accept-Language header, and accounts created through the installer, self-registration, invitations and external sign-in start with that language instead of always English.
- b5ab1b1: Fix page history tracking being undone by a content save, which could give two revisions of the same page the same sequence number, and fix pages with an explicit null history counter never starting to record history.

  A save made from a stale copy of a page that another request had just promoted wrote the default tracking state back, so the page fell back to untracked and the next save sequenced a second revision as number 1. The two history fields no longer have schema defaults, so a stale save leaves them alone, and a content save no longer promotes a page that already holds sequenced history. `crowi-admin page-history repair --scan` now finds pages that fell back this way, puts them back to tracked when their sequence numbers are free of duplicates (reported as restored), and reports the rest as blocked without changing them. After upgrading, run `crowi-admin page-history repair --outbox --scan` once.

- 9b81e1d: GET /pages/list now returns a 500 internal error for every request shape when listing fails, instead of an empty list for requests without `path_prefix`. The rename dialog shows an error with a retry button, and blocks the move, when its subpage list cannot be loaded.
- Updated dependencies [24e3fcf]
- Updated dependencies [8e845a1]
- Updated dependencies [885d09f]
- Updated dependencies [0978619]
- Updated dependencies [9b81e1d]
  - @crowi/api-contract@2.0.0-alpha.24
  - @crowi/collab@0.1.0-alpha.7

## 2.0.0-alpha.23

### Minor Changes

- af3068c: Artifact pages can now link to other wiki pages with ordinary `a` / `area` links (absolute, relative to the artifact's own page, or with a `#fragment`): a normal click or Enter moves the wiki to the page in the same tab, cmd/ctrl-click and `target="_blank"` open a new tab, and the wiki only follows links to regular wiki pages while the reader is actually interacting with the artifact, asking for confirmation instead when the link was activated right after the page opened or after the reader acted on the page around the artifact.

### Patch Changes

- c9e05ae: Artifacts whose height scales with the viewport, such as a stack of full-screen slides, no longer make the frame grow endlessly up to its cap; the frame stops at the height it first reached and the content scrolls inside it.
- c494fa1: Update the dependency `nodemailer` to 10.0.13, which fixes a malformed SMTP envelope recipient produced from an address whose local part is quoted. Crowi hands it the recipient addresses of the mail it sends, such as user invitations and notifications.
- Updated dependencies [af3068c]
  - @crowi/api-contract@2.0.0-alpha.23

## 2.0.0-alpha.22

### Minor Changes

- 0b2ea32: An HTML artifact page now grows to fit its content, so the page scrolls as one document instead of showing a second scrollbar inside the artifact's frame, and the page title carries an "Artifact" pill above it, like the one a portal carries in its header.

  To make the height measurable, the artifact delivery route (`GET /api/artifact/{pageId}/{revisionId}`) now appends one fixed script after the stored document that reports the document's height to the page, and its `Content-Security-Policy` always authorises that script by hash — so `script-src` is no longer `'none'` for an artifact without scripts of its own. The stored HTML is unchanged, and the download route still returns exactly what was stored. A document that sizes itself from the viewport (for example `min-height: 100vh` plus padding) stops growing the frame after one step and scrolls the remainder inside it; until the first report arrives, the frame keeps its previous fixed height.

- 79fd616: The api now emits structured NDJSON log records with per-request correlation (`LOG_LEVEL` selects the severity floor, default `info`), and every fatal process event (a startup failure, an uncaught exception, or an unhandled promise rejection) is now captured by an installed handler and reported as one such record before the process exits — previously, an unhandled rejection under Node's `warn`, `warn-with-error-code`, or `none` unhandled-rejection modes left the process running instead of exiting, and it now exits with status 1 the same way the `default`/`throw` modes always did, which means any collaborative-editing checkpoint still inside its debounce window at that moment is no longer flushed by graceful shutdown and is lost.

### Patch Changes

- 746d2c1: The App admin page's status card now shows the actual configured registration mode (Open / Restricted / Closed) instead of always displaying the literal string "open", and Restricted is now correctly described as requiring admin approval rather than being invitation-only, matching the Security admin page's labels and wording.
- b687b99: An HTML artifact page can now be maximized to fill the browser window, for artifacts wider than the page column, and from there switched to full screen where the browser supports full screen for page elements (not on iPhone). The artifact keeps its state across both: its frame is restyled in place, never reloaded. Escape or the Restore button returns to the normal page; Escape works even while focus is inside the artifact, forwarded by the script artifact delivery appends, unless the artifact handles Escape itself. The sandboxed-content notice stays visible while maximized.
- 053de40: The page-history repair scan (`crowi-admin page-history repair --scan`) no longer jams a page's history outbox when two scans race over the same unsequenced Revision: the claim now reads the page's allocator before re-checking the Revision, so a claim that lost to a concurrent scan is retried instead of committing an entry that could never materialize and burning a sequence number.
- 6f874b9: Fix a subtree rename reporting failure for pages that actually moved. A page whose history tracking has not started and cannot be started by the rename itself — it has no revision, or its revision pointer fails the ownership check — moves without producing a `page_renamed` event, and a subtree move containing such a page was reported as a deterministic `partial` failure even though every page in the tree had landed at its destination. The member and root operations were also left permanently unfinished rather than settling as completed. A member record that could not be carried by the move at all (its recorded source and destination are the same path) continues to report failure as before; only pages that genuinely moved are affected by this fix.
- Updated dependencies [746d2c1]
- Updated dependencies [0b2ea32]
  - @crowi/api-contract@2.0.0-alpha.22

## 2.0.0-alpha.21

### Minor Changes

- 970a8d0: MCP tools and the `crowi` CLI can now write and read HTML artifact pages (RFC-0020). `crowi_create_page` / `crowi_update_page` accept an optional `content_type: 'markdown' | 'artifact'` field, and their results — along with `crowi_get_page` / `crowi_get_revision` — report a page or revision's `content_type`. `crowi create` / `crowi update` gained a matching `--type <markdown|artifact>` flag (never inferred from a file extension or body content), `crowi get --json` reports `contentType`, and `crowi edit` opens an `.html` temp file for an artifact page while preserving its kind on save. A rejected artifact write is now shown with the server's rule identifier, reason, and (when applicable) offending target — via the CLI's exit code 6 and an enriched message, and via MCP's `isError` result text and `structuredContent`. All of this is additive: an existing MCP or CLI caller that never passes `content_type` / `--type` keeps behaving exactly as before.
- 0fef93e: Add the HTTP surface that serves a stored HTML "artifact" page's bytes (RFC-0020): `POST /api/pages/{id}/artifact-url` mints a 60-second signed URL for a granted page's current (or a specified historical) artifact revision, `GET /api/artifact/{pageId}/{revisionId}` serves those bytes to that signed URL alone (no cookie, no session — the token is the only credential, and it is the endpoint an HTML artifact page's sandboxed preview will load from once later phases add that preview), and `GET /api/pages/{id}/artifact-download` downloads the same bytes as a plain attachment under normal session/PAT auth, working even when artifact delivery has not been configured on this server. The serve route's response carries the fixed security headers required to keep a served artifact from reaching Crowi's own origin, cookies, or API; the download route omits them deliberately, since it hands the bytes to the browser as a plain attachment rather than a document to render. Until later phases add the page shell that requests a delivery URL, this only changes what the API surface accepts and returns.
- bee7d66: `POST /api/pages` and `PUT /api/pages` accept an optional `X-Crowi-Page-Content-Type: markdown | artifact` header (RFC-0020) declaring whether the request body is Markdown source or a self-contained HTML "artifact" document. An artifact body is validated and normalized before it is stored, and `POST /api/pages/revert-to-revision` re-validates a stored artifact Revision the same way before stacking it as a new revision. Omitting the header on a create defaults to Markdown; omitting it on an update keeps the page's current kind. A declared kind that conflicts with a page's existing kind, or a body that fails validation, is rejected before anything is written, with a stable machine-readable reason and no author content echoed back. Writing an artifact page requires an operator to have configured artifact delivery — until then, and until later phases add a way to view a stored artifact page, this only changes what the write API accepts.
- d3a10b3: Unify every JWT/HMAC signing secret Crowi issues — Web session access/refresh tokens, OAuth access tokens, OAuth sign-in state, and the realtime collab/presence/notifications/mail tokens — onto a single required `SECRET_TOKEN` environment variable, replacing the previous split between a DB-config-backed `app:secret`/`SECRET_TOKEN` fallback chain for Web/OAuth and a separate `WS_TOKEN_SECRET` for the realtime channels.

  The api now refuses to boot if `SECRET_TOKEN` (or its accepted legacy alias `WS_TOKEN_SECRET`, checked first for backward compatibility) is unset, empty, whitespace-only, or a known placeholder value, in every `NODE_ENV` and regardless of `CROWI_MULTI_INSTANCE` — this closes a gap where a fresh install could sign real user credentials with a public, world-known fallback secret. A non-placeholder value under 32 characters only fails boot in production and only warns elsewhere, matching the existing severity policy the realtime-channel secret already had. Setting both `SECRET_TOKEN` and `WS_TOKEN_SECRET` to different values now logs a boot warning naming which one wins, so a key rotation that adds the new name without removing the old one does not silently keep signing with a leaked value.

  Upgrading invalidates every outstanding Web session access/refresh token, OAuth access token, and OAuth sign-in state cookie that was signed under the old public fallback (the literal `your-secret-key`, which is now itself a rejected placeholder, so it can never be re-entered as `SECRET_TOKEN` to keep those tokens alive) or under a Config-collection `app:secret`/`SECRET_TOKEN` row, since that DB-backed resolution path has been removed entirely and those rows are no longer read; a Config-signed token only keeps verifying if you set the exact same raw value as the new `SECRET_TOKEN`. A deployment that already had a valid `WS_TOKEN_SECRET` is the one case spared automatically: the realtime collab/presence/notifications/mail tokens keep signing and verifying unchanged with that same raw value (including any legacy leading/trailing whitespace), though its Web/OAuth tokens still need the re-authentication above, since they were never signed with `WS_TOKEN_SECRET` before this change. A deployment that had neither variable set won't boot until one is configured, and once it is, every previously issued token is invalidated. OAuth refresh tokens and personal access tokens are unaffected either way, since both are validated against a stored hash rather than a signature. Roll out with a drain-first sequence — stop every old-version replica before starting new-version replicas with the same `SECRET_TOKEN` value — rather than running mixed versions or mixed secret values concurrently.

### Patch Changes

- 0a8bff6: Viewing an HTML artifact page (RFC-0020) now reads and operates like the rest of Crowi instead of standing out as a special case. The whole page column — title, page actions, body, comments, backlinks, and attachments — widens to use the space the table-of-contents rail would otherwise occupy, and the app header widens to match. The page menu drops "Copy markdown" and "Make this a portal" (neither means anything for HTML) and replaces "Download markdown" with "Download HTML", which always saves the file as a browser download rather than opening it; history, rename, delete, like, watch, share, and comments all still work exactly as they do on a Markdown page. Page lists, the sidebar tree, and search suggestions mark an artifact page with a small icon next to its title (not a status pill, since being an artifact is a permanent trait of the page, not a temporary state).

  Search treats an artifact page's HTML body as non-text: it is excluded from the search index on every backend (the built-in MongoDB search, Elasticsearch, and OpenSearch), so a keyword that only appears inside the markup will not match it, and a result row for it only ever shows a snippet when its path is the match. The page itself is still fully findable by its path and title.

- Updated dependencies [0a8bff6]
- Updated dependencies [0fef93e]
- Updated dependencies [bee7d66]
  - @crowi/api-contract@2.0.0-alpha.21

## 2.0.0-alpha.20

### Minor Changes

- e141321: Add a blocking preflight migration, `page-liker-seenusers-to-relations`, that moves `pages.liker` / `pages.seenUsers` into the independent `likes` / `seens` collections and then removes both fields from `pages`. This affects every deployment up to and including alpha.17, not only v1 — those legacy arrays are still how earlier alpha releases stored Like and seen-by membership. Until this migration is applied, the api refuses to boot under the default `block` preflight policy, because the `likes` / `seens` unique index does not exist yet and Like / seen-by counts read as zero. Applying it requires a maintenance window: stop all writers, take a MongoDB backup, then run `crowi-admin migrate apply --id page-liker-seenusers-to-relations` before starting the new binary. See the "Migrating Like / seen-by relations" section of the v1 upgrade guide for the full runbook and failure-recovery steps.
- 35e4640: Open the whole month in the page sidebar when you are inside a date hierarchy. Crowi's flow-note idiom (`<notebook>/YYYY/MM/DD/<title>`) leaves one or two pages under each day, so the sidebar used to show a column of bare day numbers and open only the day you were on — a shape that says nothing about what any other day holds. From a `YYYY/MM/` node and anywhere below it, every day of that month now lists the pages inside it, turning the rail into a readable month log; a year node still lists only its months, as before. The node you are on is scrolled into view when the opened month runs longer than the rail. `GET /pages/children` gains an optional `depth` (1-2, default 1) that widens the response to that many levels, returned as one flat list where each row carries its full path; the server already scanned the whole subtree, so a deeper request costs no extra query, and omitting `depth` returns exactly what it always did.

### Patch Changes

- 9ef12db: Tell MCP clients how to write a link to a wiki page. The server's instructions covered path shape, page placement and the edit lock, but said nothing about turning a page into a URL — so an assistant handing someone a link had to guess, and a helpful extra round of percent-encoding turns `%20` into `%2520`, which addresses a page name nobody saved. The instructions now name the ID form as the link to prefer, state that a space in a page path is written `+`, and say not to encode a URL that is already a URL.
- 35aa704: Close 20 security advisories, including a critical one. Next.js moves to 16.3.3, which fixes unauthenticated remote code execution through the image optimization API when it handles AVIF files, and a second unauthenticated path that only affects Windows-hosted servers. Hono moves to 4.13.5 or later, nodemailer to 9.1.1, sharp to 0.35.4, and js-yaml to 4.3.2 on the 4.x line and 3.15.2 on the 3.x one. Three dependencies Crowi does not declare itself — svgo, baseline-browser-mapping and the 3.x js-yaml — are pinned to their patched versions, because no parent of theirs offers a version that already resolves there.
- 530670f: Fix a subtree move being reported as failed when it had fully succeeded. Renaming a subtree commits each member in three writes — the page move and the staged history event land together first, the event row is written a few round-trips later, and the operation's result is cached later still. Crowi only looked for the event row, so a delivery that arrived in that gap — a client retry after a timeout, a double submit, or a single request whose history write failed after the pages had already moved — found no proof the move had happened and answered `Failed to move the whole subtree — some pages may already have been moved`, even though every page had moved and every history entry was intact. Completion is now read from the staged entry as well as the row, from a single primary-pinned snapshot, so the gap reports success like any other moment.
- Updated dependencies [35aa704]
- Updated dependencies [35e4640]
  - @crowi/api-contract@2.0.0-alpha.20
  - @crowi/plugin-api@1.0.0-alpha.11

## 2.0.0-alpha.19

### Patch Changes

- 6d0f529: Physically deleting a page (hard delete, redirect stub cleanup during rename/restore, draft cancel, and the compensating delete on a failed draft creation) now also removes that page's WATCH/IGNORE rows and any Backlink row where it is either the link target or the link source, so a deleted page no longer leaves orphaned watcher subscriptions or dangling backlink graph entries behind. The cleanup is best-effort, matching the existing storage-hygiene cleanup already run at the same point in the deletion pipeline: a failure only logs a debug message and never affects the deletion's own success or response.
- Updated dependencies [518640a]
  - @crowi/plugin-api@1.0.0-alpha.10
  - @crowi/api-contract@2.0.0-alpha.19

## 2.0.0-alpha.18

### Patch Changes

- e0dd589: Migrate the last 4 eslintrc-based configs (the repo root, `@crowi/api`, `@crowi/collab`, `@crowi/plugin-search-mongo`) to flat config (`eslint.config.mjs`), so every workspace in the repo now lints through the same config format that `@crowi/web` and `@crowi/site` already used. `eslint` itself moves into the pnpm catalog at `^9.39.5`, so all 7 linted workspaces share one version instead of the previous 8.57.1/9 split.

  This is dev tooling only — no runtime behavior, public type, or API shape changes. Every workspace's lint output was diffed line-by-line against the pre-migration baseline and came back identical (0 errors, same warnings, same files, same line numbers), including `@crowi/api`'s guard rules that block ad hoc test-file DB connections and direct Redis `.duplicate()` calls outside the one helper that installs an error listener first — those guards were restructured from 3 eslintrc override blocks down to 2 flat-config entries (flat config turned out to share eslintrc's "later config replaces, not merges, a repeated rule key" behavior, so the restructuring is a smaller version of the same workaround, not a different one) and their existing regression test (`packages/api/src/test/eslint-db-guard.test.ts`) still passes unmodified assertion-for-assertion, now driving the real flat config via ESLint's Node API with `cwd`-only discovery instead of the removed `useEslintrc` option.

  `eslint` stays on the 9.x series rather than moving to 10: `eslint-config-next` (used by `@crowi/web` and `@crowi/site`) pins `eslint-plugin-react`, whose latest release (7.37.5) calls two APIs ESLint 10 removed outright, so linting a `.tsx` file crashes rather than warns. There is currently no published `eslint-config-next` release that resolves this. Flat config is unaffected by that gap — ESLint 9 already reads it natively — so this migration removes eslintrc from the repo entirely without waiting on the upstream fix; bumping to ESLint 10 later is a single catalog version change once `eslint-plugin-react` supports it.

- ca28907: `crowi-admin rebuild backlink` no longer destroys the backlink index when a page has no revision. The rebuild deleted every backlink up front and then crashed on the first page whose revision was missing, leaving the instance with no backlinks and no working way to restore them — the rebuild is itself the documented recovery path. It now resolves every link before deleting anything, so a failed run leaves the previous backlinks in place, and pages without a revision are excluded from the scan.
- ba38a7e: Upgrade `jest` / `@types/jest` / `jest-environment-node` from the 29.x series to 30.5.0 / 30.0.0 / 30.5.0 across the 16 workspaces that share these versions through the pnpm catalog. `ts-jest` stays on 29.4.12 (already accepts `jest@^30`) and `packages/web`'s vitest stack is untouched — this is a test-tooling-only change with no observable behavior difference for users of any of these packages.

  `@crowi/api`'s three custom Jest extension points (the `CrowiEnvironment` test environment's `handleTestEvent`, the `FailureTaxonomyReporter`'s `onTestResult`/`onRunComplete`, and `globalSetup`'s MongoDB connection resolution) were individually verified against jest 30 and continue to work unchanged, as does the `--no-sparkplug` Node 24 V8 workaround the api's test script depends on.

- d1fc876: Upgrade the `redis` client dependency from 4.7.1 to 6.2.1. Redis-backed features (config sync, presence, rate limiting, LRU, editor-cap, link completion, collab) behave the same as before; `ioredis` (used by the realtime-collab Redis extension) stays on 5.x since the extension pins that major.
- af4d198: Fix rename so it promotes an untracked page to tracked history in place instead of silently skipping its history event.

  A page created before history tracking existed, or otherwise never promoted by a content save, previously moved successfully on rename but recorded no `page_renamed` event and never became history-tracked — and in a subtree rename, such a member was reported as a failure even though its page moved correctly. Rename now checks the page's current revision pointer right before the move: if it is untracked but owns a valid revision, that page is promoted to tracked history in the same request, the move proceeds as an ordinary tracked rename, and the event is recorded. A page with no revision pointer, or whose pointer cannot be confirmed to belong to it, is left exactly as before — it still moves, just without gaining history tracking. A promotion that cannot complete safely (a transient conflict) is reported the same way other transient rename conflicts are, and retrying succeeds.

- 3dad335: Fix a race in subtree rename where a concurrent duplicate delivery could report a page as failed to move even though the rename succeeded.

  When two deliveries of the same rename request raced under load, a member page's fan-out could read its operation record as missing right before the other delivery created it and moved the page, then derive a from/destination path pair that was already the destination on both sides. That mismatched the delivery that actually moved the page and was reported back as a failure, even though the page landed correctly and no data was lost. The fan-out now reads the page before its operation record and reads that record from the primary, so a request racing a concurrent move always sees either the pre-move page or the already-created operation, never a mix of the two (AC-1, AC-2). Retries on the already-moved page still resume from the saved from/to path (AC-5), duplicate requests with a different body are still rejected before fan-out (AC-3), and all three member-key lookups now read from the primary (AC-4).

- a334308: Upgrade TypeScript 5.8 → 6.0 across the whole workspace catalog, plus the two tools whose own peer ranges gated it: `ts-jest` 29.3 → 29.4 (the current version still excluded TS 6) and `@typescript-eslint` 6.21 → 8.68 (moved into the catalog so all five workspaces that declare it directly stay in lockstep). `eslint` itself is untouched, jest stays on the same major, and TypeScript 7 (a native/Go rewrite still landing ecosystem-wide support) is out of scope — this bump is the sanctioned bridge release for that eventual move.

  Runtime behavior and every public type/API shape are unchanged; the generated `.d.ts` output was diffed against the pre-upgrade build across all 316 declaration files and the only differences found were union-member reordering (an internal declaration-emitter artifact, byte-identical content once sorted) with zero content changes.

  Two compiler-level fallouts were absorbed without weakening `strict` or any other type-safety setting:

  - TS 6 hard-errors on two now-deprecated `tsconfig` options that will disappear in TS 7 (`moduleResolution: "node"` and any `baseUrl`, the latter also implicitly injected by `tsup`'s own declaration bundler on every workspace that ships a `.d.ts`). The shared `tsconfig/base.json` now sets `ignoreDeprecations: "6.0"`, which is TypeScript's own documented bridge flag for this exact transitional release; actually migrating off these options is real resolution-strategy work that belongs with the eventual TS 7 move, not this version bump.
  - TS 6 stopped auto-including `@types/*` packages for workspaces using `moduleResolution: "bundler"` unless a tsconfig's `types` array names them explicitly. Several `library.json`-based packages picked up this newly-required `types: ["node"]` / `types: ["jest", "node"]`, matching the explicit-`types` convention several sibling packages (`svg-sanitize`, `admin-cli`, the search plugins, etc.) already used for the same reason.

  `@typescript-eslint` 8's `recommended` preset also added `no-require-imports` (superseding the deprecated `no-var-requires` most call sites already had a justified `eslint-disable` comment for) and tightened `no-empty-object-type` against empty `interface X extends Y {}` declarations. Every new diagnostic was resolved individually: existing suppression comments were extended to cover the new rule name, a handful of genuinely dead/redundant `require()` calls were deleted, two `require()` calls were converted to static imports, and three `Pick<...>`-only marker interfaces became plain type aliases (a mechanical, meaning-preserving rewrite, not a design change).

  `@crowi/web` and `@crowi/site` lint through `eslint-config-next`, which bundles its own `typescript-eslint` dependency rather than reading the workspace catalog. That bundled copy (8.53.0) declared `typescript: >=4.8.4 <6.0.0`, a TS6-excluding range. A `pnpm.overrides` entry (`"typescript-eslint@<8.68.0": "8.68.0"`) forces it to the same 8.68.0 already used directly by the five workspaces above, whose peer range (`>=4.8.4 <6.1.0`) accepts TS 6. No new lint errors surfaced in either workspace after the bump.

  One TS6-excluding tool remains in the graph with no available fix: `openapi-typescript` 7.13.0 (used only by `@crowi/api-contract`'s dev-time OpenAPI-types codegen script, `scripts/generate-openapi-types.ts`) declares `typescript: ^5.x`, and 7.13.0 is still the latest release. This surfaces only as a non-fatal `pnpm install` peer-dependency warning — pnpm does not fail installs on unmet peers by default, and the tool isn't part of `type-check` / `build` / `test` / `lint`. It was verified functionally: `pnpm --filter @crowi/api-contract generate` runs clean under TS 6, and `pnpm check:openapi` confirms the regenerated artifacts are byte-identical to the committed ones. Revisit once openapi-typescript ships a TS6-compatible release.

- Updated dependencies [e0dd589]
- Updated dependencies [ba38a7e]
- Updated dependencies [a334308]
  - @crowi/collab@0.1.0-alpha.6
  - @crowi/plugin-api@1.0.0-alpha.9
  - @crowi/runner@0.1.0-alpha.3
  - @crowi/api-contract@2.0.0-alpha.18

## 2.0.0-alpha.17

### Minor Changes

- c3329f5: Permanently deleting a page now leaves a record of who did it and when (RFC-0021). Until now a hard delete removed the page and everything attached to it, so the question "who deleted this?" had no answer anywhere — the page's own history went with it. The new record survives because it is not attached to the page at all: it keeps the path the page last occupied, who deleted it, and when, and nothing else. No title, no body, no permissions, no share tokens — deleting a page still deletes its content, and the record is not a backdoor to reading it. Only a user's own permanent deletion is recorded; internal cleanups such as cancelling a draft or removing a redirect stub are not, so the record always means a person deleted something rather than the system tidying up. The record is written before the page is removed, so an interrupted deletion leaves a visible record beside a page that still exists rather than silently losing the evidence. Records are visible to administrators only, through three new admin endpoints — recent deletions, deletions of a known page id, and deletions at a given path — and they never appear in a page's own history. They do not expire on their own: an administrator erases them explicitly, one record or one path at a time, and the erasure itself is logged by identifier so that it stays auditable without recording what was erased. There is deliberately no "erase everything".
- 33cb08f: Add self-service OAuth session management under Settings > Security. Users can now see a list of the OAuth refresh-token rotation-chain tips issued to apps they've authorized (client name, granted scopes, when authorized, when last refreshed, and when it expires) and revoke any of them individually. Revoking stops future token refreshes reachable from that row, but an already-issued access token remains usable until it naturally expires (up to 1 hour by default) — there is no immediate-revocation mechanism for access tokens. The new `GET /me/oauth-sessions` and `DELETE /me/oauth-sessions/{id}` endpoints never expose the underlying token or its hash, and never include the browser's own web login session in the list.
- A page's history now shows what happened to the page itself, not just its content. Renames, visibility changes, moves to the trash, restores and draft publishes appear as their own rows — who did it and when — interleaved with the content revisions in the order they happened, on one timeline (RFC-0021). Each row carries the concrete detail behind it: a rename names the old and new paths and whether a redirect was left behind, a visibility change names both sharing levels, and trash and restore rows name the path the page left or returned to. Comparing revisions works as before — only content rows are selectable, and the default comparison still opens on the most recent change. A new `GET /pages/{pageId}/history` endpoint backs the screen, paginated by an opaque cursor and readable by anyone who can read the page. Pages whose history predates this release keep showing their revisions, simply without a position in the metadata ordering, and users who have since been deleted or suspended appear as an unknown user rather than by name.

  **Clients other than the built-in UI must be updated before upgrading.** `POST /pages/rename`, `POST /pages/rename-subtree`, the soft-delete branch of `DELETE /pages`, and `POST /pages/revert` now require an `Idempotency-Key` header. Each of those runs as a durable operation: a repeated delivery of the same request returns the current page with `Idempotency-Replayed: true` instead of moving anything twice, and the same key sent with a different destination is refused with 409 `IDEMPOTENCY_KEY_CONFLICT`. Hard delete and internal callers such as user-page activation are unchanged and record nothing.

  **Replace every api replica at once when upgrading to this version rather than rolling them.** While a page is between the two writes of a move it is briefly excluded from reads, listings and search rather than being served under an ambiguous path, and a replica running an older version does not recognise that state — it can start a second move on top of one already underway, leaving both unfinished. A single-instance deployment satisfies this automatically. A move interrupted by a crash leaves the page in that recoverable state, and `crowi-admin page-history repair --transitions` settles it or reports it with the operation, page and path so an operator can act; it never rewrites a page whose state it cannot classify.

  Hard-deleting a page or cancelling a draft purges that page's history events, so a deleted page's history never outlives it. Page creation and draft cancellation deliberately record nothing. Page content, search indexing, backlinks, notifications and live-collaboration updates are unaffected.

- c810729: Saving local storage, AWS S3, or Elasticsearch configuration from `/admin/plugins` now runs a non-blocking connectivity/permission check right after the existing save and hot-reload finish. Local and S3 do a real `put` / `get` / `delete` round trip under a reserved key namespace, entirely separate from uploaded attachments; Elasticsearch calls the cluster's `info` API once. The admin UI shows the outcome next to the existing save toast — "saved, but verification failed" with one of a small set of fixed reasons (unreachable, authentication failed, not found, write denied, unknown) — without ever undoing the save; a failed check is informational only.

  The check always reflects just the api instance that answered the save request, never a cluster-wide result, and every form control (including the linked-identities confirmation dialog) is disabled while a save is in flight so edits can't race the response.

  Plugin authors can opt into the same mechanism via the new optional `CrowiPlugin.verifyConfig` hook in `@crowi/plugin-api`, documented in that package's README.

- d55357e: Turn a plain `<br>` / `<br/>` / `<br />` line break (tag name case-insensitive, such as `<BR>`) in a paragraph, heading, or table cell into a real line break on non-web clients instead of a placeholder for unrenderable content — non-web clients on the versioned AST contract treat raw HTML as opaque content and used to show a visible placeholder for a bare `<br>` even though its meaning is fully known, but the renderer now normalizes it into the same canonical line-break node it already produces for an ordinary manual line break, as long as nothing else in that paragraph, heading, or table cell is raw HTML (a `<br>` that shares a cell or paragraph with other raw HTML, for example a cell mixing `<b>bold</b>` with a line break, is left exactly as it renders today); table cells with multiple line breaks (`a<br>b<br>c`) get every one of them, and one cell's raw HTML no longer blocks a normalized line break in a neighboring cell of the same row, while a normal paragraph or table cell with no other raw HTML in it keeps the exact same appearance in the browser — the same visual line break, just carried on a wire type non-web clients already understand; for sites that have enabled the optional Crowi 1.x compatibility plugin, a `<br>` directly after a heading written without a space (`##heading<br>body`) is now treated the same as a real line break there too, which means the blank line that plugin used to leave behind is gone; existing pages pick up the new rendering the next time they're viewed, and an operator can also run `crowi-admin rebuild rendered-ast` to backfill the stored copy in bulk.

### Patch Changes

- 0bfad27: Saving an auth provider plugin's credentials (e.g. `@crowi/plugin-google`'s OAuth client id/secret) from `/admin/plugins` now requires confirmation when users are already linked through that provider. The save returns a 409 with the number of linked users; resubmitting with `confirmLinkedIdentities: true` proceeds. The admin UI shows a confirmation dialog with the count and re-sends automatically when confirmed. Saves that touch only unrelated settings, plugins with zero linked users, or plugins that register no auth driver are unaffected.
- a113cf2: If two initial-setup requests race and one finishes while the other's configuration write fails partway through, the finished setup's configuration is no longer deleted — the public installer stays closed and keeps reporting "already installed" instead of reopening and exposing an uninstalled-looking instance.

  When a configuration save fails partway through, the running instance now serializes its config-changing writes so a different save that succeeds in the same window is never rolled back by the failed save's own recovery reload, and the ordering holds all the way through that failed save's own reconfiguration, not just its database write.

  After a configuration save fails partway through, the instance that attempted the write now reconfigures itself the same way every other instance does — publishing the change to other instances exactly as before — instead of being left running against the old configuration while its own in-memory cache has already moved on. A plugin that writes its own configuration back while reacting to that reconfiguration cannot deadlock the instance, and a normal successful save still reconfigures only once, from the admin action that made it.

- 5270087: Saving admin settings that fail to persist to the database now returns an error instead of a false 200, and the failed value is no longer applied to the running instance or its replicas — a reload used to silently show the pre-save value with no indication anything had gone wrong.
  This also fixes plugin config saves: a connectivity-check notice ("saved, but verification failed") could previously appear for a value that was never actually written to the database.
  `PUT /admin/app` and `PUT /admin/mail` can now return a 500 on a write failure, matching the existing behavior of `/admin/auth`, `/admin/security`, and `/admin/plugins/config`.
- 0d205c7: When saving admin settings partially fails to persist (some keys wrote, others didn't), the running instance now reloads its configuration from the database instead of leaving stale values in memory — every replica's in-memory config stays in agreement with what's actually stored, and the write failure still surfaces to the admin as before.

  If the very first setup fails to write its seed configuration to the database, the installer can be reopened instead of permanently reporting "already installed" with no way to proceed.

- 139776e: Fix authorization and recovery gaps in the path-moving commands' re-entry handling (RFC-0021). Replaying a subtree rename after losing access to the page no longer returns its current content — the retry now re-checks the caller's grant at the time of the replay instead of trusting that the original request was authorized. Retrying a rename, trash, or restore that was interrupted mid-move (crashed between entering and leaving its transition) now resumes and completes instead of dead-ending in a 404 that only an administrator's repair tool could clear; a normal (non-retry) request against a page that is genuinely mid-move by another operation now correctly reports 409 "in progress" rather than 404 "not found". Completed path-moving operation records are now removed automatically once their retention period elapses, via a TTL index that was missing from the collection; records still in flight are left untouched. Finally, opening a page's history with an uppercase-hex page id now works past the first page — pagination cursors are compared against the normalized id instead of the raw request parameter.
- 0ee7c5b: Treat every spelling of an attribute-less `<br>` as a line break for non-web clients, not just the three that happened to be listed. A `<br >` or `<br  />` — same tag, same meaning, indistinguishable to anyone reading the page — used to stay a placeholder on clients that read the versioned AST, while `<br>` next to it became a real break. The accepted set is now defined by what the Markdown parser can actually produce: zero or more space, tab, CR or LF before an optional `/`. Attributes, other tags, and text sharing the node still disqualify it, exactly as before.
- 21a7a19: Temporary passwords issued by an admin password reset and by user invitation are now generated from `crypto.randomInt` instead of `Math.random()`, which is not cryptographically secure — its internal state can be recovered from a handful of observed outputs, making later "random" values predictable. Both call sites now share one generator, so a compromised generator can no longer be fixed in one place while leaving the other exposed. The character set (uppercase/lowercase letters, digits, `!=-_`) and the 12-character minimum length are unchanged; the invitation path, which previously produced a shorter value, is now at least as long as the admin-reset path. No change to password hashing, legacy compatibility, or any user-facing flow.
- efec24f: Fix a subtree rename occasionally being reported as a partial failure (HTTP 400) even though every page moved successfully. This happened when two deliveries of the same rename raced each other and the losing one checked whether the move had committed a moment too early, before the confirming record caught up — a timing race, not a logic error that could return the wrong page. No page data was ever affected; only the response reporting was wrong. Concurrent subtree renames now consistently report success when the move actually succeeded.
- Updated dependencies [c3329f5]
- Updated dependencies [5270087]
- Updated dependencies [33cb08f]
- Updated dependencies
- Updated dependencies [c810729]
  - @crowi/api-contract@2.0.0-alpha.17
  - @crowi/collab@0.1.0-alpha.5
  - @crowi/plugin-api@1.0.0-alpha.8

## 2.0.0-alpha.16

### Major Changes

- 9a288e3: Linking a federated identity (Google, or any other configured provider — RFC-0014) from `/me` is rebuilt as three authenticated steps instead of one unauthenticated top-level redirect. Pressing "link" on an unlinked provider now sends an authenticated request that mints the identity-provider authorization URL, then the browser navigates there directly; returning from the provider shows a one-time confirmation on the Security tab ("Link the Google account `xxx@example.com`?", or just the provider name when the provider doesn't return a displayable email) that the user must explicitly confirm before the identity is attached — closing the dialog or navigating away links nothing. The previous flow was unauthenticated at the point the identity provider redirected back, which meant a copied authorization link could be used by anyone to attach an identity provider account they controlled to whichever Crowi account had started that link — a permanent backdoor into that account for whoever opened the copied link. The new flow authenticates both the start and the final confirmation, binds the target account to the server-resolved session at start time (never to anything the callback carries), and re-validates that the account is still active with an unchanged authentication state immediately before attaching the identity.

  **Breaking**: the `POST /api/auth/providers/:name/link-grants` endpoint and the `link`/`link_grant` query parameters on `GET /api/auth/providers/:name/start` are removed; a request using either now fails instead of degrading to a plain sign-in. Normal federated sign-in, unlinking, and `GET /api/auth/providers/identities` are unchanged.

  **Operator note**: because this release replaces the shared OAuth state cookie's linking payload with a flow-specific one, deployments running more than one API replica must drain and replace all replicas at the same time for this release — a one-at-a-time rolling update is not supported, since an old replica can still read (and delete before validating) the new cookie format during the overlap window, which would also break unrelated in-flight sign-ins on that replica. Single-instance deployments satisfy this automatically. Multi-instance deployments must also have `REDIS_URL` configured so the confirmation code is visible to whichever replica handles the follow-up confirmation request.

### Patch Changes

- 2241261: Added a native Google Cloud Storage driver plugin (`@crowi/plugin-storage-gcs`, driver name `gcs`) so operators can store page attachments and profile pictures in a GCS bucket, using Application Default Credentials by default with an encrypted inline service-account key as a fallback.

  - Bucket, optional object prefix, optional project ID, and optional service-account key JSON are configured from `/admin/plugins`; the four fields save together as one encrypted document and hot-reconfigure without a restart while `gcs` is not yet the active driver.
  - Missing-object behavior matches the existing `local`/`s3` drivers exactly (same placeholder/`FILE_MISSING`/derivative-fallback UX), and V4 signed URLs are supported for future direct-delivery use without changing how attachments are served today (still proxied through the Crowi API).
  - The full runner and full Docker image now bundle this plugin (the active driver stays `s3` unless an operator explicitly switches `storage.driver` to `gcs`), and `crowi-admin rebuild storage copy` supports migrating existing files from `local`/`s3` to GCS via a full-stop copy procedure documented in the operations guide.

- Updated dependencies [9a288e3]
  - @crowi/api-contract@2.0.0-alpha.16

## 2.0.0-alpha.15

### Patch Changes

- c1cb3d5: Admins can now see which users have a linked federated identity (RFC-0014) and disconnect one from the user list — the users table shows a linked-account icon per row, and a new row action unlinks a provider. If the target user has no password, the admin unlink issues a random one and shows it once (mirroring the existing password-reset flow); an existing password is left untouched. An admin can never unlink their own identity from this screen, and unlinking is refused instance-wide while password sign-in is disabled, since either would strand the account. The unlink removes the same registration-journal row the self-service unlink already cleans up, so the disconnected provider account cannot walk straight back into the account through the sign-in screen.

  An account with a linked federated identity can no longer have its email address changed by an admin either: `PUT /admin/users/{id}/email` now refuses a different address with `409 EMAIL_LOCKED_BY_FEDERATED_IDENTITY`, the same way the self-service `PUT /me` already does. Unlinking the identity first is the only way to change it. The user-edit dialog no longer has an email field at all — `PATCH /admin/users/{id}` now updates only the display name, and email changes go exclusively through the dedicated "Change email" dialog, so there is exactly one email-writing path to lock.

- ee76fb4: Two or more processes refreshing the same OAuth refresh token at nearly the same time no longer forces a re-login. The server now suppresses rotation-reuse-chain revocation for a short grace window (default 60s, tunable via `OAUTH_REFRESH_REUSE_GRACE_MS`, `0` restores the previous immediate-revocation behavior) after a token is rotated away, while still returning the exact same `400 invalid_grant` response and never issuing a token on the suppressed path — reuse outside the window, and explicit `POST /oauth/revoke` calls, still revoke the whole chain exactly as before. The CLI (`crowi`) now recovers automatically on the losing side of such a race: when a refresh fails, it re-reads the locally stored profile and retries once with the refresh token a concurrent `crowi` process already rotated to, instead of surfacing a spurious session-expired error.
- 3ba4c69: Add the first writer for page history (RFC-0021 Phase 2a): every content save (page create, draft create, HTTP update/revert, collaborative editor save, and `crowi-admin replace url`) now assigns a page-local `historySequence` to its Revision, promoting the page's `historyTracking` to `ready` on its first tracked save. Sequence assignment runs as a separate, resumable step after the existing pointer write commits, never as part of it, so a crash between the two never fails the save — a background/operator repair pass recovers any interrupted assignment. `scanUnsequencedRevisions` now skips Revisions younger than a configurable grace window (`RepairScanOptions.minAgeMs`, default 10 minutes) and Revisions predating a page's tracking start, so it never races a still-in-flight assignment or mis-orders history. No request/response shape, status code, error body, or OpenAPI contract changes — this is purely additive bookkeeping invisible to end users.
- Updated dependencies [c1cb3d5]
- Updated dependencies [3ba4c69]
  - @crowi/api-contract@2.0.0-alpha.15
  - @crowi/collab@0.1.0-alpha.4

## 2.0.0-alpha.14

### Minor Changes

- cb0608a: Render a document-leading YAML frontmatter block as a muted key/value table instead of letting it fall through as a broken horizontal rule and paragraph.

  Pages that start with a `---`-delimited frontmatter block (common when pasting a spec, RFC, or other document with metadata headers) used to render that block as a mangled paragraph, since the renderer had no concept of frontmatter at all. The pipeline now parses a document-leading `---` block, scans it line-by-line into an ordered list of key/value entries (never a full YAML parse, so there is no anchor/alias expansion attack surface), and displays it as a compact two-column table above the body. A frontmatter block that is empty renders nothing; one that is malformed, or exceeds a bounded size, is preserved verbatim as a fenced `yaml` code block so no content is ever lost. A `---` anywhere other than the very first line of the document is unaffected and still renders as an ordinary horizontal rule. Existing pages pick up the new rendering the next time they're viewed; an operator can also run `crowi-admin rebuild rendered-ast` to backfill the stored copy in bulk.

- e8d5fa5: Render GitHub Alerts markers (`> [!NOTE]`, `[!TIP]`, `[!IMPORTANT]`, `[!WARNING]`, `[!CAUTION]`) as titled callouts instead of a block quote with a stray `[!NOTE]` line in it.

  A block quote at the top level of a page whose first line is one of the five markers (upper, lower or mixed case) now renders as a callout with its own English title, icon and accent colour, in both the page view and the editor preview. The quote's contents are otherwise untouched — links, lists, code, images and nested quotes inside it render exactly as they do anywhere else. Anything that is not unambiguously a marker deliberately keeps today's rendering, marker text and all: an unknown token like `[!HINT]`, a marker sharing its line with body text, an escaped `\[!NOTE]`, a marker with no content under it, and a marker inside a list item or another quote. Existing pages pick up the new rendering the next time they're viewed: the renderer pipeline goes from 1.1.0 to 1.2.0, and a page whose stored render output is still 1.1.0 is recomputed while serving that read — nothing is written back to the database, so no save and no migration is needed for the callout to appear. An operator can still run `crowi-admin rebuild rendered-ast` to backfill the stored copies in bulk. During a rolling deployment, replicas still on the previous version keep serving the old rendering for the same page until they are all updated. Clients on the versioned AST contract (the iOS app) receive these quotes as ordinary block quotes with their literal `[!NOTE]` marker line and its line break still in place, so they keep rendering these pages as they do today and need no update.

- 8e881d0: The server now publishes its upload policy at `GET /attachments/upload-policy` (allowed MIME types, extension-to-MIME hints, and per-route size limits), so clients no longer have to guess what an instance accepts. `@crowi/cli`'s `attach add` fetches (and caches per profile) this policy before uploading and rejects an oversized file or a disallowed type locally, instead of waiting for a 413/415 round trip; against an older server that lacks the endpoint (404), it falls back to its built-in extension table exactly as before, so nothing regresses. Profile picture uploads (`POST /me/picture`) now resolve the effective MIME type from the filename when the client doesn't declare a `Content-Type` (the same fallback already used by attachment uploads), so CLI, curl, and MCP clients can finally set a profile picture without declaring one. Profile picture acceptance also moves from an unbounded `image/*` pattern to the same finite image-type allow-list attachments use, plus a 5MB size cap matching the web client's existing crop-dialog guard; a declared `image/*` type outside that list (e.g. `image/tiff`) or a file over 5MB is now rejected, which it previously was not.
- 5096980: Attachment uploads now share a single 50 MB size limit across the "Attach file" button, editor paste, and drag-and-drop — previously these disagreed (100 MB / 10 MB / 50 MB respectively), and the paste limit in particular did nothing to bound memory usage since the request body was already fully buffered before it was checked. Operators can lower the limit with the new `CROWI_UPLOAD_MAX_BYTES` environment variable (a value above 50 MB is clamped to 50 MB, since the limit is also the per-upload memory budget); see the environment variables table in the configuration docs. `GET /attachments/upload-policy` now reports this single limit as `maxBytes.attachment` (the separate `paste`/`dnd` figures are gone), and the editor upload request no longer sends an `intent` field — the web drag-and-drop handler now reads its size ceiling from this policy response instead of a hard-coded constant. If a reverse proxy sits in front of crowi and rejects an upload with its own (smaller) body-size limit before the request reaches the api, the web editor and the `crowi attach add` CLI command now recognize that the rejection didn't come from crowi itself and tell the user to check the proxy configuration instead of reporting crowi's own limit; the deployment docs gained a section on setting the proxy's body-size limit (nginx defaults to 1 MB) to a margin above crowi's own limit, since an exact match can still reject a request crowi would have accepted.

### Patch Changes

- Updated dependencies [cb0608a]
- Updated dependencies [8e881d0]
- Updated dependencies [5096980]
  - @crowi/api-contract@2.0.0-alpha.14

## 2.0.0-alpha.13

### Major Changes

- 0b2656a: BREAKING: `GET /admin/plugins/readiness`'s response shape changes from a plugin-only `{ name, adminPlacement, fields }` issue to a generic `{ id, source: 'plugin' | 'core', label, href, fields }` issue, so this admin-only endpoint's existing contract is not backward compatible for any client parsing the old field names. There is no server-side alias for the old shape. The endpoint path, auth (admin-only JWT), and the underlying "unset field" semantics are unchanged; `@crowi/web`'s own consumer of this endpoint is updated in the same release.

  Admin readiness now also covers core mail configuration, and test-send errors no longer leak internal details to the browser.

  - The `mail:from` sender address (a core setting, not a plugin one) now participates in the same admin readiness check that already covered storage/search plugin config: when it's unset, admins see it in the shared readiness banner (on every wiki page and `/admin/plugins`) with a link straight to `/admin/mail`.
  - `@crowi/plugin-mail-smtp` (`host`) and `@crowi/plugin-mail-resend` (`apiKey`) now declare `readiness` too, so an incomplete SMTP or Resend setup is caught the same way S3/Elasticsearch/OpenSearch already are. AWS SES intentionally declares none — its credentials fall back to the AWS SDK default credential chain, which is a legitimate empty configuration.
  - `mail:from` and the active mail driver's required fields are independent issues — either one being unset keeps mail flagged as not ready.
  - A test-send failure caused by an unset `mail:from` now returns a dedicated `MAIL_FROM_NOT_CONFIGURED` error with a localized explanation and a link back to mail settings, instead of a generic failure. Any other sender/transport failure (e.g. a connection error or bad credentials) is logged on the server only — the browser only ever sees a safe, localized generic message, never the raw exception text.

### Minor Changes

- 9a06104: Add sign-in with Google, as a plugin (RFC-0014). Enable `@crowi/plugin-google` in your runner project, paste a Client ID and secret into the admin plugin screen, and a "Sign in with Google" button appears on the sign-in page without a restart. A first-time federated sign-in picks a username before an account is created, and then follows the instance's registration mode — active immediately when registration is Open, queued for administrator approval when Restricted, refused when Closed. Signed-in users can connect and disconnect providers from Settings, and an unlink is refused when it would leave the account with no way to sign back in. Google gets no special treatment in core: the whole flow (provider list / start / callback / handoff, signed state cookies, PKCE, OIDC verification) is generic, backed by a new auth-driver plugin SDK and a `UserIdentity` linking model, so any other OIDC provider can be added the same way. An email address is honoured only when the provider asserts it is verified, and one that matches an existing local account is never auto-linked — that sign-in is refused, and linking has to be done deliberately from Settings. Requires `AUTH_PUBLIC_WEB_URL` (or `CLIENT_URL`) to be set; see the "Signing in with an external account" operations guide for setup.

### Patch Changes

- 3545265: Backfill an upload's MIME type from its filename extension when the client didn't declare one (or explicitly declared `application/octet-stream`). MCP, curl, and other third-party scripts routinely skip the multipart `Content-Type`, which used to store — and later serve — a file like an uploaded `pixel.png` as a generic download instead of an inline image. `POST /api/pages/:pageId/attachments` and both `paste`/`dnd` intents of `POST /api/attachments/upload` now resolve the same effective MIME, so `attachment.fileFormat` / `mimeType` reflect the actual file type in this case. A client-declared MIME other than `application/octet-stream` is always kept as-is, even if it contradicts the filename's extension, and an unknown or absent extension still falls back to `application/octet-stream` as before. Delivery-side behavior — the `INLINE_SAFE_MIME` allow-list, `Content-Security-Policy: sandbox`, and `X-Content-Type-Options: nosniff` that keep attachment delivery safe from stored XSS — is unchanged.
- f855266: `crowi attach download <id>` downloads one attachment — to a file with `-o`, or to stdout so it can be piped. `crowi attach list` now prints the attachment id at the start of each row, which is what the new command takes. It is served by a new `GET /api/attachments/{id}/download`, a strict counterpart to the delivery routes an embedded `<img>` uses: those answer a missing attachment with the placeholder image and a `200`, which a client extracting bytes cannot tell apart from the real file, whereas this route returns `404` for both a missing record (`ATTACHMENT_NOT_FOUND`) and a missing stored object (`FILE_MISSING`). The CLI also validates the response before writing anything, and removes a partial file if the transfer is cut short, so a saved file is always the whole attachment.
- 0b62bc0: An account with one or more linked federated identities (Google, or any other configured provider — RFC-0014) can no longer move its own email address through `PUT /me`. The address on a federated account was verified by the identity provider at sign-in; letting the holder of a stolen `profile:write` credential (a leaked personal access token or OAuth grant) redirect the confirmation link to an address they control would hand the account's recovery identifier away. A request that submits a different email now fails with `400 EMAIL_LOCKED_BY_FEDERATED_IDENTITY` and applies nothing from that request — name and language changes sent in the same request are not saved either, so the outcome is all-or-nothing. Resubmitting the current, unchanged address still saves name/language normally, and accounts with no linked identity are completely unaffected — the confirm-by-email flow behaves exactly as before.

  The profile response (`GET /me` and `PUT /me`) now carries a `federated` boolean. The Profile tab uses it to disable the email field and show a note pointing to the Security tab, where the linked account can be reviewed or unlinked; this is a UX aid only; the server-side rule above is what actually enforces the lock.

- 80c29e3: Add the durable data model, page-local ordering, and repair machinery for page history (RFC-0021), Phase 1 of the rollout. This adds new `PageHistoryEvent` and `PageHistoryOperation` collections, additive `historySequence` / `historyTracking` / `pendingHistoryEntry` fields on `Page`, and additive `historySequence` / `historyOperationId` fields on `Revision`, plus an idempotent materializer and repair job for the new outbox. No writer produces a `PageHistoryEvent` yet and no HTTP route changes — every existing page keeps recording history exactly as it does today; only newly created pages are marked ready for the writers that later phases will add. Comment creation now re-validates the owning page immediately after insert and removes the comment if the page was trashed or renamed in the meantime, closing a narrow authorize-then-insert race. Adds `crowi-admin page-history repair` (`--outbox` / `--scan`), the operator entry point for draining a crashed writer's leftover outbox entry and, on request, assigning sequences to unsequenced Revisions on already-ready Pages.
- Updated dependencies [9a06104]
- Updated dependencies [0b2656a]
- Updated dependencies [0b62bc0]
  - @crowi/api-contract@2.0.0-alpha.13
  - @crowi/plugin-api@1.0.0-alpha.7

## 2.0.0-alpha.12

### Major Changes

- 5d5fa9a: Close the auth cookie-fallback gap RFC-0019 §7.5 flagged and scope `/mcp` to Personal Access Tokens only, so a JSON-RPC API and non-attachment routes can no longer be reached with just an ambient browser cookie.

  BREAKING (`@crowi/api`): `createJwtAuth`'s cookie fallback (the `crowi.accessToken` cookie, previously accepted whenever the `Authorization` header was missing OR unparseable) is now header-only for every consumer except attachment delivery — admin, `/pages/*`, `/auth/me`, `/auth/logout`, the protected `/oauth/*` routes, `/search`, and every plugin route registered with the default `auth: 'user'` tier. A request that used to succeed via a stray or forged `crowi.accessToken` cookie with no (or a malformed) `Authorization` header now gets a `401 AUTHENTICATION_REQUIRED`; a normal browser session, which always sends the header from `localStorage`, is unaffected.

  BREAKING (`@crowi/api`): the `crowi.accessToken` cookie fallback is now accepted ONLY on `GET`/`HEAD` for the three headerless attachment delivery routes — `/attachments/:id`, `/attachments/:id/original`, and `/attachments/by-key/*` (plus the `/files/:id` redirect target) — matching exactly the `<img src>` / direct-navigation shape the cookie exists for. Every other attachment route (upload, meta, delete, add) now requires the header.

  BREAKING (`@crowi/api`): `/mcp` is now Personal Access Token (PAT) only. A web-session Bearer token, the `crowi.accessToken` cookie, and an OAuth access token (`oauth_access`) are all rejected with a JSON-RPC `401` — MCP previously rode the same shared auth as the rest of the API and accepted any of those. This is a deliberate defense-in-depth narrowing ahead of RFC-0022's resource/audience-bound OAuth support; once that lands, a properly scoped `oauth_access` token will be accepted again.

  `@crowi/web`'s `apiFetch`, `useAddAttachment`, the editor's paste/drag-and-drop upload, and the admin plugin-action button no longer send a request with no `Authorization` header when the access token is missing — they recover it through the existing refresh flow first, and fail closed (the existing session-expired handling) instead of depending on the ambient cookie a normal page load already sends.

### Minor Changes

- c5f243a: Admins now see a non-blocking warning banner (on every wiki page and in `/admin/plugins`) when the currently selected storage or search driver is missing configuration it needs to actually work — such as the S3 bucket name, or the Elasticsearch/OpenSearch cluster URL — so misconfiguration is caught before it causes an upload or search failure instead of only surfacing as a 500 later.

  - New `CrowiPlugin.readiness` SDK declaration lets a plugin state which of its own config fields must be set once a specific driver is selected; `@crowi/plugin-storage-aws-s3` (`bucket`), `@crowi/plugin-search-elasticsearch`, and `@crowi/plugin-search-opensearch` (`url`) declare it.
  - New admin-only `GET /admin/plugins/readiness` endpoint reports only the plugin name, its admin placement, and the unset field names — never the actual config value, URL, or any secret.
  - The wiki header and the `/admin/plugins` list link straight to the affected plugin's config screen; saving the missing field clears the warning on the next refetch.
  - Non-admins never see the banner and never trigger the readiness request.

### Patch Changes

- 30cb12a: Fix a page's comment count showing a stale value after comments are posted or deleted at nearly the same time. The count was recomputed by reading the current number of comments and then writing it, with no ordering between two recomputations for the same page — so a slower one could overwrite a newer, correct value with the number it had read earlier. The wrong count then stuck until the next comment was added or removed on that page. Recomputations for the same page are now serialized, so the last one always writes the true count. (Recomputations still run per API process, so a deployment running several API replicas can in principle still interleave; the count self-corrects on the next comment change.)
- 77f014e: Stop a draft page's contents from being readable by other users. A draft is stored with a public grant and is meant to be kept private by a separate "only the author sees it" rule, but the revision endpoints and the comment endpoints checked only the grant — so another signed-in user who had a revision or page id could read an unpublished body, list its comments, and delete them. All three now apply the author rule and answer "not found", so a draft's existence is not disclosed either.
- d4342cd: Requesting an email address change now cancels any earlier change still awaiting confirmation, and a confirmation link no longer works while the account is suspended. Previously the only way a pending change stopped being confirmable was the address actually changing or the requesting session being revoked — so a change requested from a stolen session could not be called off by asking for a different address, and suspending an account did not stop a link issued beforehand from moving the address that account recovers through.
- 1346e2a: Fix a crash where a Redis restart or brief network blip could bring down the entire api process instead of just degrading presence or notifications for a moment. The dedicated pub/sub subscriber clients used by page presence and realtime notifications are duplicated off the primary Redis connection, and node-redis does not carry event listeners over to a duplicate — a subscriber that lost its connection after it was already up had no `error` listener, and an unhandled Redis client error is fatal to the whole Node process. Every duplicate subscriber now gets an `error`/`ready` listener attached immediately, so a Redis outage logs one warning and a recovery line instead of crashing the api. Once node-redis reconnects, presence's single fixed feed subscription is automatically restored (node-redis native resubscribe); notifications' per-user subscriptions restore the same way for whichever channels were subscribed at the moment of the outage — a channel whose subscribe/unsubscribe request was still in flight when the outage hit is not covered by this fix.
- 8b42663: Security dependency updates. `hono` moves to `4.13.0` (the declared floor is now `^4.12.34`, the first release without GHSA-advisory-affected versions) — for `@crowi/plugin-api` this also raises its `hono` peer range, so a plugin pinning an older 4.12.x will need to move up. Transitively, `undici` 7.x reaches `7.29.0` and `ip-address` reaches `10.4.0`, both within their existing parents' ranges. No `pnpm.overrides` entries were needed for any of these.
- b43b6ef: Further security dependency updates, following a second batch of advisories issued against packages fixed hours earlier: `brace-expansion` moves to `1.1.18` / `2.1.4` (the earlier `1.1.17` / `2.1.3` fix was incomplete upstream), `postcss` to `8.5.23`, and `fast-uri` to `3.1.5`.
- f6a3ffe: Enforce a single, shared username validation contract across self-registration, invite acceptance, and first-admin (installer) creation.

  Username input is now restricted to ASCII letters, digits, `_`, and `-`, 1-64 characters, matching what the `@mention` renderer already recognizes. Previously each of the three account-creation forms validated username with a different (and looser) rule, and the `User` model itself did not validate the field at all — so an empty, whitespace-only, or otherwise malformed username could reach the database and break the `/user/<username>` page namespace. Non-conforming values are now rejected with the existing `400 VALIDATION_ERROR` response before any account is created or activated. Installer account creation, which previously also allowed `.` in usernames, now uses the same rule as the other two forms. Existing usernames already stored in the database are left untouched — this only applies to new or changed usernames.

- Updated dependencies [d4342cd]
- Updated dependencies [c5f243a]
- Updated dependencies [8b42663]
- Updated dependencies [f6a3ffe]
  - @crowi/api-contract@2.0.0-alpha.12
  - @crowi/plugin-api@1.0.0-alpha.6

## 2.0.0-alpha.11

### Major Changes

- ce69b4a: BREAKING: the public API namespace moves from `/api/v2` to `/api`. `v2` never
  carried real version-negotiation meaning (contracts are root-relative, the
  segment was stripped verbatim at the listener boundary), and Crowi 2.0 has no
  production deployments and no parallel API generations left to protect — see
  `docs/rfcs/0006-hono-integration.md` for the framework migration that made the
  old `/api/v2/*` HTTP shape a fixed point in the first place. There is no
  server-side alias or redirect for `/api/v2/*`: after upgrading, every request
  to the old prefix returns a plain 404.

  **MCP clients** (Claude Desktop, Codex CLI, or any other client with a Crowi
  MCP server URL configured directly — including anyone who followed the
  "MCP setup" card on the user settings page before this release) must update
  the endpoint from `<host>/api/v2/mcp` to `<host>/api/mcp`. Existing PAT /
  OAuth credentials are unaffected — only the connection URL changes.

  **`@crowi/cli` users** must upgrade to this release (or later) in the same
  deploy as the api. An un-upgraded CLI will 404 against the new listener; on
  `crowi logout`, the CLI now also warns (rather than silently succeeding) when
  the cached OAuth revoke endpoint returns a non-2xx status, since local
  credentials are removed regardless — re-run `crowi login` or ask an
  administrator to revoke the stale token server-side.

  **Operators running multiple api replicas** must treat this as a coordinated
  fleet cutover, not a normal one-at-a-time rolling restart: the old and new
  listeners cannot interpret each other's prefix, so any deploy topology that
  lets old and new api replicas serve traffic at the same time causes 404s for
  whichever client hits the "wrong" generation. Stop all api replicas and start
  them back up together on the new version (or cut a blue/green fleet over as a
  single step), and use the preflight check (`GET /api/openapi.json` returns
  200, `GET /api/v2/openapi.json` returns 404 on every replica before accepting
  traffic) documented in the new "api prefix cutover" section of
  `operations/self-hosting`. Single-instance deployments (including local dev)
  are unaffected by this requirement — there is only one replica, so old/new
  never coexist.

  Everything else about the HTTP surface is unchanged: route paths, request/
  response shapes, auth, and scopes are identical under the new prefix. Browser
  users see no visible change (the web app talks in same-origin relative paths
  and picks up the new base URL on next build), except that a tab left open
  since before the cutover will 404 on API calls until reloaded. Attachment /
  avatar URLs already embedded in page bodies keep resolving via permanent
  canonicalization on both the server (attachment lookup) and the web client
  (display-time URL rewrite) — no database migration is required or performed.

### Minor Changes

- 8ca7a9b: Unify the attachment upload allow-list across every upload path — the "Attach file" button, the editor's paste, and its drag-and-drop — so the same file always gets the same result. Previously the general page-attachment route had no MIME check at all while drag-and-drop enforced a narrow images-plus-a-few-documents list, which is why the same file (e.g. an HTML export) could upload from the button but be rejected by drag-and-drop. Common office documents (`.doc`/`.docx`, `.xls`/`.xlsx`, `.ppt`/`.pptx`) and a broader set of text/archive/audio/video types are now accepted everywhere; opening them directly still downloads them rather than rendering inline (unchanged, security-relevant delivery behavior). Pasting into the editor uploads non-image files too (it used to only react to images, leaving a pasted document unhandled), inserting them as a `[filename](url)` link just like drag-and-drop does. Rejected uploads now return the same error message no matter which route rejected them. The attachment grid also shows a file-type-specific icon for Word/PowerPoint documents (previously the generic file icon), falling back to the generic icon for any unrecognised type.
- 4736e06: `GET /user/{username}` now returns `likesCount` and `commentsCount` alongside the existing `createdPagesCount` / `bookmarksCount` — the number of pages the target user has liked and the number of comments they have written, computed via `countDocuments` on the indexed `Page.liker` / `Comment.creator` fields. These are the target user's own actions, not activity their pages received from others, and are not re-filtered by the viewer's grants.

  `GET /pages/list` now returns a top-level `total`: the exact, viewer-visible count of the full (unpaginated) listing, computed with the same match conditions as the page rows themselves and shared across every branch (root, path prefix, `user=`, `/trash`/`include_deleted`). `total` excludes whatever `portalPage` / `contentPage` already excludes from `pages`, so the two never disagree, and stays constant across `offset`/`limit`. `PagerSchema` is unchanged — `total` is a new sibling field, mirroring `ListUsersResponseSchema.total`.

- 7a7394f: Make `renderedAst` a client-agnostic typed contract (RFC-0023). Renderer producers (shiki, KaTeX, Mermaid, PlantUML, link cards, placeholders) now stamp typed sidecar data onto the byte-identical `html` nodes they already emit, and clients that declare `X-Crowi-Ast-Version: 1` receive a validated `{astVersion, root}` envelope in which those nodes are projected into typed nodes (`code` with themed tokens, `math`/`inlineMath` with TeX source, `crowiDiagram` with intrinsic dimensions, `crowiLinkCard`, `crowiPlaceholder`) — the foundation for native (non-HTML) rendering such as the iOS app. Requests without the header — including the web, permanently — keep receiving the stored bare mdast Root verbatim, so existing clients and open tabs are unaffected. Responses now also carry `renderedAstArtifactKey`, which fixes a web bug where a pending diagram that finished rendering (or a freshness-mismatch recompute) was not re-drawn on refetch because the render memo only keyed on the revision id. Operators: this release bumps the renderer pipeline to 1.0.0 and removes the missing-version freshness special case — run the new `crowi-admin rebuild rendered-ast` (real writes) immediately after deploying, and use `--dry-run` only before that; see the admin guide's "rebuild rendered-ast" section for the rollout and completion procedure.

### Patch Changes

- c2d0e9c: Fix a crash where uploading an attachment or profile picture could bring down the entire api process instead of just failing that one request. The bug triggered whenever the active storage driver rejected the upload before consuming the file stream (for example, an S3 storage backend with no bucket configured) — the abandoned stream's later internal error had no listener attached, and an unhandled stream error is fatal to the whole Node process. Uploads now always attach an error handler and release the stream up front, so a misconfigured or failing storage driver produces a normal failed-upload response instead of an outage.
- 7688188: `@crowi/plugin-api` now re-exports `sanitizeSvg` and `extractSvgDimensions`, so a plugin that needs SVG sanitization gets it from the SDK rather than from a package of its own. This also fixes a release-blocking defect: `@crowi/api` had picked up a runtime dependency on the private, never-published `@crowi/svg-sanitize`, which would have published an `@crowi/api` whose declared dependency does not exist on npm — core builds with `tsc` and cannot inline a workspace package itself, so it now takes the sanitizer from the SDK too. The SDK is the single place the private package is inlined, which also means a sanitizer change no longer obliges re-publishing every renderer plugin. `@xmldom/xmldom` becomes a declared dependency of `@crowi/plugin-api` (it is deliberately not inlined, so operators can still address a CVE in it through their own lockfile).
- Updated dependencies [ce69b4a]
- Updated dependencies [4736e06]
- Updated dependencies [7a7394f]
- Updated dependencies [7688188]
  - @crowi/api-contract@2.0.0-alpha.11
  - @crowi/plugin-api@1.0.0-alpha.5

## 2.0.0-alpha.10

### Minor Changes

- 02d8118: A Markdown link whose destination is a raw, unescaped absolute path containing a space — e.g. `[label](/absolute path with spaces)`, which CommonMark's standard link-destination grammar rejects and previously left as literal text — is now leniently recovered into a clickable internal link to the actual page, and its Backlinks entry is created the same way. This is an intentional, narrow deviation from CommonMark: image syntax (`![alt](/a b)`), an escaped form (`\[label\](/a b)`), a raw-space token inside a code fence or inline code, and a raw-space fragment already nested inside another link's label are all left untouched as literal text. Recommended notations for linking to a space-containing page path (`%20`, `+`, or `<...>`) are unaffected and remain the more CommonMark-portable choice.

### Patch Changes

- 094e01b: Close three ways an account could be taken over without knowing its password: an account-activation link no longer signs anyone in once the account is already active (previously a second click on a 24-hour-old link handed out a full session), a password-reset link now works exactly once instead of staying usable for its whole hour, and both changing and resetting your password now sign out every other session — so if someone was already logged in as you, they are kicked out. Two consequences when you upgrade: everyone is signed out once and has to log in again (sessions issued by the previous version cannot be checked against the new revocation rule, so they are refused rather than trusted), and any password-reset emails sent before the upgrade stop working — recipients who still need one can simply request a new link, and since reset links only live an hour this affects at most the last hour of mail. Personal access tokens and OAuth-connected apps keep working throughout, including across a password change; revoke those from their own settings pages when you need to.
- 5cb7fe7: Close a way an attacker could undo an account recovery. A pending email-address change was confirmed purely on a link, so someone who requested a change to their own address while holding a stolen session could still complete it after an administrator reset the password — taking over the account's recovery address at the moment the administrator believed the problem was handled. Confirming an address change now requires the session that requested it to still be valid, so any action that signs the account out (an administrator reset, or the owner changing their own password) also cancels a change that is still pending. If your own change is cancelled this way, just request it again.
- 0af3af0: `POST /pages` now rejects a `path` containing a literal `+` with `400 PAGE_INVALID_NAME`, matching the existing draft-creation and rename checks — previously this one creation path let through a page whose path became unreachable by URL for anyone but its creator (Crowi's URL convention always reads `+` as a space). Angle-bracket links (`[label](</foo bar#frag>)`) now correctly strip a trailing `#fragment`/`?query` before backlink lookup, so their Backlinks panel entry matches the real page instead of silently failing to find one. A single malformed percent-encoded link (e.g. `/a%`) in a page's body no longer wipes out that page's other, well-formed backlinks — link extraction is now hardened per-link and runs before existing backlinks are removed.
- 8a5433c: Fix four presence (live "who's viewing this page") consistency bugs.

  Viewer membership is now refcounted per WebSocket connection instead of per user, so closing one tab of a multi-tab/multi-replica session no longer makes the user vanish from the viewer list while a sibling tab is still open — only the last connection leaving actually removes them. Viewer-list broadcasts now carry a monotonically increasing per-page generation number (a backward-compatible additive field on the `viewers` WebSocket message) so an old, out-of-order snapshot can never overwrite a newer one on the client. Navigating between pages no longer flashes the previous page's viewer list (including their identities) on the next page's first render. Finally, when the server fails to register a viewer (e.g. a transient Redis error) it now closes the WebSocket so the client's existing reconnect logic recovers, instead of leaving the connection open with a permanently stale viewer list.

- 64df02e: Fix a stored cross-site-scripting hole in attachment delivery. An attachment's content type was taken from the uploading client's own declaration and echoed back with `Content-Disposition: inline`, so a user with edit rights could upload an HTML file and have it execute on the wiki's origin when someone opened its link, exposing that visitor's session token. Attachment delivery now pins the outgoing content type to an allowlist of types that render safely, serves anything else as a download, sends `Content-Security-Policy: sandbox` with inline responses so an embedded document can neither run scripts nor reach the wiki's origin, and sets `X-Content-Type-Options: nosniff` on every API response. The check runs at delivery time, so attachments already stored with a hostile content type are covered too. Images, PDFs and text attachments — including SVG images embedded in pages — keep displaying as before.
- 1a64d47: Harden the password-reset paths against sessions and links that outlive the reset. An administrator resetting someone's password from the admin screen now also signs that account out of every existing login session and invalidates any password-reset link still in flight for it, so the action taken in response to a suspected account takeover actually evicts the intruder (personal access tokens and OAuth-connected apps are unaffected, as with a self-service password change). In addition, a password-reset link now stops working if the account's email address changed after the link was sent — whoever still controls the old mailbox can no longer set the password of an account that has moved on; request a fresh link instead.
- Updated dependencies [8a5433c]
  - @crowi/api-contract@2.0.0-alpha.10

## 2.0.0-alpha.9

### Minor Changes

- a687b18: Scope every Redis key and pub/sub channel to the Crowi instance so multiple instances can safely share one Redis (Upstash, ElastiCache, a single VPS, etc.) without cross-talk.

  Every Redis-backed consumer — collab pub/sub, the editor-cap counter, presence, notification invalidation, Config sync, rate limiting, and LRU (recently-viewed pages) — now builds its keys and channels through a shared `crowi:<instance-slug>:...` namespace instead of a bare `crowi:...` shape that collided across instances (most visibly, the presence feed channel was previously global, so instance A's viewer/editing updates leaked into instance B's WebSocket clients on a shared Redis).

  The instance slug defaults to the hostname of `CLIENT_URL`, so replicas of the same public site automatically share a namespace while distinct sites get distinct ones with no extra configuration. Set the new `REDIS_KEY_PREFIX` env var to override it explicitly (required whenever `REDIS_URL` is set and no valid `CLIENT_URL` is configured — booting without a resolvable slug now aborts instead of silently defaulting).

  `REDIS_URL`'s database-number path segment (e.g. `redis://host:6379/1`) is also now respected by both the node-redis and ioredis clients, which previously silently ignored it and always connected to DB 0. This is a secondary, purely numeric isolation axis — Redis pub/sub is not scoped to a DB, so `REDIS_KEY_PREFIX` (not the DB number) is what actually isolates instances sharing one Redis.

### Patch Changes

- @crowi/api-contract@2.0.0-alpha.9

## 2.0.0-alpha.8

### Minor Changes

- df1ce77: Give renderer plugins a first-class way to show a working fallback UI on render failure, and make the plugin-render cache keep the last-good output on screen through a transient failure.

  `@crowi/plugin-api`'s `RenderResult` gains an optional `errorHtml` field, paired with `error`: when set, `@crowi/api` shows `errorHtml` instead of the generic link-less placeholder, and a new `RenderError.code: 'blocked'` covers policy-level permanent rejections (SSRF block, disallowed scheme, disallowed content-type) with the same 1h TTL as `not_found`. `@crowi/api`'s plugin-render cache also adds a stale-if-error policy: when a previously-successful embed or code-block render's background/blocking revalidation fails, the last-good output stays on screen (retried at the failure's own TTL cadence) for up to 24h before degrading to `errorHtml` or the placeholder — this applies uniformly to every renderer plugin, not just link cards, so e.g. a PlantUML diagram no longer drops to a placeholder while the PlantUML server briefly restarts.

  Crowi's `@[card](url)` link-card embed (originally shipped as the separate `@crowi/plugin-renderer-link-card` plugin, since folded directly into `@crowi/api` core — see the emoji/link-card core-absorption changeset) migrates its failure path onto this real contract instead of disguising every OGP-fetch failure as a successful render with a plugin-local shortened TTL: per-failure-class TTL (persistent 1h for blocked/not-found sources, transient 5min for network/timeout, `Retry-After`-aware rate-limit handling) is now expressed through the shared `error` + `errorHtml` mechanism, so admin telemetry sees the real failure instead of a fake success. The `errorHtml` a link-card render shows today is the unified fallback card described in the emoji/link-card core-absorption changeset — a plain link to the original URL with no error-red styling, not a dedicated error card.

- 708c0d5: Add `@[card](url)` link-card embeds with editor affordance.

  New core `@[card](url)` embed tag (`registry.addEmbedTag(name, renderer)` embed-tag registration seam, RFC-0002; a later release folded the original `@crowi/plugin-renderer-link-card` plugin implementation directly into `@crowi/api` as a core-reserved embed tag and removed the plugin package, see the emoji/link-card core-absorption changeset). Writing `@[card](url)` fetches the target page's OGP meta tags (`og:title` / `og:description` / `og:image` / `og:site_name`) and renders a title / description / domain / image preview card. A page with no `og:image` renders as a text-only card; a fetch failure (timeout, non-2xx, blocked, bad scheme, oversized response) degrades to the unified fallback card (see the emoji/link-card core-absorption changeset) — a plain link to the original URL, with no OGP fields and no error-red styling. The fetch is SSRF-guarded (rejects private / loopback / link-local / unique-local / metadata addresses, whether specified directly, via DNS resolution, or via a redirect target — each of up to 3 manual redirect hops is re-validated), time-capped at 5s, size-capped at 512KB, and concurrency-capped at 5 simultaneous fetches. `og:image` is always linked directly to the source site (no proxying or caching).

  The web editor gains a hover/focus affordance that converts a bare `http(s)://` URL to `@[card](url)` and back, leaving an already-labelled `[label](url)` link untouched.

- d680c0c: Add server-side Mermaid diagram rendering (RFC-0002 Phase 6.1).

  New `@crowi/plugin-renderer-mermaid` plugin: ` ```mermaid ` fenced code blocks are rendered entirely server-side in an isolated, network-denied child process (no client-side Mermaid JS ever ships to the browser) and embedded as a sanitized, base64-encoded SVG `<img>`. Supports flowchart, sequence, class, state, ER, journey, pie, and git-graph diagrams, with a shared, independently-tested DOM-based SVG sanitizer (new, private `@crowi/svg-sanitize` package) that also replaces `@crowi/plugin-renderer-plantuml`'s previous regex-only sanitizer. No operator configuration is required, and existing pages keep rendering their `mermaid` fences as plain code blocks until the author explicitly re-saves them.

  The editor's live preview now renders Mermaid diagrams as you type, not just after saving: a new `previewPolicy` opt-in on `CodeBlockRenderer` lets a renderer participate in non-persistent preview rendering (page-less, no cache writes), gated by the same per-user admission-control concurrency limits and priority scheduling used for saved-page rendering, plus a per-user rate limit on the preview endpoint and proper request cancellation when a newer keystroke supersedes an in-flight preview.

  The page-view diagram wrapper (click-to-enlarge, cap-to-width, dark-mode-neutral surface) is generalized from PlantUML-only to any diagram renderer, so Mermaid diagrams get the same affordance PlantUML diagrams already had.

- 09d7b9c: Redis 8.x is now the reference version Crowi tests and supports (previously Redis 7.x). `docker-compose.yml`'s `redis` service moved off the moving `redis:7` tag to a reviewed, digest-pinned Redis 8.x patch tag, and CI now runs the same pinned tag as a service in the `test` and `flake-report` jobs, plus a dedicated `crowi-test-redis` instance so a Config pub/sub smoke test can safely publish to the fixed, global `'config'` channel without waking up any other process sharing the Redis instance. A TLS-only fixture (`crowi-test-redis-tls` locally, an equivalent post-checkout `docker run` step in CI) reuses the existing self-signed test certs to exercise `rediss://` connectivity.

  This is a documentation/test-support policy change only: no code rejects Redis 7.x connections, and existing self-hosted Redis 7 deployments keep working unchanged. CI and `docker compose up -d` now exercise exactly one pinned Redis 8.x patch tag — this is not a claim that every version in the `>=8.0 <9` range has been individually verified.

- a32204f: Absorb the emoji shortcode transform and the `@[card](url)` link-card embed directly into `@crowi/api` core — both are now always-on Markdown features and no longer need to be installed as separate renderer plugins. The `@crowi/plugin-renderer-emoji` and `@crowi/plugin-renderer-link-card` packages have been removed from the workspace entirely; they are no longer published.

  Link-card OGP fetching is controlled by a new admin Security setting, "Allow link cards for external URLs" (default ON, matching the previous plugin-installed behaviour and GitHub/Slack/Notion-style link unfurling). Disabling it stops all new outbound OGP requests immediately — including bypassing the render cache entirely, so a card fetched while enabled is never served stale after a disable, and a disable never leaves a cached fallback behind after a re-enable — and every render that cannot show a real preview (a disabled toggle, a fetch failure, a blocked/air-gapped host) now shows the exact same non-error-styled fallback card (a plain link to the original URL) instead of the old dedicated error-card variant.

  Operators upgrading with `@crowi/plugin-renderer-emoji` or `@crowi/plugin-renderer-link-card` still listed in `crowi.config.json` (or their npm packages still listed as a runner dependency) see a one-time boot warning instead of a hard failure — remove the two entries (and the matching `dependencies`) once convenient; they no longer do anything, and the packages no longer exist to install.

  `@crowi/plugin-api`'s `EmbedRenderer` gains an optional `shouldBypassCache(input)` hook — a renderer whose output depends on a runtime policy toggle (like link-card's) can use it to skip the render cache entirely for a given dispatch instead of only checking the toggle inside `render()`, which would otherwise let a stale cache hit serve pre-toggle output.

- 3b27a67: Add a "Subpages" tab to the user page.

  `/user/<username>` now has a third footer tab, "Subpages", listing every page that actually exists under `/user/<username>/` (recursively, across all depths), regardless of who created it — distinct from the existing "Pages" tab, which lists pages this user created regardless of path. The preview shows up to 10 rows plus the total count, with a "View all" link to `/user/<username>/pages` for the full, paginated listing (30 per page). Visibility follows the same grant/status rules as every other page listing.

  Also hardens draft creation (`POST /pages/drafts`): if the seed revision fails to save after the draft `Page` document was created, the orphaned `Page` is now compensating-deleted so it can no longer resurface as a permanently broken row in listings such as the new Subpages tab.

### Patch Changes

- abe7ca5: Bump the transitive `body-parser` dependency to close a DoS advisory (silently disabled size-limit enforcement on an invalid `limit` value).
- 04cbd85: Bump the transitive `brace-expansion` dependency to close a ReDoS vulnerability (GHSA-3jxr-9vmj-r5cp / CVE-2026-13149).
- a899fdd: Fix a correctness hole where a live collaborative editor open before a page was renamed, soft-deleted, or reverted could still save its content afterwards, silently clobbering the renamed/deleted state instead of being rejected.
  The fix introduces a monotonic collab lifecycle epoch (`Page.collabLifecycleVersion`) that advances atomically with every rename/delete/revert/body-replace and is enforced at four boundaries — wsToken mint, WebSocket authentication, document load, and the atomic save compare-and-set — so a stale editor session is refused rather than allowed to overwrite the page, including across multiple api replicas.
  Rename/delete now also opens the existing reload-prompt dialog on any live editor for that page, and soft/hard delete purge the page's collaborative editing state (Yjs snapshot and pending updates) as defense-in-depth.
- 9122c85: Stop the JWT auth middleware from masking infrastructure and handler errors as a spurious `401 AUTHENTICATION_REQUIRED`. `jwtAuth` previously wrapped the principal lookup (`User.findById`), scope application (a PAT's best-effort last-used write), and the downstream handler call in a `try/catch` that turned any thrown error into a 401. A transient database failure during authentication therefore reached the client as "authentication required" (prompting a pointless re-login) and disappeared from server error logs. Such throws now propagate to the app error handler and surface as `500 INTERNAL_ERROR`; genuine authentication failures (missing/invalid/expired token, unknown user, inactive account) still return `401`/`403` unchanged, and the boundary stays fail-closed (a throw short-circuits before the handler runs). The admin-route composition (`createJwtAdminRequired`) preserves its short-circuit forwarding.
- 05648c0: Bound the link-card OGP-fetch semaphore's wait queue to close a DoS where a page embedding `@[card]` links to many unique, slow/unresponsive hosts could pile up an unbounded number of unresolved fetches (crowi-review CROWI-REVIEW-002, high severity).

  The shared fetch semaphore (`FETCH_CONCURRENCY_LIMIT = 5`, unchanged) now caps its wait queue at a fixed length and gives queued requests a wait deadline distinct from the post-acquisition fetch timeout. A request that arrives once the queue is already full is rejected synchronously with a new `busy` outcome, never queuing another unresolved Promise; a request that was accepted into the queue but times out before a slot opens up is rejected the same way once its deadline elapses. `@crowi/plugin-api`'s `RenderError.code` union gains `'busy'`, mapped to the same unified link-card fallback card every other OGP-fetch failure uses (no new UI variant) and cached with a short transient TTL so a subsequent render retries once the queue drains.

- 0d21b52: Fixed a bug where the collaborative-editing Redis extension (`buildCollabRedisExtension`, only active when `REDIS_URL` is set) failed to load `ioredis` at runtime, because `ioredis` was never declared as a direct dependency of `@crowi/api` — it was only reachable through pnpm's isolated `node_modules` layout as a transitive dependency of `@hocuspocus/extension-redis`, which `require('ioredis')` from `@crowi/api`'s own source cannot resolve. This broke every multi-instance deployment with `REDIS_URL` configured: the process would throw `Cannot find module 'ioredis'` the first time a collaborative-editing WebSocket connection was authenticated. `ioredis` is now declared directly, matching the version already resolved elsewhere in the workspace. Discovered while adding real-Redis-8 smoke test coverage for this exact code path (feature-redis-8-upgrade Phase 2); unrelated to the Redis 7→8 version change itself.
- fee9c9a: Fix `rediss://` URLs silently connecting in plaintext: the Redis socket options passed a nested `tls: {...}` object, but node-redis v4 selects the TLS transport only on the literal `tls: true` with the TLS options flattened into the socket object — so TLS (and `REDIS_REJECT_UNAUTHORIZED`) was silently ignored. Also fix boot hanging forever when Redis is configured but unreachable: the initial boot connection is now bounded (~10 attempts) and degrades to "Continuing without Redis" as documented, config pub/sub setup skips connecting when the boot connection degraded, and the pub/sub clients gained error listeners so a steady-state Redis outage no longer crashes the process. Steady-state reconnect behaviour after an established connection is unchanged.
- 4ec60a6: Forward the ACL username from `REDIS_URL` (`redis://user:pass@host`): it was silently dropped, so the api's Redis clients authenticated as the `default` user while the realtime-collab path authenticated as the URL's ACL user. Both URL parsers also moved to the WHATWG URL API so percent-encoded credentials decode exactly once and passwords containing `:` or `@` keep their username/password boundary (the legacy parser pre-decoded the userinfo and could corrupt such credentials).
- 7e1c54e: Add an immutable `Revision.page` (`Page` ObjectId ref) alongside the existing `path` string, and switch revision/comment/attachment-usage/page-body history lookups (`GET /pages/revisions/:id`, `GET /pages/revisions?ids=...`, `GET /comments?revision_id=...`, `GET /pages/:pageId/attachments/usage`, `GET /pages?path=...&revision_id=...`, `POST /pages/revert-to-revision`) to resolve/verify the owning page by that immutable id instead of reverse-looking-up or comparing `path`. Fixes a latent grant leak where deleting a page and later reusing its `path` for an unrelated page could let that new page's grant expose the old page's private revision body / comments / attachment metadata, or let a caller with edit access to the new page revert it to the old page's private body. A boot migration backfills `page` onto existing revisions.
- cb3d16c: Fix an authorization bypass where PAT / OAuth token scope guards were silently skipped on every parameterized route (e.g. `GET /user/{username}`, `GET /user/{username}/pages`, `GET /user/{username}/bookmarks`). `applyScope` registered the guard on the OpenAPI path form (`{username}`), which Hono's router treats as a literal segment that never matches a real request, so the required-scope check never ran and a narrowly-scoped token could reach those handlers. It now attaches the guard on the route's Hono routing path (`:username`) — the same path the handler is registered on — so the scope check runs. Non-parameterized routes (e.g. `/me`) were unaffected.
- b0e2c76: Bump dependencies to clear Dependabot security advisories (alerts #622/#623/#626-#637).

  - `sharp` 0.34.5 → 0.35.3, direct in `@crowi/api` (GHSA sharp <0.35.0). Also
    overridden repo-wide (`sharp@<0.35.3` → `0.35.3`) since Next.js pins an
    optional `sharp: ^0.34.5` dependency of its own that a Next.js version bump
    can't escape.
  - `@hono/node-server` 2.0.3 → 2.0.11, direct in `@crowi/api` (GHSA-frvp-7c67-39w9
    path traversal / GHSA-9mqv-5hh9-4cgg WS handshake DoS). Also overridden
    (`@hono/node-server@<2.0.11` → `2.0.11`) for the transitive 1.19.14
    resolution pulled in by `@modelcontextprotocol/sdk`'s own `dependencies` —
    verified crowi never imports the SDK module that requires it
    (`@hono/mcp`'s `StreamableHTTPTransport` mounts into our own existing Hono
    app/server instead), so this resolution was unreachable dead code, but the
    override closes the alert cleanly regardless.
  - `hono` bumped to 4.12.31 (within the existing `^4.12.25` range) across
    `@crowi/api` / `@crowi/api-contract` / `@crowi/plugin-api` / `@crowi/plugin-slack`.
  - `js-yaml` overridden to `3.15.0` / `4.3.0` per major line
    (`js-yaml@>=3.0.0 <3.15.0` / `js-yaml@>=4.0.0 <4.3.0`) — covers every
    transitive consumer (jest/istanbul's 3.x chain, eslint 8/9, changesets,
    the mjml/htmlnano chain, fumadocs, `@redocly/openapi-core`) plus
    `@crowi/api-contract`'s own direct `js-yaml` dependency, bumped to `^4.3.0`.
  - `svgo` and `fast-uri` overridden to `4.0.2` / `3.1.4` — their parents
    (`htmlnano`, `ajv`) already declare wide-enough ranges to permit the
    patched versions but pnpm won't re-resolve a pure-transitive package
    within an already-satisfied range without a forcing mechanism.

  The sharp 0.35 bump changed its TypeScript declarations from the old
  namespace-merged `sharp.Sharp`/`sharp.Metadata`/`sharp.OutputInfo` pattern to
  named exports; `image-display-derivative.ts` updated its type imports
  accordingly (no behavior change). It also surfaced a latent bug in this
  package's own test fixture (an ancillary PNG chunk type `padA` with a
  lowercase reserved-bit byte, which is not PNG-spec-conformant — sharp 0.34's
  bundled `spng` PNG decoder tolerated it, 0.35's `libpng`-backed decoder
  correctly rejects it); the fixture was corrected to `paDA`, no production
  code changed.

- Updated dependencies [d9eb1c0]
- Updated dependencies [a899fdd]
- Updated dependencies [df1ce77]
- Updated dependencies [f1bcd2b]
- Updated dependencies [29b3679]
- Updated dependencies [05648c0]
- Updated dependencies [d680c0c]
- Updated dependencies [a32204f]
- Updated dependencies [b0e2c76]
- Updated dependencies [3b27a67]
  - @crowi/api-contract@2.0.0-alpha.8
  - @crowi/collab@0.1.0-alpha.3
  - @crowi/plugin-api@1.0.0-alpha.4
  - @crowi/runner@0.1.0-alpha.2

## 2.0.0-alpha.7

### Minor Changes

- d413c6d: Validate every Crowi-owned environment variable in a single pass at boot instead of the previous ad hoc mix of throw / warn / silent-fallback behavior scattered across the codebase.

  - `PORT`, `MONGO_URI` (or its legacy aliases), `REDIS_URL` (or its legacy aliases), and `CROWI_ENCRYPTION_KEY` now fail boot immediately with one error message listing every malformed variable, instead of surfacing a confusing low-level error later (a bad `PORT` used to only fail once `server.listen()` ran, a bad `MONGO_URI` only once the driver tried to connect).
  - `CLIENT_URL`, `CROWI_MULTI_INSTANCE`, `NODE_ENV`, `JWT_ACCESS_TOKEN_TTL_SECONDS`, `JWT_REFRESH_TOKEN_TTL_SECONDS`, `COLLAB_MAX_EDITORS_PER_PAGE`, and `MIGRATION_PREFLIGHT_UNAPPLIED_POLICY` now print a single consolidated boot-time warning when malformed, instead of silently falling back to a default or (for `CROWI_MULTI_INSTANCE`) being misinterpreted as truthy.
  - An environment variable that carries a known Crowi prefix (`CROWI_`, `WS_TOKEN_`, `JWT_`, `COLLAB_`, `REDIS*`, `MONGO*`, `MIGRATION_`) but matches no known variable name — a likely typo — is flagged in the same warning report.

  Well-formed configurations are unaffected; only malformed values that previously failed silently or late now surface at boot.

- 1625e85: Markdown images now support a Pandoc-style attribute block right after the image: `![alt](url){width=60% align=center}`. Supported keys are `width` / `height` (a number followed by `%` or `px`, within sane bounds) and `align` (`left`/`center`/`right`) / `float` (`left`/`right`, wins over `align` when both are set). A standalone image (nothing else in its paragraph) renders as a `<figure>` so `align`/`float` apply; an image followed by more text stays inline and only `width`/`height` apply. Any out-of-range or unrecognised value is simply dropped instead of breaking the page, and a plain `![alt](url)` with no attribute block renders exactly as before.

  The new server-side transform is bundled into the core renderer pipeline (`RENDERER_PIPELINE_VERSION` 0.7.0 → 0.8.0), and the web renderer re-validates every display attribute by value — not by trusting the `data-crowi-image-*` attribute names — so the same rules apply whether they came from the Markdown transform or were hand-written as raw HTML. The editor also gained a hover/focus tooltip on image spans for setting width/align/float without typing the `{...}` syntax by hand; it respects read-only mode (including the realtime-collab editor cap being reached mid-session). Uploading an attachment via paste/drag-and-drop/the insert button still emits a plain image with no attributes by default.

- 336eec1: Close two residual paths from the plugin SDK's trust boundary to core/other-plugin secrets, making the "a plugin cannot reach another plugin's or core's secrets through PluginContext" claim true rather than aspirational.

  BREAKING (`@crowi/plugin-api`): credential-vault core models (`Config`, `PersonalAccessToken`, `OAuthClient`, `OAuthAuthorizationCode`, `OAuthDeviceCode`, `OAuthRefreshToken`, `Share`, `ShareAccess`) can no longer be listed in `CrowiPlugin.modelAccess` at all — declaring one now fails boot with a descriptive error (`PluginManager.activate()`'s `assertValidModelAccess()`), and `ctx.model()` also refuses to return one at call time as defense-in-depth. Previously any plugin could declare `modelAccess: ['Config']` and read every core/plugin `@sensitive` value in decrypted form, or read/write `PersonalAccessToken` / OAuth token rows directly — there was no legitimate plugin use case for this, so no first-party plugin is affected.

  BREAKING (`@crowi/plugin-api`): `ctx.dependencyConfig(name)` now also requires the target plugin to opt in with a new `CrowiPlugin.exposesConfigToDependents?: boolean` field. Previously, listing a dependency in `requires` was sufficient to read its decrypted config (`@sensitive` fields included) — a plugin could self-declare `requires: ['@crowi/plugin-aws']` and read AWS credentials without `@crowi/plugin-aws`'s consent. `@crowi/plugin-aws` now declares `exposesConfigToDependents: true` (its whole purpose is sharing credentials with `@crowi/plugin-storage-aws-s3` / `@crowi/plugin-mail-aws-ses`), so that existing dependency chain keeps working unchanged; any other plugin that depended on this implicit access would need to add the flag.

  The `PluginContext` trust-boundary doc (`packages/plugin-api/src/context.ts`), `CrowiPlugin`'s TSDoc, and the plugins developing guide (ja/en) are updated to state the now-true claims, plus the one remaining honest caveat: `modelAccess: ['User']` still returns the raw document (password hash included) — field projection is deferred to a post-2.0 repository/HTTP layer separation.

- 8ff0e64: Narrow the plugin SDK's trust boundary: remove `ctx.crypto` and gate `ctx.model()` behind a declared allow-list.

  BREAKING (`@crowi/plugin-api`): `PluginContext.crypto` (and the `PluginCrypto` type) is removed. It exposed the same global `CROWI_ENCRYPTION_KEY`-derived encrypt/decrypt used for core's sensitive Config and every other plugin's `@sensitive` fields, so any installed plugin could decrypt any other plugin's or core's secrets. No first-party plugin used it — the legitimate way to read a plugin's own `@sensitive` config values is unchanged: `ctx.config<T>()` already returns them transparently decrypted.

  `ctx.model(name)` now requires the plugin to declare the model in a new `CrowiPlugin.modelAccess?: string[]` field (same shape as `requires`). Calling `ctx.model()` for an undeclared model throws `Plugin '<name>' called model('<requested>') but did not declare it in 'modelAccess'.` A model listed in `modelAccess` still gets full (unrestricted) read/write access — there is no read-only mode yet. `PluginManager.activate()` validates every declared model name against the registered core models at boot and fails loudly (isolating just that plugin, same as a bad `configSchema`) on an unknown name.

  `GET /admin/plugins` now includes each plugin's declared `modelAccess` in `PluginInfo`, so an admin can audit which plugins touch which core collections.

  The four first-party plugins that call `ctx.model()` (`@crowi/plugin-search-elasticsearch`, `@crowi/plugin-search-mongo`, `@crowi/plugin-search-opensearch`, `@crowi/plugin-slack`) now declare their actual (read-only) usage: `['Page', 'Bookmark', 'User']` for the ES/OpenSearch drivers, `['Page', 'Revision']` for the Mongo driver, `['Page']` for Slack.

- fa5023f: `GRANT_RESTRICTED` ("Anyone with the link") pages now actually work like a link-share invite. Opening a restricted page's id URL (`/<page._id>`, and the revived legacy `/_r/<page._id>` short link) via `IdRedirector` adds the visitor to the page's `grantedUsers` on first visit, so a follow-up direct visit to the page's real path — or from the list/search — no longer 404s. Previously `GRANT_RESTRICTED` behaved like `GRANT_SPECIFIED` for anyone who hadn't already been added, silently breaking the promise made by the link-share popover. A permanent banner now appears at the top of a `GRANT_RESTRICTED` page (hidden for wip/deprecated/draft/stale-revision views, where the link wouldn't actually be claimable) that honestly states sharing the URL below invites the recipient as an editor, with a copy-to-clipboard control and no dismiss option.

  The grant-on-first-access write is confined to a new `POST /pages/link-access` endpoint called only by `IdRedirector`: it is web-session only (OAuth/PAT tokens are rejected before the per-user rate limiter counts them), rate-limited at 30 req/min/user, and atomic (a concurrent grant change or soft-delete can never be raced into an invite). `GET /pages?page_id=` and every other by-id caller (`/_edit`, `/_attachments`, comment/bookmark/watch helpers) are unchanged — visiting those does not grant access.

  Also fixes a search-index visibility gap surfaced while implementing this: search results could include stale hits for soft-deleted / redirect-stub pages, and the Elasticsearch/OpenSearch drivers now exclude `wip` / `deprecated` pages from the index (matching list visibility) instead of leaving them as permanent dead hits.

- 0dfdd9d: Enforce a 32-character minimum length for `WS_TOKEN_SECRET` — the shared HMAC signing key behind realtime collab, presence, notifications, and mail tokens — as part of the boot-time environment validation added in a previous release.

  A value that is set but shorter than 32 characters now aborts boot under `NODE_ENV=production` (also the default when `NODE_ENV` is unset), with an error naming the variable, its current length, the required minimum, and how to generate a strong one (`openssl rand -base64 32`). Under any other `NODE_ENV` (`development`, `test`, ...) the same condition only produces a warning in the consolidated boot-time report, so local development is unaffected. Unset values, values of 32 characters or more, and known placeholder values (still treated as unconfigured, falling back to a random per-process secret as before) are all unaffected by this change.

  This closes a gap where an operator could set a trivially guessable secret (e.g. a dictionary word) that was neither empty nor a known placeholder, and it would silently be accepted as a "configured" signing key for password-reset and invite mail tokens.

### Patch Changes

- 0ee683c: Enforce that `/admin/*` routes only accept web-session authentication, closing a gap where an admin's own PAT or OAuth access token could reach admin endpoints.

  `createJwtAdminRequired` now rejects any request whose `authContext.kind` is not `web` with the existing `403 ADMIN_REQUIRED` response, before checking `user.admin`. RFC-0010 reserves `admin:*` scopes so no PAT/OAuth token is meant to carry admin access — this closes the gap where a scoped, non-admin-intent PAT issued by an admin user could still reach every `/admin/*` endpoint regardless of its scopes. Web-session admin requests (the existing UI flow) are unaffected; non-admin requests keep their existing `403 ADMIN_REQUIRED` behavior.

- 134de8b: `GET /app/info`'s `capabilities` field is now documented and validated as a closed `Capability` enum (`STATIC_CAPABILITIES` + the three runtime-detected tags `search` / `collab` / `collab:redis`) instead of a generic `string[]`, in both the exported Zod schema and the generated OpenAPI spec. `@crowi/api-contract` exports the new `Capability` type, `CapabilitySchema`, and `DYNAMIC_CAPABILITIES` / `ALL_CAPABILITIES` constants alongside the existing `STATIC_CAPABILITIES`. The `@crowi/api` handler's internal `buildCapabilities()` now returns `Capability[]`, so its literals are compiler-checked against this same vocabulary and the handler and the wire schema can no longer silently drift apart.

  `apiVersion` intentionally stays a plain `string` (not narrowed to a `"v2"` literal): the `@crowi/cli` end-user CLI parses `app/info` with a lenient, partial schema parse to implement its WARN-ONLY version-skew note, and a literal type there would make that parse reject the whole response — not just the mismatched field — the moment a future server advertises a different API surface version, silently defeating the very warning it exists to produce.

- 8631cc3: Enforce page permissions on `GET /backlinks`.

  The endpoint now grant-checks the target `page_id` before listing its backlinks, returning 404 (hiding existence) to callers who cannot read the page — previously any authenticated user could probe the existence and link graph of a private page by id. Each `fromPage` in the response is now also grant-checked individually and dropped if the caller cannot read it, the same way hidden-draft `fromPage`s already were. The route gains a `404` response in its contract.

- c863808: `GET /pages` now returns 500 (`INTERNAL_ERROR`) instead of 404 (`PAGE_NOT_FOUND`) for an unknown error raised after the page was already found — most notably a transient render-artifact/renderer failure — so a client reconciling its cache (or any other caller) can no longer mistake "failed to render" for "page was deleted".
- d779c60: Fix a page-visibility bug where a non-creator (e.g. an admin) changing a private page's grant could silently drop the page from the creator's own listings/search/portal results, even though the creator could still open it directly by id. `visiblePageGrantOr` (the query-time `$or` filter used by all listing/search/portal queries) now includes a creator clause, deriving from the same rule as the in-memory `isGrantedFor` check. `Page.updateGrant` also keeps the creator in `grantedUsers` alongside whoever changed the grant, and `isGrantedFor`'s membership check now uses ObjectId value comparison (`.equals()`) instead of reference comparison, fixing a case where populated `grantedUsers` entries could be missed.
- 0e15f17: Make `onInstall` install-once and idempotent, matching the `@crowi/plugin-api` SDK contract.

  `PluginManager.activate()` previously called every plugin's `onInstall(ctx)` unconditionally on every boot, even though the SDK's TSDoc already promised "idempotent — the runtime tracks which plugins have already had `onInstall` invoked and skips on subsequent boots." A plugin author who writes a one-shot legacy config migration in `onInstall` (the documented use case) would see it re-applied on every restart, and any operator edits made after boot would get clobbered by the migration re-running. `activate()` now checks a new `plugin-installed` Config namespace (`plugin-install-tracker.ts`) before calling `onInstall`, and only records the plugin as installed after `onInstall` completes without throwing — a failed `onInstall` is retried on the next boot instead of being silently marked done. No first-party plugin implements `onInstall` yet, so this closes the contract gap ahead of any real usage rather than fixing an observed regression.

- d697e26: Isolate a single plugin's boot-time failure so it no longer takes the whole server down with it.

  `PluginManager.bootstrap()`'s activation loop and `mountPluginRoutes`'s `registerRoutes` loop previously had no per-plugin try/catch, unlike the existing `runReconfigure`/`deactivate` lifecycle paths — a plugin that threw during `activate()` (a bad `registerStorage`, a failing `onInstall` migration, ...) or during `registerRoutes` (an exception while building its HTTP routes) took the entire boot down, leaving even the admin UI unreachable for disabling it. Both loops are now isolated per plugin: an `activate()` failure logs `[crowi:plugin:<name>] activation failed; plugin disabled: <message>`, excludes that plugin from `PluginManager.getLoadedPlugins()`/`getLoadedPlugin(name)`, and is recorded in the new `PluginManager.getFailedPlugins()`; a `registerRoutes` failure logs `[crowi:plugin:<name>] registerRoutes failed; this plugin's HTTP routes are not mounted: <message>` but leaves the plugin's driver registrations (and its `getLoadedPlugins()` membership) intact, since activation itself already succeeded. `GET /admin/plugins` now includes failed plugins with `status: 'failed'` and their error message (successful plugins get `status: 'active'`), and the admin plugin list shows an "Activation failed" badge for them. Deliberately out of scope for this change: rolling back a partially-completed `activate()` call's earlier `register*` calls, and a hard-fail path for plugins that provide an implicit-default driver (`storage.driver: 'local'` / `search.driver: 'mongo'`) — every plugin is isolated the same best-effort way for now.

- b20ff59: Plugin SDK: `PluginRouteOptions.public?: boolean` is replaced by `auth?: 'public' | 'user' | 'admin'` (default `'user'`). `makePluginRouterScope` now installs `createJwtAdminRequired` — the same middleware every core `/admin/*` handler uses — for `auth: 'admin'` routes, so plugins finally have a real admin-only tier instead of only "no auth" / "any authenticated user".

  BREAKING (pre-1.0 SDK): plugins passing `{ public: true }` must switch to `{ auth: 'public' }`; the `public` field no longer exists on `PluginRouteOptions`.

  Fixes a real gap in `@crowi/plugin-slack`: its `POST /manifest` `@action` target (which returns the Slack App manifest, including the wiki's base URL and name) was documented as admin-only but was actually reachable by any authenticated non-admin user. It is now mounted with `auth: 'admin'` and returns `403 ADMIN_REQUIRED` for non-admin users. The Events API webhook keeps `auth: 'public'` (Slack's own request-signature check is its authentication).

  Also narrows `@action` annotation parsing (`schema-markers.ts`) to the two verbs a plugin route can actually be mounted on (`GET` / `POST` — `PluginRouteMethod`), so a plugin declaring `@action "..." PUT ...` / `DELETE` no longer produces a silently-dead admin-form button: `getActionAnnotation` still returns `null` for it, and `PluginManager` now logs a boot-time warning identifying the offending plugin and config field.

- 5e857f6: Fail plugin boot loudly when a `configSchema` is built from the wrong zod entry point, instead of silently losing `@sensitive` detection and writing secrets to storage as plaintext.

  `@crowi/plugin-api`'s `peerDependencies: { zod: "^4" }` only says which npm package to install; it does not say which entry point to import from, and every config-schema introspection helper (`@sensitive`/`@action` marker detection, the admin form field serializer, `listSensitiveKeys()`) depends on the internal shape of the `zod/v3` compat subpath the v4 package ships. A `configSchema` built from the top-level `zod` (v4) API has a different internal shape that all of that introspection silently fails to walk. `PluginManager.bootstrap()` now validates every loaded plugin's `configSchema` right after resolving plugin order, before it calls `listSensitiveKeys()` (which is itself zod/v3-dependent), and throws a descriptive error naming the offending plugin when it wasn't built from `zod/v3`; `activate()` keeps its own equivalent per-plugin check for direct/private-call coverage. `schema-serializer.ts`'s kind detection also switched from `instanceof z.ZodXxx` to `_def.typeName` string comparisons, which is more robust against duplicate `zod/v3` module copies and gives the same defense in depth. `@crowi/plugin-api` gains a README (previously missing despite `package.json`'s `files` already listing it) documenting this, plus a `configSchema` TSDoc note.

- 96a531c: `GET /search` no longer trusts the active search driver's grant filtering unconditionally. `Page.findListByPageIds` now accepts an optional viewer id and, when given one, re-applies the same grant `$or` predicate the rest of the app uses (public / legacy-null / pages the viewer is granted on) before returning results. The search handler passes the requesting user's id, so a driver bug, a stale index, or a future third-party `@crowi/plugin-search-*` that forgets to filter by grant can no longer leak a private page's title, path, or snippet into another user's search results.
- Updated dependencies [134de8b]
- Updated dependencies [8631cc3]
- Updated dependencies [336eec1]
- Updated dependencies [8ff0e64]
- Updated dependencies [d697e26]
- Updated dependencies [b20ff59]
- Updated dependencies [d611836]
- Updated dependencies [5e857f6]
- Updated dependencies [fa5023f]
  - @crowi/api-contract@2.0.0-alpha.7
  - @crowi/plugin-api@1.0.0-alpha.3
  - @crowi/runner@0.1.0-alpha.1

## 2.0.0-alpha.6

### Minor Changes

- 8533d15: While viewing a page, another user's comment now appears (or disappears) in the comment list in place, without a reload — the sibling of the live body soft-refresh, targeting the comment list instead of the body revision.

  When someone else posts or deletes a comment on a page you are reading, your comment list updates silently: an added comment is appended and briefly highlighted with the same amber background as the section highlight (fading after a few seconds), and a deleted comment is removed. Your own posts never trigger the append or highlight — your own action already updated the list.

  - The signal rides the already-open `/presence/<pageId>` WebSocket (no new connection): a `comment-changed` frame carries `{ pageId, changeType, commentId, actorUserId? }` — never the comment body, which is re-fetched from the grant-checked `GET /comments?page_id=`. `PresenceServerMessage` gains a third `comment-changed` member of its discriminated union (api-contract).
  - Multi-instance deployments fan out across replicas via a dedicated `crowi:presence:comment-changed` Redis channel. It does not add a subscriber connection — it piggybacks the existing page-updated subscriber as a second channel. Single-instance dev works without Redis.
  - `added` frames from your own account (`actorUserId === selfUserId`) are suppressed; `removed` frames always re-fetch (the deleter is not known at the model event layer, and a redundant idempotent re-fetch is harmless). The new-comment highlight is derived from a client-side seen-set diff, so the origin double-delivery and dropped frames never re-highlight an existing comment.
  - Historical (`?revision_id=`) and draft views are structurally excluded — they never open a presence socket. The header's comment-count chip live-update is out of scope.

- 715c25d: While viewing a page, another user's save now refreshes the body in place (RFC-0003 §v2.1 read-side soft-refresh).

  When someone else saves a new revision of a page you are viewing — over HTTP (`PATCH /api/v2/pages`) or via realtime collaborative editing — the body is swapped to the latest revision with no full reload and no spinner, scroll position is preserved, and a fixed top-center banner announces who saved it.

  - The signal rides the already-open `/presence/<pageId>` WebSocket (no new connection): a `page-updated` frame carries `{ pageId, revisionId, editorUserId, editorDisplayName }` — never the body, which is still fetched from the grant-checked `GET /pages/revisions/{id}` endpoint. `PresenceServerMessage` becomes a discriminated union (api-contract).
  - Multi-instance deployments fan out across replicas via a dedicated `crowi:presence:page-updated` Redis channel, so a reader connected to a different api process than the saver still updates. Single-instance dev works without Redis.
  - The banner offers "read the version I was reading", which renders the pre-swap body from a local snapshot without touching the query cache (the cache always holds the latest), so background refetches / mutation invalidations leave the old-version view intact. A newer save while reading the old version escalates the banner to "show the latest".
  - Your own saves never trigger the swap or banner (`editorUserId === selfUserId`). Bursts of saves are debounced into a single swap, and a `revision.createdAt` monotonicity guard prevents the view from rewinding on out-of-order or cross-instance same-second saves.
  - Historical (`?revision_id=`) and draft views are structurally excluded — they never open a presence socket. Soft/hard deletes are out of scope (no `page-updated` is emitted for them).

### Patch Changes

- 3029520: Fix `Page.commentCount` not decrementing when a comment is deleted — it was only recalculated on comment creation, so the badge stayed stale (showing a higher count than the actual number of comments) until the next comment was posted.
- 86a9fb0: Enforce page permissions on comment read and delete.

  `GET /api/v2/comments` now grant-checks the owning page (resolved from `page_id`, or from the revision's page for `revision_id`) before returning comment bodies, and returns 404 (hiding existence) to callers who cannot read the page. Previously any authenticated user could read the comments of any private page or revision by id. `DELETE /api/v2/comments` now also verifies the target comment actually belongs to the supplied `page_id`, so a user granted on one page can no longer delete a comment on a page they cannot access by passing a mismatched id. The comment list route gains a `404` response in its contract.

- c638ff0: Fix `POST /pages` and `PUT /pages` responses leaking a full stringified Revision document (including another user's id, the full page body, and internal fields) through the `latestRevision` field instead of returning its id as a plain string.
- 95f7862: Fix an unthrottled reconnect loop against `GET /notifications/token` that occurred whenever `WS_TOKEN_SECRET` was left unset (a supported single-instance configuration): the server now reuses one random fallback signing secret per process instead of minting a new one on every call, and the browser now applies capped exponential backoff to repeated invalid-token WebSocket closes as a defense-in-depth safeguard against the same failure mode in other configurations (e.g. a `WS_TOKEN_SECRET` mismatch across instances).
- 46c4424: Upgrade Mongoose 8 → 9 (mongodb driver 6 → 7, mongodb-memory-server 10 → 11) to keep the ORM on its current major — a debt-reduction follow-up to the earlier 6 → 8 bump. Behavior and the API/JSON contracts are unchanged; the fallout was a `pre('validate')` codemod (the `next()` callback argument is gone in v9), the `FilterQuery` → `QueryFilter` type rename, removal of the long-dead `mongoose.Promise = global.Promise` line, and a handful of stricter v9 query/create type casts.

  Also pin the optional-peer `socks` to `^2.8.7` via `pnpm.overrides` to clear the `socks@2.8.4 → ip-address@9.0.5` GHSA advisory chain. That fix is the `socks` override itself — orthogonal to the Mongoose major and equally applicable on Mongoose 8 (socks has always been an optional peer of `mongodb`, never a hard dependency) — folded into this bump so the chain's removal is guaranteed rather than left incidental to re-resolution.

- Updated dependencies [86a9fb0]
- Updated dependencies [8533d15]
- Updated dependencies [715c25d]
  - @crowi/api-contract@2.0.0-alpha.6

## 2.0.0-alpha.5

### Minor Changes

- Wire plugin-contributed HTTP routes into the Hono app: PluginManager registers each plugin's `registerRoutes(scope, ctx)` surface during boot (public + raw body), so plugins such as `@crowi/plugin-slack` can mount their own endpoints. Also fix the plugin dependency-cycle error to report only the actual cycle rather than the acyclic prefix that led into it.

### Patch Changes

- Updated dependencies
  - @crowi/api-contract@2.0.0-alpha.5

## 2.0.0-alpha.3

### Minor Changes

- 6bbbecd: Harden the realtime collaborative editor against data loss and external-edit divergence. This is the full implementation of the reliability work: alpha.2 shipped only a small seed of external-edit invalidation under an over-scoped changeset, and the complete implementation (a ~5k-line overhaul across `@crowi/collab` and the api collab host) lands here.

  Guard the Yjs document state against shrink and loss: compaction never replaces a document with a smaller or empty state, the document's base revision is persisted so a reconnecting client re-materialises from the correct revision body, and an empty-load fallback rebuilds the doc from the stored revision instead of starting blank.

  External (REST / MCP / in-process) edits now invalidate a live collab session in the same api process: after the page commits, Crowi broadcasts a force-reload, tombstones the document so an in-flight stale save is rejected with a reload prompt instead of CONFLICT-looping, gates reconnects so they re-materialise from the new revision, and drains the stale connections (a force-reload was previously a no-op while any client stayed connected). Two concurrent same-process saves carrying a byte-identical body now coalesce into a single success with the loser recorded as a contributor, while a genuine divergence still surfaces as CONFLICT so the user reloads.

  Multi-instance / out-of-process external edits (a live doc on another replica, or an admin-CLI DB-direct edit) remain a documented limitation requiring a future cross-instance invalidation channel; a single api instance is recommended (see the realtime-collab operations doc).

- 89aa2b7: Split the boot-time preflight migration probe by a new per-migration `severity` (`cosmetic` | `blocking`). A `cosmetic` migration (the display-only ones — the body-rewriting `wikilink-format` / `files-url-to-attachments` / `wikilink-html-recover` and the path-relocating `relocate-reserved-api-paths`) that is still pending now only logs a warning and lets the api boot — even under the default `block` policy — while the data-integrity `user-unique-prepare` migration stays `blocking` and still refuses boot under `block` (downgradeable with `MIGRATION_PREFLIGHT_UNAPPLIED_POLICY=warn`). This fixes the deadlock where a newly written page in old wikilink syntax kept a cosmetic migration's corpus-scan probe pending forever and permanently refused the whole cluster's boot. `crowi-admin migrate list` / `migrate plan` now tag each preflight migration `[blocking]` / `[cosmetic]` so operators can judge boot-block risk (boot-layer rows, which are never boot-probed, show `—`).

### Patch Changes

- eb0fca1: Fix a data-corruption hazard in the `files-url-to-attachments` and `wikilink-html-recover` preflight migrations: a `/files/<id>` URL or a `[[/font]]` token written as a code example (inside a fenced code block or an inline code span) is no longer rewritten. Previously only `wikilink-format` excluded code regions; the other two migrations would corrupt such code examples (e.g. rewrite `![pic](/files/<id>)` shown in documentation, or revert a `[[/font]]` written to explain the migration) and could falsely report the migration as pending — which, under preflight + the `block` policy, could keep cluster boot deadlocked forever. All three body-rewrite migrations now route their detection and rewrite through a single shared `rewriteOutsideCode` code-mask primitive, so they behave identically: code regions are passed through byte-for-byte and a page whose only target token lives inside code is correctly reported as not pending.
- 06aeff5: Fix the `wikilink-format` migration so it no longer rewrites `</…>` tokens written inside code examples (fenced code blocks and inline code spans), which previously corrupted code like ` ```tsx </AppShell> ``` ` into `[[/AppShell]]` and could falsely report the migration as pending. Body-rewrite migrations (`wikilink-format`, `files-url-to-attachments`, `wikilink-html-recover`) now also preserve each page's `updatedAt` and `lastUpdateUser` during `apply` instead of bumping them to "now" / the migration bot, so applying a migration no longer reorders recently-updated lists or overwrites a page's "last updated by".
- Updated dependencies [6bbbecd]
- Updated dependencies [ff63cd1]
  - @crowi/collab@0.1.0-alpha.2
  - @crowi/plugin-api@0.1.0-alpha.1

## 2.0.0-alpha.2

### Minor Changes

- 80e2c36: Rewrite v1 `/files/<id>` attachment URLs in page bodies to the v2
  `/api/v2/attachments/<id>` form via a new `files-url-to-attachments` preflight
  migration, and restore a `/files/:id` → 302 redirect as a runtime safety net.

  In v1, attachments and images were embedded in page bodies as `/files/<24hex>`
  (relative, or `https://<host>/files/<id>` when the editor pasted a full URL).
  v2 serves attachments from `/api/v2/attachments/<id>` and the legacy
  `/files/<id>` route was removed with the Express host, so every such embed now
  404s — the image is broken. The attachment id is unchanged between v1 and v2, so
  this is a pure URL rewrite (no id remap): the migration converts relative
  `/files/<id>` unconditionally, relativizes self-host absolute URLs (matched
  against `CLIENT_URL` / `BASE_URL`), and leaves external hosts untouched to avoid
  clobbering third-party images. Markdown image and link syntax are covered; the
  rewrite is idempotent and reports affected pages via `detect`. When neither
  `CLIENT_URL` nor `BASE_URL` is set, only relative URLs are converted.

  As a safety net for un-migrated bodies and relative `/files/<id>` runtime
  accesses, a public `/files/:id{[0-9a-fA-F]{24}}` route now issues a 302 redirect
  to `/api/v2/attachments/<id>`; authorization is delegated to the (JWT-guarded)
  redirect target.

- 6e50682: Harden the built-in MCP server against prompt injection from untrusted wiki
  content (RFC-0011 §10.7).

  - **API** — MCP read and write-echo tools now return the page body in
    `content[0].text` fenced between open/close delimiters that carry a fresh,
    unguessable per-response nonce, prefixed by a "this is data, not
    instructions" notice. The nonce defeats break-out attempts: a body that
    forges the close tag cannot guess the random id, so injected "ignore your
    task" instructions stay inside the data region. `structuredContent.body`
    is kept raw (so programmatic clients parse it cleanly) and tagged
    `trust: "untrusted"`; search snippets are fenced too, while self-authored
    metadata (path / count / pager) is left plain.
  - **Web** — the Personal Access Token issue form now defaults to the
    read-only scopes and recommends them for MCP / AI clients, so the token
    that gates the MCP server is least-privilege by default; write scopes
    remain an explicit opt-in.

  Clients that feed `structuredContent.body` straight to a model without honoring
  `trust` remain a documented residual risk. See the MCP operations docs for the
  defaults and a verification procedure.

- 20556ca: Improve the page-list / portal / sidebar UX and add a "portalize" flow.

  - **Empty-list "Create page" CTA**: an empty folder listing — or a portal whose
    child list is empty — now shows a "Create page" button (pre-filled with the
    current path), instead of dropping the create affordance. Hidden in trash, at
    the root, and in other users' spaces.
  - **Unified sidebar tree for `/x` and `/x/`**: a content page and its portal
    twin now render the identical sidebar tree, and the current node always
    expands its own children, so navigating between a page and its portal no
    longer reshuffles the tree.
  - **Portalize a content page**: the page "⋮" menu gains "Make this a portal",
    which moves `/some-page` → `/some-page/`, leaving a redirect at the old path
    so existing links / bookmarks keep resolving to the new portal (the same as
    any other rename). Opening `/some-page/` while a content page lives at
    `/some-page` now offers the same one-click portalize banner instead of
    "Create Portal". `GET /pages/list` gains a `contentPage` field to drive this.
  - **No more `/x` ↔ `/x/` double-state**: when one of the trailing-slash twins
    exists, creating the other is refused (editor draft creation, `POST /pages`,
    and rename all return 400 — `PAGE_TWIN_EXISTS` on the page endpoints). A
    self-portalize (`/x` → `/x/`) is still allowed. Existing double-state data is
    left untouched.
  - **Reach a content page that is also a folder**: when a content page at `/x`
    also has descendants under `/x/…`, the sidebar now lists `/x` itself as the
    first child under the `x/` folder (it was previously unreachable, since the
    folder node links to the `/x/` listing). The path in the "there is content
    at this path" banner is now a link to that page, and viewing the content
    page `/x` directly shows a "this page has descendants — make it a portal?"
    banner.
  - **Portals keep their page affordances**: a portal now shows the same
    right-rail table of contents as a normal page (over its body's headings),
    and a compact chip row above the child list toggles the portal's comments,
    backlinks, and attachments — so portalizing a page no longer drops its TOC
    or its comment/backlink/attachment sections.

- 065cda0: Add revert-to-revision: a one-click "revert to this version" button on the
  stale-revision banner (normal + portal pages), a new POST
  /pages/revert-to-revision endpoint, and a crowi_revert_to_revision MCP tool.
  Non-destructive — the past body is stacked as a new revision, so all history
  is preserved and the revert simply lands on top of the current latest.

  Also fixes the stale-revision banner never appearing when opening a page at a
  past `?revision_id=`: `latestRevision` is a dynamic field set by
  `populatePageData`, but `pageToResponse` read it off the `toObject()` result
  (which strips dynamic fields), so it was always serialized as `undefined` and
  the client could never tell it was viewing an old version. This affected both
  normal and portal pages.

### Patch Changes

- 014870a: Put the runtime image's `node_modules/.bin` on `PATH` so the bundled CLIs are
  directly invocable. `docker compose run --rm api crowi-admin <cmd>` (and
  `crowi-api`) now resolve by name; previously the base image's
  `docker-entrypoint.sh` mis-read `crowi-admin` as `node crowi-admin` (because
  `.bin` was not on `PATH`) and failed, forcing operators to spell out the full
  `/app/node_modules/.bin/crowi-admin` path.
- 632924b: Add a side gutter to the shared transactional email layout so the white content
  card no longer runs edge-to-edge on mobile. On narrow screens the card
  previously touched both screen edges, leaving the copy cramped against the
  device frame. The card is now wrapped in a gutter that insets it 16px on each
  side, giving the content breathing room. This applies to every HTML email
  (invite, password reset, activation, admin-approval-pending, password-changed,
  email-change, and the test message) since they all share `layout.mjml`; desktop
  rendering is unchanged.
- 3e58ee8: Bump dependencies to clear Dependabot security advisories. Direct deps lifted so
  transitive chains resolve to the patched versions:

  - `hono` 4.10.0 → 4.12.25 (GHSA-88fw-hqm2-52qc / GHSA-rv63-4mwf-qqc2 /
    GHSA-wgpf-jwqj-8h8p / GHSA-wwfh-h76j-fc44 / GHSA-j6c9-x7qj-28xf)
  - `ws` 8.20.1 → 8.21.0 (GHSA-96hv-2xvq-fx4p)
  - `@elastic/elasticsearch` 9.4.0 → 9.4.2 — pulls `@elastic/transport` 9.3.7 and
    `@opentelemetry/core` 2.8.0 (GHSA-8988-4f7v-96qf)
  - `fumadocs-core` / `fumadocs-mdx` / `fumadocs-ui` to their 16.10.4 / 15.0.12
    lines, `eslint-config-next` 16.1.1 → 16.2.9, `vitest` 4.1.6 → 4.1.9,
    `@vitejs/plugin-react` 6.0.1 → 6.0.2 — pull `@babel/core` 7.29.7 and
    `esbuild` 0.28.1 (GHSA-4x5r-pxfx-6jf8 / GHSA-g7r4-m6w7-qqqr)
  - `form-data` ^4.0.6 and `vite` ^8.0.16 lifted into the dev dependencies of
    `packages/api` / `packages/web` / `apps/crowi-site` so the lockfile resolver
    picks the patched range that supertest / vitest / fumadocs-mdx /
    `@vitejs/plugin-react` could not reach via peer constraints alone (form-data:
    GHSA-hmw2-7cc7-3qxx; vite: GHSA-fx2h-pf6j-xcff / GHSA-v6wh-96g9-6wx3).

  The remaining `js-yaml` (eslint 8 chain) and `ip-address` (mongoose 8 →
  mongodb → socks chain) advisories require eslint 8 → 9 and mongoose 8 → 9
  major upgrades respectively.

- Updated dependencies [4d66883]
- Updated dependencies [20556ca]
- Updated dependencies [065cda0]
- Updated dependencies [3e58ee8]
  - @crowi/api-contract@2.0.0-alpha.2

## 2.0.0-alpha.1

### Minor Changes

- bcfc175: Add `crowi-admin replace url --from <url> --to <url>` for swapping a literal
  URL/host string in every page body — the fix for a v1→v2 migration that changed
  the public domain and left absolute URLs (image embeds / links) pinned to the
  old host. Page / file ids are carried over unchanged, so this is a literal host
  swap, not an id remap.

  Each match is rewritten as a new revision (auditable + revertable) while the
  page's `updatedAt` / `lastUpdateUser` / `grant` are left untouched and no
  `pageEvent` is emitted — so a bulk cleanup does not reorder "recently updated",
  notify every watcher, or auto-watch the operator onto every page. The Yjs
  snapshot is invalidated so collaborative editors rebuild from the new body.
  Supports `--dry-run`, an interactive preview/confirmation (`--yes` to skip),
  `--include-trash`, `--user <email>` (new-revision author; defaults to the oldest
  admin), and a footgun guard that refuses an empty / too-short / scheme-less
  `--from` (a bare host can corrupt longer hosts that start with it) unless
  `--force` is given. After a run, rebuild the search index with
  `crowi-admin rebuild search`; page rendering is already up to date.

### Patch Changes

- 54f7df3: Ship the `views/` mail templates and `public/` static assets in the published
  `@crowi/api` package. The `files` field listed only `dist` + `README.md`, so
  `pnpm deploy --prod` dropped `views/mail/*.{mjml,text}` and
  `public/images/file-not-found.png` from the production Docker image's
  `node_modules/@crowi/api/`. As a result every mail send (test / account
  activation / admin-approval-pending / email change / user invitation /
  password-change notification / password reset) failed at runtime with
  `ENOENT` while resolving its template, and the attachment "file not found"
  placeholder image likewise could not be streamed. Neither reproduced under
  `pnpm dev`, where the full source tree is visible without going through
  `node_modules`. Adding `views` and `public` to `files` fixes both.
- c0ca5c2: Fix MCP read tools dropping the page body for `structuredContent`-preferring clients. `crowi_get_page` and `crowi_get_revision` (and the write tools that echo back a page) placed the body only in `content[0].text` and exposed just metadata in `structuredContent`. Per MCP convention, clients that prefer `structuredContent` and hide the text block lost the body entirely, falling back to search snippets. The body is now carried in both places (`content[0].text` and `structuredContent.body`, RFC-0011 §9), while the update-lock metadata (`revision_id`, `path`, etc.) is preserved. List/search tools are unchanged.
- 9a22d3c: Fix `Page.updatePage` nulling a page's grant on a grant-less update. It computed
  `const grant = options.grant || null`, so any call without an explicit grant
  (e.g. `updatePage(page, body, user, {})` from `rewritePageBody` and the preflight
  migrations that ride it) hit `null != pageData.grant` and re-granted the page to
  `null` with `grantedUsers = [actingUser]` — silently dropping a public page out
  of `grant: GRANT_PUBLIC` queries. It now defaults to the page's current grant
  (`options.grant ?? pageData.grant`), so a body-only update leaves visibility
  untouched while an explicit grant change still applies. The HTTP update handler
  was already passing `grant ?? pageData.grant` defensively and is unaffected.
- 82a1ed5: Reserve the `/api` namespace so it is never treated as a wiki page. Visiting
  `/api` (or any non-proxied `/api/*`) in the web app previously fell through to
  the page catch-all and offered the "create this page" UI, because only
  `/api/v2/*` is reverse-proxied to the api. The bare `/api` segment now renders a
  404 instead, and the server's `Page.isCreatableName` refuses to create or rename
  a page under `/api` (mirroring the existing `admin` / `me` / `files` / … reserved
  prefixes). The match is segment-bounded, so a real page like `/apiary` stays
  creatable.

  The web catch-all's reserved-path guard now mirrors the full set of server
  top-level reserved prefixes (`installer` / `register` / `login` / `logout` /
  `admin` / `me` / `files` / `trash` / `paste` / `comments` / `api`), so the
  "create this page" affordance is no longer offered for any path the server
  would reject. `/user` is intentionally excluded — it renders the member
  directory.

  For wikis upgrading from v1 (where the API lived at `/_api/*`, leaving `/api/*`
  a valid page path), a new `relocate-reserved-api-paths` preflight migration
  moves any surviving page out of `/api/*` into `/api-legacy/*` so the v2
  reservation does not strand it. Run it with `crowi-admin migrate apply`; wikis
  with no `/api/*` pages have nothing to apply.

- fa5733c: Show suspended users' profile pages instead of 404ing them.

  `/user/:username` (and its `/bookmarks` + `/pages` siblings) returned
  `USER_NOT_FOUND` for any non-active account, which swept up suspended users. But
  a suspended author's pages stay visible in the page tree under
  `/user/<username>/...`, so hiding only their profile produced a broken "User not
  found" landing page. Active and suspended accounts are now shown; deleted
  (tombstoned) and invited / registered placeholder accounts remain hidden behind
  the same 404. The member directory (`/users`) is unchanged and still excludes
  suspended users.

- Updated dependencies [0e9a07c]
- Updated dependencies [27ef287]
  - @crowi/api-contract@2.0.0-alpha.1
  - @crowi/collab@0.1.0-alpha.1

## 2.0.0-alpha.0

### Major Changes

- ea2b7db: Remove the external-share admin feature (admin/share endpoints, app:externalShare config, UI surface). The feature will return as a plugin.

  This is a breaking change: the `GET`/`PUT /api/v2/admin/share` endpoints are
  unregistered (now 404), the `app:externalShare` config seed key is removed, and
  the `externalShare` field is dropped from the `/admin/app` response schema. The
  `/admin/share` page and its admin sidebar entry are gone. Page link-sharing
  (LinkSharePopover / `page.share.*`) and the dormant Share / ShareAccess models
  are kept untouched.

- 580a3f9: Remove the legacy site-wide HTTP Basic auth feature. The `security:basicName` /
  `security:basicSecret` settings are gone from the admin Security screen and from
  the `GET`/`PUT /admin/security` request and response shapes (breaking change).
  The credentials were never re-implemented as enforcement in the Next.js + Hono
  architecture — they were a settings-only carryover from the legacy Express app —
  and in a single-page app a server-side Basic-auth challenge cannot reliably gate
  the UI anyway. Operators who need a site-wide Basic-auth gate should configure it
  at their reverse proxy. Any existing `security:basicName` / `security:basicSecret`
  config rows are simply ignored.
- ee935ad: Remove Google/GitHub social-login scaffolding (config seeds, /me googleId/githubId fields, profile + admin coming-soon surfaces). The admin auth toggles disablePasswordAuth/requireThirdPartyAuth are now inert (hidden in the UI and rejected with 400) since third-party sign-in is gone; they will be reactivated when social login returns as a plugin.

### Minor Changes

- dba0f0d: Add a Docker-style boot progress reporter to api startup.

  The boot sequence is now grouped into four layers (core / config / services /
  server) and reported as it runs. On a TTY (dev terminal) each layer shows a
  live spinner that resolves to `✓ <layer> (Nms)`, followed by a `🚀 API ready
<url>` banner. On a non-TTY (prod / CI / `docker logs` / piped output) it
  falls back to structured, grep-able one-line logs (`[boot] core ok (412ms)`).

  A machine-readable readiness marker (`@@crowi:ready api <url>`) is emitted on
  its own line in both modes. Existing boot warnings/errors (missing encryption
  key, Redis connection failure, missing CLIENT_URL, fatal errors) are preserved
  and no longer corrupt the live progress line. The reporter is independent of
  `DEBUG`, so boot progress is visible without `DEBUG=crowi:*`; when `DEBUG` is
  set it degrades to plain mode to avoid interleaving.

- 8851242: Resolve the public origin from CLIENT_URL only.

  `getBaseUrl()` — used to build absolute URLs in emails (invite /
  activation / password reset / email-change) and for CORS — now reads the
  `CLIENT_URL` env exclusively. The dead `app:url` config key and the
  `BASE_URL` fallback are removed (Slack notification URLs switch to the
  same source). The base is deliberately never derived from the request
  Host/Origin (host-header injection would poison reset/activation links).
  When `CLIENT_URL` is unset, the server warns at boot that email links
  will be relative.

- 097a24b: Add a built-in MCP (Model Context Protocol) server (RFC-0011). A new
  Streamable-HTTP `/mcp` endpoint, hosted inside the `@crowi/api` process,
  exposes the wiki to MCP-capable AI clients (Claude Desktop / Claude Code /
  others) as tools. It is protected by Crowi's existing Personal Access Token
  or OAuth access token auth and per-tool scope enforcement, with no new auth
  code: each tool dispatches in-process to the same API routes the web app
  uses, so page grants, scopes, and revision conflicts behave identically to
  the rest of the API.

  v1 ships 13 page tools — 8 read (`crowi_search_pages`, `crowi_get_page`,
  `crowi_list_pages`, `crowi_list_child_pages`, `crowi_get_page_history`,
  `crowi_get_revision`, `crowi_get_backlinks`, `crowi_autocomplete_pages`)
  and 5 write (`crowi_create_page`, `crowi_update_page`, `crowi_rename_page`,
  `crowi_delete_page`, `crowi_revert_page`). The endpoint is stateless
  (per-request session) and per-user rate-limited; Bearer-token auth is its
  gate (DNS-rebinding `Host` pinning is intentionally off — redundant for an
  authenticated, non-browser endpoint). A read-only token (`pages:read`)
  yields a read-only MCP; `admin:*` scopes are never issuable, so admin
  operations are unreachable. See the operations docs for setup and a
  prompt-injection note.

- 7fa76b5: Drop the legacy AWS config migration and the core `upload:aws:*` settings.
  Third-party credentials (AWS for S3 storage / SES mail, SMTP password, etc.)
  now live exclusively in their plugin's config namespace
  (`crowi:plugin:<name>:<field>`, encrypted via the plugin's `@sensitive`
  fields). The boot-time copy of legacy `upload:aws:*` into the plugin namespace,
  the `aws:*` → `upload:aws:*` rename, and the `upload:aws:*` install defaults
  were removed, along with their entries in the encrypt-at-rest registry.

  Operator impact: when upgrading from old Crowi, AWS/S3 credentials are no
  longer migrated automatically. Enable `@crowi/plugin-aws` (and
  `@crowi/plugin-storage-aws-s3`) and re-enter the credentials in the admin
  Plugins screen; they are stored in the plugin namespace and encrypted. OAuth
  (Google / GitHub) secrets remain in core config until auth providers become
  plugins.

- ce294dd: Rebuilt the Markdown editor on CodeMirror 6 and brought back the two-column live preview. The `/_edit` page now uses a dedicated viewport-width layout — editor on the left, preview on the right (Tabs toggle on narrow widths) — and the preview follows typing with a 250ms debounce. The preview goes through the server-side renderer pipeline (`POST /api/v2/pages/preview`), so it renders via the same mdast → React path as page display, making the editing and saved views look identical.

  `MarkdownEditor` is implemented as a controlled component (`value` / `onChange` / `readonly` / `extraExtensions`). The `extraExtensions` slot is the foundation for injecting the `yCollab` extension in the future realtime collab work (RFC-0003).

- a804e1c: The `/_edit` page now uses a layout that fills the whole viewport, with the editing header and save footer pinned to the screen while the editor and preview each scroll independently inside.

  In addition, **bidirectional scroll sync** between editor and preview is implemented. Rather than legacy Crowi's simple proportional scrollTop, it syncs via fractional-line interpolation combining line + in-block offset ratio, so it follows continuously even inside long blocks like code fences or lists instead of snapping to the top of a line. The server embeds `data-source-line` on each top-level node of the preview mdast (`POST /api/v2/pages/preview`), and the web-side `useScrollSync` hook bridges those markers to CodeMirror's line-block info with linear interpolation. The editor → preview / preview → editor round-trip is a bijection, so the position doesn't drift as you move back and forth.

- ad0cc9b: Notification updates now reflect in realtime (polling removed, replaced by a WebSocket invalidation signal).

  Removed the polling where `useUnreadCount` hit `GET /notifications/status` every 30 seconds, and added a `/notifications/<userId>` WebSocket channel to the api process. When a server operation such as Notification.create / markAsRead / markAsOpened / markAllAsRead happens, the api instance the affected user is connected to pushes `{"type":"changed"}` via Redis pub/sub (channel: `crowi:notifications:user:<userId>`). On receiving the signal, the web side invalidates the react-query keys under `notificationKeys.all` and refetches the latest value from the existing REST API (i.e. a hybrid that does not push the data itself).

  - New endpoint: `GET /api/v2/notifications/token` (short-lived JWT, issuer=`crowi-notifications`, TTL 60s)
  - New WebSocket: `/notifications/<userId>?token=<jwt>`
  - Redis required: a multi-instance setup needs `REDIS_URL` (the same pub/sub mechanism as presence / collab). Single-instance dev without `REDIS_URL` runs in a degraded mode where the WS connects but invalidation signals don't arrive.
  - Compatibility: the existing REST API is unchanged; the only difference from the UI is that the polling requests disappear.

- 32f5965: Watchers are now notified when a page they watch is updated.

  Saving a new revision of a page body (over HTTP or via realtime collaborative editing) now fans out an `UPDATE` notification to the page's watchers, alongside the existing `COMMENT` / `LIKE` / `MENTION` notifications.

  - The audience is the page's WATCH watchers, minus IGNORE opt-outs, the editor themselves, and inactive users — the same fan-out the comment / like notifications use. Editors are auto-watched on save, so they join the watcher set without notifying themselves.
  - Repeated saves and saves by multiple editors collapse into a single unread notification per recipient, with the actors bundled (rendered as "A and N others updated …").
  - Only body updates that create a new revision notify. Rename / move and other metadata-only changes, and soft-deletes (moving a page to trash), do not.
  - New `NotificationAction` enum value `UPDATE` (api-contract); the web notification list / bell render it with an "updated" action label and navigate to the target page on click.
  - No new endpoint, no schema migration, and existing notification behaviour is unchanged. Mail / Slack notifier plugins pick up the new action automatically via the existing fan-out.

- 548e0c8: Add HTML email templates (MJML) and token-based invitations.

  Transactional emails are now branded, responsive HTML built with MJML
  and rendered by the core MailService (sender plugins still only deliver
  the finished message). Email copy is localized to the recipient's
  language (en / ja), and each message ships both an HTML and a plain-text
  part.

  Invitations are reworked to be secure: instead of emailing a plaintext
  temporary password, an admin invite now sends a signed, expiring
  invite-link. The invitee lands on a public `/invite/accept?token=…`
  page, chooses their own username / name / password, and is signed in on
  acceptance (account flips from invited to active). The invite token uses
  the same JWT scheme as the WebSocket tokens (`WS_TOKEN_SECRET`,
  per-purpose claims).

  Activation (registration email confirmation) and self-service password
  reset ship their MJML templates and localized copy in this release; their
  end-to-end flows land in a follow-up.

  BREAKING: invite emails no longer contain a temporary password — invited
  users set their own credentials via the invite link.

- a52d03f: Initial publish preparation: monorepo restructure complete (RFC-0002 →
  feature-monorepo-packages-restructure). All packages now use
  workspace: protocol internally, peerDependencies for plugin boundaries,
  shared @crowi/tsconfig presets, and a publish-ready layout under
  packages/\*.
- a0f4ada: Two fixes to the visibility and display of the page list (`/...slug.../`, `/`):

  - **Fixed the grant filter on the root / no-path branch**: the old implementation hard-coded `grant: { $in: [1, 2] }`, which (a) dropped the viewer's own GRANT_OWNER / GRANT_SPECIFIED pages, and (b) risked leaking GRANT_RESTRICTED pages to non-members because grantedUsers was not checked. Aligned it to combine the Page model's `visiblePageGrantOr` / `visiblePageStatusOr` with `$and`, unifying the behaviour with the path-based listings.
  - **Visual identification of draft pages**: added `'draft'` to `PageStatusSchema` (path-based listings already included the viewer's own drafts via RFC-0004, but the status field couldn't be represented in TypeScript without the enum value, so the badge couldn't be shown). Added an amber "Draft" badge to `PageListItem`, so your own drafts are distinguishable at a glance even when sitting next to published pages.

- 966d133: Make email delivery plugin-based.

  Email sending is now a pluggable transport. The core assembles every
  message (from / subject / rendered body) so it is identical regardless of
  which sender is active, and a mail sender plugin only delivers the
  finished message. The active sender is selected by
  `crowi.config.json:mail.driver` (default `smtp`), mirroring the storage
  and search single-active-driver model.

  - New `@crowi/plugin-mail-smtp` (default-on) delivers over SMTP via
    nodemailer.
  - New `@crowi/plugin-mail-resend` and `@crowi/plugin-mail-aws-ses`
    (depends on `@crowi/plugin-aws`) official senders.
  - New `registerMailSender` plugin hook + `MailSender` / `EmailMessage`
    contract in `@crowi/plugin-api`.
  - `/admin/mail` now owns only the sender-independent `from` address, shows
    the active sender, and sends a test mail through it; each sender's
    credentials are configured under `/admin/plugins`.

  BREAKING: the legacy `mail:smtp*` / `mail:aws:*` Config keys and the SMTP
  / SES fields of the `admin.mail` API are removed. SMTP credentials live in
  the `@crowi/plugin-mail-smtp` plugin config namespace instead.

- 6eff03b: Introduce a unified migration framework (RFC-0008) that consolidates the
  previously scattered admin operations (`migrate-wikilink`, search rebuild,
  storage copy) and the boot-time page-status backfill behind a single shared
  runner, registry, and audit log.

  What's new:

  - **Two command namespaces on one shared runner.** `crowi-admin migrate`
    (plan / apply / status / list) drives schema/data migrations, while
    `crowi-admin rebuild` (search / storage copy / renderer / backlink) drives
    idempotent rebuild tasks. Both share dry-run, progress reporting, bounded
    concurrency, SIGINT-safe interruption, and structured logging.
  - **Two-layer boot vs. preflight model.** `boot` migrations run automatically
    on startup; `preflight` migrations must be applied by an operator before
    boot. Unapplied preflight migrations are handled by
    `preflightUnappliedPolicy` (`block` = all replicas fail-fast, the default;
    `warn` = log and continue), overridable via
    `MIGRATION_PREFLIGHT_UNAPPLIED_POLICY`.
  - **page-status-default (boot)** ports the RFC-0004 page status backfill into
    the framework.
  - **wikilink-format (preflight)** ports the legacy wikilink syntax conversion
    and fixes a bug where the old `migrate-wikilink` command bypassed the
    `updatePage` path and left stale Yjs state on rewritten pages. Body rewrites
    now go through the canonical path that nulls `yjsState` / `yjsCheckpointAt`
    so collaborative editors reload the new body.
  - **User identity uniqueness enforcement.** `users.username` / `users.email`
    now carry case-insensitive (`collation {locale:'en',strength:2}`) plain
    unique indexes. Account deletion writes a per-id tombstone identity so
    deleted users no longer collide. The `user-unique-prepare` preflight
    migration deduplicates pre-existing duplicate accounts (merging references
    across all collections) so the unique index can be built safely, and E11000
    duplicate-key errors on every write path (registration, invitation accept,
    email change, `/me`, admin user edit) are now mapped to
    `USERNAME_TAKEN` / `EMAIL_TAKEN` instead of surfacing as a 500.
  - **migrationApplications audit log** records each applied migration
    (append-only, self-bootstrapping); inspection (`isPending`) remains the
    source of truth and the log is reconciled against it.

  BREAKING (CLI): the legacy command forms are removed with no compatibility
  aliases. Update operator scripts:

  - `crowi-admin migrate --only=wikilink` → `crowi-admin migrate apply --id wikilink-format`
  - `crowi-admin search rebuild` → `crowi-admin rebuild search`
  - `crowi-admin storage copy` → `crowi-admin rebuild storage copy`

- f04c524: Upgrade Mongoose from 6.x to 8.24.0 (API and the embedded collab library) and
  replace the unmaintained `mongoose-paginate` with `mongoose-paginate-v2`.

  This is a version-follow upgrade: behavior and the API/JSON contracts are
  unchanged. The pagination result envelope rename (`total`→`totalDocs`,
  `pages`→`totalPages`) is absorbed inside the admin handlers, so the
  `/admin/users` pager JSON shape is identical to before. Model statics that
  used Mongoose-6 callback queries (`save`/`find`/`exec`/`findById`/`updateOne`
  callbacks, `Document#remove()`, `findOneAndRemove`, callback-form `connect`)
  were migrated to the promise/async forms that Mongoose 7/8 require, while
  keeping their public callback signatures so call sites are unaffected.

- e7296c0: Add more transactional emails on the shared HTML design system.

  - **Test mail** is now the branded HTML template (was plain text), so the
    admin can verify the real look from `/admin/mail`.
  - **Password-changed notification**: a security notice is sent to the
    account when its password is changed (self-service reset or `/me`
    password change).
  - **Admin approval-pending notification**: under restricted registration,
    every active admin is emailed when a user self-registers and awaits
    approval.
  - **Email-change confirmation**: changing your email via `/me` no longer
    applies immediately — a confirmation link is sent to the new address and
    the change is applied only after clicking it (`/confirm-email?token=…`),
    preventing typo / hijack via an unverified address.

  All four reuse the localized (en / ja) MJML templates and the mail-token
  scheme (new `email-change` purpose).

- ec00876: Add an OAuth 2.0 authorization-server foundation so the Crowi CLI / SDK can
  drive the API "as a user" with scoped, revocable tokens, and replace the
  legacy API token (RFC-0010).

  - **Scopes** — per-resource read/write scopes with a canonical `SCOPES`
    catalog and a `scopeSatisfies` implication helper (write→read, umbrella
    read/write) from `@crowi/api-contract`. The unified Bearer middleware is
    scope-aware and a `requireScope(...)` guard is applied per route. Web
    sessions hold all scopes (UI behaviour unchanged); insufficient scope
    returns `403 INSUFFICIENT_SCOPE` with a `WWW-Authenticate` header.
  - **Personal Access Tokens** — issue scoped, optionally-expiring
    `crowi_pat_…` tokens from the settings screen (`GET/POST/DELETE
/me/access-tokens`); only the SHA-256 hash is stored, the plaintext is
    shown once, and token management is web-session only. **Breaking:** the
    legacy `User.apiToken` and `GET/POST /me/apiToken` are removed with no
    compatibility shim — existing API-token users must re-issue a PAT.
  - **Authorization Code + PKCE** — `POST /oauth/authorize` (web-session only) - `POST /oauth/token` (authorization code with `S256`, or refresh-token
    rotation with reuse detection that revokes the whole chain) + `POST
/oauth/revoke` (RFC 7009) + a consent screen. A first-party `crowi-cli`
    public client is seeded idempotently at boot.
  - **Device Authorization Grant** (RFC 8628) — `POST /oauth/device/authorize`,
    the `urn:ietf:params:oauth:grant-type:device_code` token grant
    (`authorization_pending` / `slow_down` / `access_denied` / `expired_token`),
    `GET /oauth/device` + `POST /oauth/device/verify`, and a `user_code`
    consent screen for headless clients.
  - **Discovery** — `GET /.well-known/oauth-authorization-server` (RFC 8414),
    with every public URL built from the trusted `CLIENT_URL` (never the
    request `Host`, which is attacker-controllable).
  - **History** — each revision records its edit channel (`editVia`:
    `web` / `oauth` / `pat`); the page history view shows an "app" chip
    (tooltip: edited via the API with a token) next to the author for OAuth /
    PAT edits, so web vs API edits are distinguishable at a glance.

  Access tokens are short-lived scope-bearing JWTs; refresh tokens,
  authorization / device codes and PATs are stored as SHA-256 hashes only.

- 8f12462: Add sorting to the directory / portal page listing. The list page now offers a sort control with three options — last updated, date created, and name — surfaced as a dropdown in the listing's section header.

  `GET /pages/list` gains optional `sort` (`updatedAt` | `createdAt` | `path`) and `order` (`asc` | `desc`) query parameters, defaulting to `updatedAt` descending so existing callers are unaffected. Sorting applies to the path and root listings; the per-user "created pages" listing keeps its own newest-authored-first order.

- 7f77407: Plugins can now localize their admin config-form field labels and descriptions.
  A plugin declares a `configI18n` catalog (`locale → field → { label, description }`)
  and the admin API overlays the entry matching the requesting admin's locale on
  top of the schema-derived field; the Zod `.describe()` text remains the default
  when a translation is missing. The `GET /admin/plugins/config` endpoint accepts
  an optional `locale` query parameter, and `PluginField` gained an optional
  `label`. The PlantUML renderer ships Japanese translations for its server URL
  and image format fields as the first consumer.
- d293151: Fix new-user registration controls to match the documented (legacy) behavior.

  The registration email whitelist (`security:registrationWhiteList`) is now
  enforced at sign-up time in every non-closed registration mode — previously the
  new `/auth/register` endpoint ignored it, so a configured whitelist had no
  effect on public registration (a regression from the legacy app). When the
  whitelist is non-empty, only matching addresses can register; an empty
  whitelist imposes no restriction.

  The admin Security screen labels were also corrected to describe what each mode
  actually does: Restricted = "admin approval required" (was mislabeled as
  "whitelist only"), Closed = "invite only" (public sign-up disabled, admins can
  still invite), and the whitelist is described as a cross-mode gate.

- deb6a26: Require email confirmation for self-registration.

  When a user signs up themselves (open registration), the account is no
  longer activated immediately. Registration now creates a pending account
  and emails a signed activation link (localized MJML template); the public
  `/activate?token=…` page confirms the address via `POST /auth/activate`
  and signs the user in. Login is blocked with an "email not confirmed"
  message until then.

  Accounts created by an admin invite, by the installer, or by an admin
  are treated as already confirmed (the invite link itself proves email
  control), so those flows are unchanged. Restricted-registration mode
  still gates on admin approval.

  BREAKING: `POST /auth/register` no longer returns auth tokens; it returns
  `{ status: 'confirmation_required' | 'approval_required' }` and the user
  must confirm their email (or await approval) before signing in.

- b8c067b: Rename a page together with its whole subtree

  `POST /pages/rename` now accepts an `include_descendants` flag. When set, the
  page is moved together with every grant-visible descendant under it: paths are
  rewritten to the new base, redirects are created from each old (non-portal)
  path, and the original timestamps are preserved so a bulk move does not flood
  the "recently updated" list. Destination collisions and invalid names are
  detected up-front and returned as a structured `PAGE_RENAME_TREE_FAILED` 400
  that names the offending paths. The response also reports `renamed_count`.

  In the rename dialog, the "move subpages together" switch is now wired up: it
  moves the subtree, navigates to the new path, shows how many pages moved, and
  lists any conflicting paths on failure.

- ab063fe: Realtime collaborative editing (RFC-0003) v2.1 alpha is now available. The page editor (`/_edit?page_id=<pageId>`) runs in a Google Docs-style realtime co-editing mode where multiple users can edit the same page simultaneously. It ships with Hocuspocus attached in-process as the `@crowi/collab` library, so `/collab/*` WebSockets are handled on the same host as the api (no separate process to start).

  The `@crowi/api-contract` minor bump is for `GET /api/v2/pages/:id/yjs-token` (wsToken issuance) and the new `savedBy` / `contributors` fields on the `Revision` schema.

  Main features:

  - Live cursors / awareness display visualise other members' cursor positions and selection ranges in realtime. An `Alice (with Bob, Carol)` style contributors display is also added to the revision history.
  - Save = checkpoint model: an explicit Save button creates a `Revision`; autosave is intentionally absent. `renderedAst` is updated at the same time via `Revision.prepareRevision` (RFC-0002).
  - Concurrent-editor cap of 20 (configurable with `COLLAB_MAX_EDITORS_PER_PAGE`). The 21st editor and beyond receive live updates in read-only mode.
  - In multi-instance deployments `@hocuspocus/extension-redis` auto-attaches when `REDIS_URL` is set, doing pub/sub across all api replicas without sticky sessions.
  - Persistence is a 3-layer structure: `Page.yjsState` (live snapshot) / `PageYjsUpdate` (high-frequency deltas, TTL 1h) / `Revision` (checkpoint on save).

  See `apps/crowi-site/content/docs/{ja,en}/operations/realtime-collab.mdx` for operations (reverse-proxy config / required multi-instance env / 2-instance smoke test), `apps/crowi-site/content/docs/{ja,en}/realtime-editing.mdx` for the user-facing guide, and `docs/rfcs/0003-realtime-collaborative-editing.md` for the design rationale.

- 87f35d4: Editor UX enhancement (RFC-0004) v2.2 is now available. Four features were added on top of the minimal CodeMirror 6 editor introduced in RFC-0003, lifting the editor from "usable" to "productive".

  Main features:

  - **Autocomplete**: `@` + characters suggests users, `[[` + characters suggests pages, in a dropdown under the cursor. Three-way separation of display / insert / view (insertion uses the canonical `@username` / `[[/full/path]]` forms), 100ms debounce, LRU cache + a footer Refresh, suppressed inside code blocks / math / link syntax and at mobile widths.
  - **Paste handler**: smart-converts a single pasted URL to `[text](url)` / autolink, uploads image blobs to `POST /api/v2/attachments/upload` with auto-naming `pasted-<ts>.<ext>`, and updates an `![Uploading…(%)…]()` placeholder in-place via a Yjs transaction.
  - **Drag & drop upload**: dropping files uploads with progress at the cursor position and inserts a reference (images `![](url)` / others `[](url)`), processes multiple files serially, and is disabled in read-only mode.
  - **Draft pages**: a new page starts as `Page.status: 'draft'` and transitions one-way to `'published'` on save. `POST/GET/DELETE /api/v2/pages/drafts`, same-path conflicts return 409 + owner info, with a `/me/creating-pages` management view. Drafts are author-only and excluded from listing / search / collab.
  - **Toast notification utility**: a minimal `notify.info/warn/error` shared by the above.

  The `@crowi/api-contract` minor bump is for the new autocomplete / drafts / attachment-upload contracts and the added `status` field on the `Page` schema. Uploads enforce a 20/min/user rate limit, size caps (paste 10MB / D&D 50MB), and a file-type allow-list.

  See `apps/crowi-site/content/docs/ja/guide/` (`attachments.mdx` / `pages.mdx` / `markdown.mdx`) for the user-facing guide, `apps/crowi-site/content/docs/ja/operations/storage.mdx` for operator upload limits, and `docs/rfcs/0004-editor-ux-enhancement.md` for the design rationale.

- be5fcee: Page presence & header UI (RFC-0005) v2.2 is now available. A live presence row showing "who is viewing right now" in realtime was added to the page view, and the header meta row was restructured into unified clickable chips.

  Main features:

  - **Live presence row**: above the page title, shows realtime avatars of the users currently viewing the page. Anyone with the realtime co-editing editor open gets a `✏️` badge. Up to 5 avatars + a `[+N]` popover (20-item cap), with your own marked "(you)". The whole row is hidden when you're the only one; on narrow screens it collapses to a `[👁 N]` chip that expands into a sheet. New joins are smoothed in with a 3-second anti-flicker delay.
  - **Restructured meta-chip row**: the static author / updated-time elements plus the four like / view / comment / backlink items are converted into unified `[icon][count][label]` clickable chips. Like and view open modals; comment and backlink smooth-scroll to the relevant section + focus its heading. count=0 is greyed out + non-interactive + tooltip. Pressing the like button optimistically updates the chip count (reverting via toast on failure).
  - **"Who liked" modal**: a new modal shaped like the existing "who viewed" modal. The v1.x viewer avatar stack is removed and replaced by the view chip + modal.
  - **Presence WebSocket / endpoints**: added `GET /api/v2/pages/:id/presence-token` (short-lived JWT issuance) and a `/presence/:pageId` WebSocket. Like RFC-0003's `/collab`, the WebSocket attaches to the api process's `http.Server` in `ws noServer` mode, needing no separate process or port. Viewer state is a Redis hash and multi-instance propagation reuses the existing Redis via pub/sub (no dedicated infra). `isEditing` is computed by joining against RFC-0003's editor-cap Set at broadcast time.

  The `@crowi/api-contract` minor bump is for the new endpoints (`GET /pages/:id/presence-token` / `GET /pages/:id/likers`) and the presence WebSocket message schema.

  See `apps/crowi-site/content/docs/{ja,en}/guide/pages.mdx` for the user-facing guide, `apps/crowi-site/content/docs/{ja,en}/operations/realtime-collab.mdx` for the operator `/presence/*` reverse-proxy note, and `docs/rfcs/0005-page-presence.md` for the design rationale.

- 088f922: Add self-service password reset.

  Users who forget their password can now request a reset link from the
  sign-in page. `POST /auth/forgot-password` emails a signed, 1-hour reset
  link (always returns 200 to avoid revealing whether an email is
  registered); the public `/reset-password?token=…` page sets the new
  password via `POST /auth/reset-password` and signs the user in. The reset
  email reuses the localized MJML template (en / ja).

- 10ac192: Add a light / dark / system theme switch. The app already shipped a full set
  of `.dark` design tokens but had no way to activate them; this wires them up
  and covers the rendering that lives outside the token system.

  - **Theme toggle** — a system / light / dark switch in the header user menu
    and on the sign-in screen (next to the language switcher), backed by
    `next-themes` (`class` strategy, `system` default). The selection persists
    and is applied before hydration, so there is no flash of the wrong theme on
    reload (no FOUC, no hydration warning). `system` follows the OS setting.
  - **Token-driven UI** — activating `.dark` switches the whole shadcn +
    `--crowi-*` surface (background, text, borders, buttons, alerts, avatars,
    header, sidebar) and `color-scheme` aligns native UI (scrollbars, form
    controls) to the theme.
  - **Outside-the-tokens rendering** — Shiki code blocks render dual-theme via
    CSS variables (`--shiki-light` / `--shiki-dark`) so highlighting follows the
    theme; the CodeMirror editor, the page-history diff viewer, and sonner
    toasts all track the active theme. KaTeX inherits `currentColor`.
  - **Cross-device persistence** — the chosen theme is stored on the user
    account (`User.theme`) via a dedicated `PATCH /me/theme` and reconciled on
    load, so the preference follows the user across devices rather than living
    only in per-device localStorage.
  - **Fixed-colour diagrams** — server-generated PlantUML (and future Mermaid)
    SVGs keep their baked-in colours; under dark mode they are wrapped in a
    neutral light background so they stay legible.

- 56babec: Add a user-approval queue to the admin panel. When one or more sign-ups are
  awaiting administrator approval (status REGISTERED, produced by the Restricted
  registration mode), a "User approval" entry appears under User management in
  the admin sidebar with a live count badge, linking to a dedicated screen that
  lists the pending users and approves them one click at a time. Backed by a new
  `GET /admin/users/pending-count` endpoint and a `status` filter on the user
  list endpoint.

  Invited users now have a deliberately minimal row menu (change email / delete)
  and can be removed via a new `DELETE /admin/users/{id}` endpoint, which
  physically removes never-activated (INVITED) accounts only.

- a469da3: Turn the special `/user/` page into a member directory. It now leads with a card grid of workspace members (avatar + display name + @username, each linking to that user's page) above the usual list of pages under `/user/`. A "Show all" link opens a dedicated `/_user` directory with a username/name search box and pagination. Creating a portal document at `/user/` is no longer offered (and is rejected server-side), since the path is reserved for the directory; individual user pages such as `/user/alice` are unaffected.

  Adds a new authenticated endpoint `GET /users` that lists active users (name-ascending, searchable by username/name, offset-paginated). The directory payload is intentionally minimal — avatar, display name, and username only; email is never exposed.

- 4594ad2: Notifications are now driven solely by explicit page watchers, and participating in a page auto-subscribes you.

  Previously the notification audience for comments / likes was an implicit set (the page creator plus everyone who had ever commented or edited the page) unioned with explicit WATCH watchers. A one-time editor of a page they did not watch could therefore keep receiving notifications and could only stop by explicitly ignoring the page.

  The audience is now exactly the explicit `WATCH` watchers, minus `IGNORE` opt-outs, minus the acting user, minus inactive users. To keep the effective reach the same while making it controllable, participation now materialises a real watcher row:

  - Creating a page or saving a new revision auto-watches the acting user. This covers both HTTP saves and realtime (collab) saves, which flow through the same page-save event.
  - Commenting auto-watches the commenter. The add-comment response now returns `newlyWatching: boolean`; when it is `true` the web UI shows a one-shot "you're now watching this page" hint with a stop-watching action.
  - An existing `IGNORE` row is always respected — auto-watch never flips an opt-out back to watching.
  - Liking a page does not auto-watch.

  `getWatchStatus` now reports watch state purely from the presence of a watcher row (the previous derive-from-implicit-set fallback is removed), so the watch toggle is the single source of truth. No schema change; existing pages are not backfilled (auto-watch applies to new activity going forward).

- 3f937ae: Add `crowi-admin watcher backfill` for pages created before auto-watch.

  Auto-watch only materialises WATCH rows for participation going forward
  (create / edit / comment), and the notification fan-out is now watcher-only, so
  pages that predate the feature have no watcher rows and their past participants
  stop being notified. The command walks every non-redirect page and creates a
  WATCH row for its implicit notification set (creator + comment authors +
  revision authors), respecting existing IGNORE opt-outs and leaving existing
  WATCH rows untouched. Idempotent; supports `--dry-run`.

### Patch Changes

- 5a775a3: Fix profile pictures disappearing a few minutes after upload on the S3
  storage driver. The upload handler persisted a _time-limited signed_ S3
  URL (5-minute TTL) into `user.image` and served it verbatim, so the
  avatar 403'd once the signature expired. Profile pictures now store the
  stable `by-key` streaming-proxy path (`/api/v2/attachments/by-key/...`)
  regardless of driver — it never expires and is reachable from an
  `<img>` via the access-token cookie. Existing avatars uploaded before
  this fix need to be re-uploaded to pick up the stable form.
- 60a3cda: Fix the bookmark list rendering an empty placeholder ring instead of each
  page's avatar. `Bookmark.populatePage` populated the page's revision but
  not its `creator` / `lastUpdateUser`, so the user fields arrived as bare
  ids and the page row had no one to credit. Populate them alongside the
  revision, matching the `/pages/list` listing.
- 20e6395: Make `@crowi/api` plugin-free again: it now depends only on its SDK
  (`@crowi/plugin-api`) and core packages, not on the first-party driver
  plugins (storage / mail / search / renderer). Which drivers ship is owned by
  the _runner project_ that boots the api, not by the api package itself.

  This is the final alpha1 deployment model. The official full Docker image is
  built from `apps/crowi-runner` (`@crowi/runner-app`), a reference runner
  project that declares `@crowi/api` plus the full first-party plugin set and
  holds `crowi.config.json`. The api boots with the runner project as its
  `projectDir`, and `@crowi/runner` resolves the configured plugins from there
  via `createRequire` — operators (or the official image) pick the plugin set
  by editing the runner project's `package.json` + `crowi.config.json`, with no
  api rebuild. An earlier interim approach promoted all 11 driver plugins to
  production dependencies of `@crowi/api` directly; that has been reverted so a
  local+mongo-only operator no longer pulls in the S3 / ES / OpenSearch / SES
  SDKs.

  The plugin↔SDK relationship is unchanged and stays correct: every
  first-party plugin (plus `@crowi/runner`) declares `@crowi/plugin-api` — and
  the AWS-based plugins also `@crowi/plugin-aws` — as a real `dependencies`
  entry (`workspace:^`) rather than a `peerDependencies` semver range. The
  plugins import the SDK at runtime, so a real dependency is correct, and it
  lets the runner project's `pnpm deploy --prod` resolve the SDK from the
  workspace instead of hitting the npm registry for an unpublished package.

- f0d69c2: Invalidate the collaborative editor's Y.Doc snapshot on external (REST/API)
  page edits. `Page.updatePage` now drops `Page.yjsState` and re-points
  `currentRevision` to the new revision (RFC-0003 §"Server-side direct Markdown
  edits"). Previously an API edit left the stale `yjsState` in place, so opening
  the editor restored the pre-edit document and its next autosave silently
  reverted the external edit — making the edit appear to "not show" on the page.
- 9c55f6c: Fix other users' draft pages leaking into the page list. The `include_deleted` query param used `z.coerce.boolean()`, which is JS `Boolean(v)` — so the string `"false"` (how the web client serialises `false` on the query string) coerced to `true`. That flipped `include_deleted` on for every listing request, making the server skip the draft/status visibility filter and return drafts owned by anyone, not just the viewer. The param now parses the string explicitly so only `"true"` / `true` is truthy.
- 8bfb1fd: Fix the portal document being stuck on "Rendering…" in the page list, even after publishing. `listPages` projected the portal with the lean `pageToResponse` (no `renderedAst`), but the web client renders the portal as a full page and needs the AST. The portal response now emits `renderedAst` and runs the same on-the-fly fallback as the page detail endpoint, so legacy / renderer-version-mismatched revisions render too.
- f568734: Disallow renaming a user's home page (`/user/<username>`). Its path is bound
  to the username, so the rename action is hidden in the page menu and the
  rename API rejects it with 400 PAGE*INVALID_NAME (mirroring the existing
  delete guard). The guard covers every route into a rename: the single-page
  rename (source and destination — a page can't be moved \_onto* a home path
  either) and the folder/subtree move (a `/user/` subtree that would sweep in
  every home page is refused). Pages under the home (e.g.
  `/user/<username>/memo`) are unaffected.
- 1fa5a4c: Stop listing a portal's own document among its child rows. When viewing a
  portal (e.g. `/crowi/`), the portal page is already rendered as the portal
  card / header, so it no longer also appears as a row in the page list below
  — where it was a redundant, no-op self-link. Applies to draft portals too.
- dbc4b0a: Refine how portals appear in the sidebar tree. Directory rows now keep the
  folder icon and show a small portal marker after the name (e.g. `crowi/ ◎`)
  instead of swapping the leading folder icon for a compass. Draft (unpublished)
  portals no longer count as portals in the sidebar — a draft-only path is not
  shown at all, and a folder that merely has a draft portal shows as a plain
  folder without the marker.
- 8e3d4bf: Promote `@crowi/plugin-search-mongo` to an always-on **implicit default** and
  add a **slim** Docker image as the minimal start-up set.

  `IMPLICIT_DEFAULT_PLUGINS` (in `@crowi/runner`) now loads the trio
  `@crowi/plugin-storage-local` + `@crowi/plugin-search-mongo` +
  `@crowi/plugin-mail-smtp` on every boot, so a fresh install — backed by
  **MongoDB alone**, with no Elasticsearch / S3 / external mail relay — comes up
  as a working Wiki (local file storage, MongoDB `$regex` search, SMTP mail)
  without any extra plugin install or `crowi.config.json` entry. The
  `crowi.config.json` schema already defaults `search.driver` to `'mongo'`, so
  this matches the documented defaults.

  A new slim reference runner project (`apps/crowi-runner-slim`,
  `@crowi/runner-app-slim`) bundles exactly those three drivers and is the build
  source for the slim Docker image — a small base/starter for operators who want
  to fully customize their plugin set. The full image (`apps/crowi-runner`,
  all twelve first-party drivers, switchable via config with no rebuild) gains
  `@crowi/plugin-search-mongo` too. Both images build from the same
  parameterized `packages/api/Dockerfile` (`--build-arg RUNNER_APP=...`).

- 9899d5f: Narrow `User.lang` to the live `en` / `ja` locales. The legacy regional
  variants (`en-US` / `en-GB`) were retired — only `en` and `ja` ship UI
  messages — so the language enum (`LanguageSchema` / `UserLanguageSchema`),
  the Mongoose enum, and the `User.lang` type are all tightened to `en` / `ja`,
  and the new-user default moves from `en-US` to `en`.

  Existing rows that still hold a legacy value are handled without a data
  migration: they are normalised to `en` on read (`GET /me`) and coerced on
  write via a `User` `pre('validate')` hook, so the tightened enum never
  rejects a save. Also fixes a latent copy-paste bug where the `User.LANG_EN_GB`
  model static was assigned the `en-US` value.

- Updated dependencies [8d8e04d]
- Updated dependencies [c7443c4]
- Updated dependencies [ce294dd]
- Updated dependencies [ad0cc9b]
- Updated dependencies [32f5965]
- Updated dependencies [9c55f6c]
- Updated dependencies [548e0c8]
- Updated dependencies [a52d03f]
- Updated dependencies [a0f4ada]
- Updated dependencies [966d133]
- Updated dependencies [e7296c0]
- Updated dependencies [ec00876]
- Updated dependencies [8f12462]
- Updated dependencies [637f0c9]
- Updated dependencies [7f77407]
- Updated dependencies [deb6a26]
- Updated dependencies [ea2b7db]
- Updated dependencies [ee935ad]
- Updated dependencies [b8c067b]
- Updated dependencies [ab063fe]
- Updated dependencies [87f35d4]
- Updated dependencies [be5fcee]
- Updated dependencies [088f922]
- Updated dependencies [97e6543]
- Updated dependencies [10ac192]
- Updated dependencies [9899d5f]
- Updated dependencies [4594ad2]
  - @crowi/api-contract@2.0.0-alpha.0
  - @crowi/plugin-api@0.1.0-alpha.0
  - @crowi/runner@0.1.0-alpha.0
  - @crowi/collab@0.1.0-alpha.0
