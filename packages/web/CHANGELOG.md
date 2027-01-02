# @crowi/web

## 2.1.0-rc.7

### Minor Changes

- 0c45018: Attached MP3 and WAV audio and MP4 and WebM video can now be played inside a page body, written as `@[audio](url)` or `@[video](url)`. Adding such a file from the editor, or through the MCP signed-URL upload, writes that notation. The editor's attach button no longer refuses files over 5 MB; it now follows the server's upload limit, as drag-and-drop and paste already did.

### Patch Changes

- 960648e: URLs in a comment are now links. A page of the same wiki opens in the same tab, and any other address opens in a new one, as in a page body.
- 079e5f8: Losing access to a page while editing it no longer hides what you typed: the dialog now offers the unsaved text to copy or download, also when access was lost while you were offline. The dialog and the read-only banner say what happened in plain words instead of an internal reason code.
- 079e5f8: Notifications on the edit screen appear above the bottom bar, so they no longer cover the Save and settings buttons.
- 91a147b: Fixed: on a phone, the title and notice above an HTML artifact embedded in a page were squeezed into a narrow column beside the buttons. The buttons now go below them.
- 75ded56: Includes everything released in 2.0.15. Editing together on deployments with several servers is more reliable: a page's old text no longer mixes into a new one, unsaved edits survive when one server goes down, and a save goes through after someone on another server has saved. The editor opens with the page's text while Redis is unreachable. Attaching a WAV file from Firefox or Safari, or a zip file from Windows, is no longer refused, Mermaid diagrams keep their styles, and pages no longer stay hidden after an upgrade when the search server briefly refused the index mapping.
- 2b8e3a2: The page history lists the newest 10 entries first, so the diff stays in view on pages that are updated often. "Load more history" shows the rest.
- Updated dependencies [0c45018]
  - @crowi/api-contract@2.1.0-rc.7

## 2.1.0-rc.6

### Patch Changes

- 87c07dc: Includes everything released in 2.0.12. Moving pages together with their sub-pages is much faster, and a move interrupted partway, for example by a restart, now finishes when it is sent again instead of staying pending. Moving a page tree while keeping the page's current permissions now warns about the individual permissions of sub-pages that the move removes. The preview of `crowi-admin access-repair`'s `repoint-page` and `adopt-marker` shows how many active users can read the page under each target and whether it is readable through a link share, and names the policy of the page itself when it is too broken to be offered.
- ebc3a42: Includes everything released in 2.0.13. A move or rename that takes more than a couple of seconds no longer shows as failed: the dialog shows how many pages are done, the move continues if you close it or reload, and a move, trash, restore or permanent delete that the server stopped part-way is resumed automatically within about 90 seconds. When the server was killed while a page move or a permission change was updating the search index, the recovery listing and `crowi-admin rebuild search-work --repair` now find the pages left unreadable, so the change can be finished. On narrow screens, a folder's header shows its name in a smaller size without overlapping the buttons.
- 4b78658: Includes everything released in 2.0.14. Edits made together in the editor are no longer lost: an edit made just before closing the tab, just before a restart, or recovered after the server was killed now stays in the stored draft, and a page's text no longer appears twice. The server keeps running when Redis is unreachable or the database fails to record an edit while someone is typing. An editor that is open during the upgrade can still show the text twice once, so ask people to close the editor before you upgrade. Closing a dialog with the keyboard returns the focus to the button that opened it, a page's visibility can be changed with the Enter key again, and a user page creation that could never finish no longer stays in the admin recovery listing.
- @crowi/api-contract@2.1.0-rc.6

## 2.1.0-rc.5

### Patch Changes

- 1cb1144: Includes everything released in 2.0.10. You can now always manage your own user page and every page below it, even when the wiki-wide default permissions are narrowed; after upgrading, the server updates existing user pages in the background. A single page with broken permission information no longer stops page creation, moves and permission changes across the whole wiki, and `crowi-admin access-repair` now starts on a wiki with a page that lost its access policy. The user page of an account activated during a large permission change is now finished by the server, running a CLI command again with the `--idempotency-key` it printed no longer fails now and then, and `ws` is updated to 8.23.4, which fixes several denial-of-service vulnerabilities reported in it. Update if your server can be reached by people you do not trust.
- aa905e9: Includes everything released in 2.0.11. A permission change that took longer than the browser waits no longer shows as failed while it is still running: the permission panel and the change review screen show its progress (pages done out of all), it keeps going if you close the screen, and it continues automatically after a server restart. Saving, moving or deleting a page no longer reads every backlink in the wiki; the server adds the index it needs when it starts. `crowi-admin access-repair` no longer quietly moves a page onto wider permissions: `repoint-page` and `adopt-marker` can point a page at its own policy, and a target that may let more people read the page needs `acknowledgeWiden` in the apply request. `adopt-marker` no longer fails on ordinary pages while blocking page creation and permission changes across the wiki; a repair stopped this way by 2.0.10 is finished by `resume`, or by applying the same request with the same idempotency key.
- @crowi/api-contract@2.1.0-rc.5

## 2.1.0-rc.4

### Patch Changes

- 9025b77: Saving the AI integrations policy no longer overwrites a change another administrator made in the meantime: the save is refused and the latest settings are shown. The client list and each user's authorized apps now say when the current policy stops a service. With the maximum access set to read only, approving a tool on your own computer also offers read only.
- 7285d6c: The AI integrations admin screen is easier to read: settings are explained in plainer words, the connection notes apply to every service instead of only Claude.ai, and the list of connected users shows what each connection can do and when it was last used instead of a six-column table.
- f0fcfed: Each authorized app in the personal settings shows what it can do in plain words, when it was last used and when it was connected, instead of scope names, the MCP URL and three timestamps. A permission without a plain wording is still listed by its name.
- 9025b77: Embedding an HTML file that starts with a comment works, reading a page section with a malformed page id answers "not found" instead of a server error, attachments served from storage without version support tell caches to check again before reuse, and the consent screen no longer says that an app with write access cannot read.
- ad92936: Includes everything released in 2.0.7: saved Artifact settings apply without a reload, and mongoose is updated to 9.13.6. Both were already in 2.1.0-rc.3.
- 0f34d06: Includes everything released in 2.0.8. MCP results no longer carry the email addresses of the people attached to a page, an app or CLI sign-in approved before a password reset can no longer be completed afterwards, the device sign-in screen shows the code and account with a warning, link cards connect only to addresses that passed the check for internal networks, and the API refuses oversized request bodies.
- 8971f22: Includes everything released in 2.0.9. The review screen of a proposed permission change says in words what approving it will do, a proposal waits for approval for 24 hours and one made with a token also appears in your in-wiki notifications, permission changes with many pages below them are much faster, saving a new page for the first time no longer shows "page not found" for a moment, and a changed profile picture or name shows everywhere without a reload.
- 45f4d82: The MCP setup in the personal settings also shows how to connect Grok Build and OpenCode, and sets commands and file names apart from the text. The AI integrations admin screen says that tools running on a user's own computer connect without being allowed there.
- Updated dependencies [9025b77]
  - @crowi/api-contract@2.1.0-rc.4

## 2.1.0-rc.3

### Patch Changes

- 501f2d4: After an administrator changes the allowed AI services or revokes a connected app, opening the personal settings shows the change without reloading the browser.
- 27b2a2a: After an admin saves the Artifact settings, pages opened next in the same browser tab use the new setting without a reload. Until now that tab could keep using the previous setting for up to 5 minutes.
- d6721ad: Muse can connect to the wiki over OAuth. Muse asks for a client ID when it adds a custom connector; enter `crowi-muse`, which the personal settings now show next to Muse. It works while an administrator allows the host `muse.ai`.
- Updated dependencies [d6721ad]
  - @crowi/api-contract@2.1.0-rc.3

## 2.1.0-rc.2

### Patch Changes

- bd0d05d: Includes the fix released in 2.0.6: "Mark all as read" now clears the unread mark on every notification as well as the badge.
- Updated dependencies [b391f24]
  - @crowi/api-contract@2.1.0-rc.2

## 2.1.0-rc.1

### Patch Changes

- 0496c77: Includes the changes released in 2.0.5: rendered diagrams and link cards stay on screen when the service behind them is briefly down, and each screen downloads only its own texts, so the first load is smaller.
- @crowi/api-contract@2.1.0-rc.1

## 2.1.0-rc.0

### Minor Changes

- 73f3f28: Writing to a page someone is editing no longer reloads their editor. When an AI agent (MCP), the CLI or the API updates such a page, only that change is merged into the document being edited, unsaved typing stays, and the result is saved as one revision. A change that overlaps unsaved edits is refused with the new 409 `PAGE_LIVE_EDIT_CONFLICT` (`crowi update --force` does not override it); since reading the page again does not show those edits, the error names the lines being edited and the revision they are numbered in (also in `details`), so the change can be sent again around them, and a change that was applied but could not be saved answers the new 503 `PAGE_LIVE_WRITE_NOT_SAVED`, which is safe to send again. The editor shows such a write as it lands: the changed text is coloured in the writer's colour for 10 seconds with a name tag such as "alice's Claude Code", a notice says how many places changed and offers to show them, and the AI appears among the people on the page for 3 minutes. When an AI reads a page over MCP while its own user has that page open in the editor, only that user sees it among the people on the page.
- 669321c: Attachments are re-fetched far more cheaply. Images and files now carry an ETag and are revalidated against the current page permission on every request, so a browser that already has the file gets a body-less 304, and PDFs, video, audio and resumed downloads can fetch just the bytes they need with Range requests. MP4, WebM, MP3 and WAV attachments play (and seek) in the attachment detail view, with the original download always available. Local and AWS S3 storage support this; GCS and external storage plugins keep delivering the whole file. External storage plugins can opt in through the new optional `StorageDriver.openRead`. Reverse proxies must not compress raw attachment responses (the Caddy and nginx examples are updated).
- 45322fe: HTML artifacts can now be embedded in the text of a Markdown page. Store the HTML with `crowi attach add --artifact` or the MCP tool `crowi_embed_html`, which takes the HTML directly so that AI services without other access to the wiki can use it, put the returned line in the body as its own paragraph, and it runs there in an isolated sandbox, with buttons to open it full screen and to reload it. The HTML is validated at upload by the artifact rules, is limited to 256 KiB, and needs artifact delivery to be configured on the server.
- b7a4707: Administrators can let external MCP clients such as ChatGPT and Claude.ai connect over OAuth from the new "AI integrations" admin screen: turn the feature on, list the allowed client metadata hosts (one click for ChatGPT, Claude, Muse, Perplexity, Grok and Google Antigravity), and cap external access at read-only or read/write. A service on an allowed host connects as soon as a user consents, with no separate approval; administrators review the connected clients, see who is connected and revoke a client from the same screen. External access stays off until an administrator turns it on. Users see each connection's host and MCP resource under their OAuth sessions and can revoke it there. External clients always show a consent screen naming the client, its host and the signed-in account, where the user chooses read-only or read/write access (read/write covers changing pages and adding files); Crowi now publishes Protected Resource Metadata for the MCP URL and adds `iss` to authorization responses, issues a refresh token only to clients whose metadata document allows it, and no longer serves the public `/oauth/client-info` endpoint.
- eb294f6: Claude Code and the Codex CLI can now connect to a wiki's MCP server without an access token: the command shown in personal settings opens Crowi in the browser, where the user picks read only or read and write and approves. It works without any administrator setup, including on wikis where AI integrations are off, and the connection appears under Authorized apps as `MCP client (Claude Code, Codex, etc.)`. Its token only works for MCP and only for reading and writing pages and adding files. The wiki must be served over https (or opened on localhost); elsewhere personal settings explains why and shows the access token steps, which also remain available, folded, for CI and permission proposals. Personal settings also lists the AI services an administrator allowed, with how to add the MCP URL to each service's custom connector.

### Patch Changes

- 6d770cc: An HTML artifact now says "Part of this content was blocked" above its frame when the sandbox policy stops something in it. Until now only the browser console said so, and a broken chart looked like a finished one.
- f8fb2e8: An HTML artifact embedded in a page now has the same "Maximize" button as an artifact page. It fills the browser window instead of the whole screen, keeps what you typed, and closes with "Restore" or Escape.
- b311b42: The "Authorized apps" section in personal settings explains itself in one sentence instead of five paragraphs about tokens, and the revoke dialog says plainly what happens to the app and when.
- Updated dependencies [73f3f28]
- Updated dependencies [6d770cc]
- Updated dependencies [45322fe]
- Updated dependencies [b7a4707]
- Updated dependencies [eb294f6]
- Updated dependencies [c4ee9ae]
- Updated dependencies [29ec2ba]
  - @crowi/api-contract@2.1.0-rc.0

## 2.0.15

### Patch Changes

- 0035a8b: The buttons of the "Create page" dialog can be reached on a low screen, such as a phone held sideways.
- 79990f9: Moving a page together with more than 4,096 pages below it now says that the limit was exceeded instead of blaming the destination path, and a move refused because of a page you may not move says so. The permission data list on the Access admin screen no longer shows an internal name, and "Redirected from" and the close button of dialogs follow the screen's language.
- 7f9dbf7: Attaching a WAV file from Firefox or Safari, or a zip file from Windows, is no longer refused. A file declared under another name of an allowed type is stored under the usual name.
- Updated dependencies [79990f9]
- Updated dependencies [7f9dbf7]
  - @crowi/api-contract@2.0.15

## 2.0.14

### Patch Changes

- ea10acb: Fixed: closing a dialog with the keyboard now returns the focus to the button or menu that opened it, instead of the top of the page.
- e0af07a: Pages load a little less JavaScript: the move and portal dialogs are fetched when they are first opened.
- 7ad5082: Fixed: choosing a page's visibility with the Enter key closed the confirmation at once, so the change could not be made from the keyboard.
- @crowi/api-contract@2.0.14

## 2.0.13

### Patch Changes

- 4a7cbea: On narrow screens, a folder's header now shows the folder name in a smaller size without overlapping the buttons, and the page count above a page list no longer breaks into two lines.
- ea8c7c5: A move or rename that takes more than a couple of seconds no longer shows as failed: the dialog shows how many pages are done, the move continues if you close it or reload, and a move, trash, restore or permanent delete that the server stopped part-way is resumed automatically within about 90 seconds.
- Updated dependencies [ea8c7c5]
  - @crowi/api-contract@2.0.13

## 2.0.12

### Patch Changes

- Updated dependencies [fbb0bda]
  - @crowi/api-contract@2.0.12

## 2.0.11

### Patch Changes

- ca3a980: Fixed: a permission change that took longer than the browser waits showed as failed while it was still running. It now shows its progress (pages done out of all) on the permission panel and the change review screen, keeps going if you close the screen, and continues automatically after a server restart.
- Updated dependencies [ca3a980]
- Updated dependencies [e4d0d08]
  - @crowi/api-contract@2.0.11

## 2.0.10

### Patch Changes

- 9c7a563: Fixed: on a wiki installed with 2.0 or later, one page that had lost its access policy kept both the server and `crowi-admin access-repair` from starting, so it could not be repaired. `crowi-admin access-repair` now starts in that state, and the startup error names the pages and says how to repair them. A proposed permission change that fails because of such a page now says so as well. The repair no longer connects such a page to the permissions above it when the page still has permissions of its own, which could have made a private page visible.
- 3bb2d88: Fixed: when the permission information of a single page was broken, changing permissions above it could leave page creation, moves and permission changes stopped across the whole wiki. Such a change now fails on its own and changes nothing, and "Permission data that needs attention" under Admin > Access shows the page to repair.
- cb67568: You can now always manage your own user page (`/user/<username>`) and every page below it, even when the wiki-wide default permissions are narrowed. Where no individual permission is set there, other people keep getting exactly the default permissions. This also applies to the user pages you already have: after upgrading, the server updates them in the background once it is running, keeping the individual permissions set on them.
- Updated dependencies [3bb2d88]
  - @crowi/api-contract@2.0.10

## 2.0.9

### Patch Changes

- 2eb4ca9: The review screen of a proposed permission change now says in words what approving it will do: a title, one conclusion, who can do what before and after, and the affected pages by folder. It reads the current state when it opens and again when you approve, and does not approve something other than what it showed. Every proposal now waits for approval for 24 hours instead of 15 minutes, and stays usable when pages are added below its target or the number of affected people changes. After an approval, the approver keeps seeing the numbers and pages they approved, limited to the pages they can still read. A proposal made with a token now also appears in your in-wiki notifications. The notification endpoints return these rows only when called with `includeAccessChanges=true`.
- 0ffadef: When a permission change drops a shared link but still lets everyone open the page, the review screen and the confirmation in the page's permission settings no longer say that people who joined through the link will lose access.
- ae47a07: Saving a new page for the first time no longer shows "page not found" for a moment before the page appears.
- b89a6a1: Changing or deleting your profile picture, or changing your name, now updates the header and the other places that show it without reloading the page.
- Updated dependencies [2eb4ca9]
  - @crowi/api-contract@2.0.9

## 2.0.8

### Patch Changes

- c564f4a: HTML artifacts are now served with instructions to the browser not to open WebRTC connections and not to look up the hosts of links in advance; a browser that does not support them ignores them. The guide now says that the sandbox makes it harder for an artifact to send data elsewhere, not that it prevents it, and the admin screen no longer describes artifacts without Google Fonts as fully offline.
- 5d3e4b7: The device sign-in screen now shows the code and the account you are signed in with, and tells you to authorize only a sign-in you started yourself.
- Updated dependencies [8e5d68a]
  - @crowi/api-contract@2.0.8

## 2.0.7

### Patch Changes

- 27b2a2a: After an admin saves the Artifact settings, pages opened next in the same browser tab use the new setting without a reload. Until now that tab could keep using the previous setting for up to 5 minutes.
- @crowi/api-contract@2.0.7

## 2.0.6

### Patch Changes

- efc5b56: "Mark all as read" now clears the unread mark on every notification as well as the badge. Until now the marks stayed, so the button looked as if it had done nothing.
- @crowi/api-contract@2.0.6

## 2.0.5

### Patch Changes

- 89edeca: Screens load less because they no longer download the texts of other screens: the first load of the sign-in screen goes from 323 KB to 220 KB of compressed JavaScript, and of a page view from 622 KB to 536 KB.
- @crowi/api-contract@2.0.5

## 2.0.4

### Patch Changes

- 56b0a68: On a phone, the plugin list, the settings of a plugin and the user list in the admin screens no longer spill past the right edge. The buttons that clear the render cache now sit below the heading on narrow screens.
- 4712959: An open HTML artifact no longer starts over when its page is updated: the new content swaps in once it has loaded, a maximized or full-screen view stays as it is and shows who updated the page, and the scroll position and `location.hash` carry over.
- 57066e8: Typing Japanese or other input-method text while someone else edits the same line no longer duplicates or overwrites characters.
- 535810e: On a narrow phone, the account ID on the profile settings no longer runs over the date next to it, and the theme and language controls on the login screen no longer cover the logo.
- @crowi/api-contract@2.0.4

## 2.0.3

### Patch Changes

- 8afec8f: The Authentication page of the admin screens now lists the login methods in use, including external accounts such as Google, and holds the registration mode and the email whitelist, which used to be on the Security page. It no longer says that signing in with an external account is unavailable.
- 0bb3045: When typing with an input method (Japanese, Chinese, Korean), the Enter, Tab and arrow keys used to choose a conversion no longer pick a user in the user search or replace the path in the "Create page" dialog.
- 0bb3045: On a Japanese screen, the dates in the admin user lists, the page history tooltips and the attachment usage view are now written in Japanese instead of English.
- 0aa9b68: The badge for users awaiting approval now also appears on the "Admin" link of the page sidebar, so an administrator notices a new sign-up without opening the admin screens. The count is refreshed when moving between pages and when returning to the window, instead of only once a minute.
- 0bb3045: The "Copy" button for a plugin action result now says why nothing was copied, for example on a wiki served over plain HTTP, instead of doing nothing.
- 0bb3045: Relative times no longer read "0 mo ago" for something 28 or 29 days old, or "0 y ago" for something 360 to 364 days old.
- 4d230f5: Every screen loads less JavaScript on first visit: the web app now loads a browser build of `@crowi/api-contract` (`@crowi/api-contract/browser`) that leaves out the OpenAPI metadata and unused code.
- 18f6dec: Pages load less up front: the stylesheet every screen blocks on is about 280KB smaller because the Japanese font is declared once instead of once per weight, the page view, user page, trash and editor load about 115KB less JavaScript, and viewing a page fetches its backlinks once instead of twice, so "Read More" opens the next backlinks without waiting.
- Updated dependencies [a316de1]
- Updated dependencies [4d230f5]
  - @crowi/api-contract@2.0.3

## 2.0.2

### Patch Changes

- 1c4be04: Keep the editor open when reloading the page data in the background fails, for example while the network comes back. The editor used to be replaced by an error screen, which could lose text that was not saved yet.
- 8a2d461: The setup screen, the titles of the pages before sign-in, and the connection error messages were always in Japanese. They now follow the viewer's language.
  The setup screen also says so when it refuses the entered values, instead of silently doing nothing.
- 8fa238c: Keep the page you were heading to when signing in with an external account fails partway. Signing in again now takes you there, and lets an app that sent you to sign in continue.
- 8159b2c: Keep the controls in the header on screen on phones. A long site title is now cut with an ellipsis instead of pushing the user menu out of view, and the menu is no longer clipped on screens narrower than 360px.
- db0d634: A dropped connection or an API restart no longer signs people out when their sign-in happens to need renewing at that moment.
  Uploading an attachment after a long time in the editor renews the sign-in instead of failing.
  Tall dialogs can be scrolled on short screens, so their buttons stay reachable.
- 330fd59: Fix the profile picture settings. When choosing a picture, the round crop frame was drawn about 5% smaller than the area that was saved, and the picture could not be moved to its edges; the frame now matches what is saved. On narrow phone screens the delete button no longer runs off the edge of the card.
- fb37b1e: Fix the rename dialog so a new path pasted over the whole field right after opening it replaces the old path. On a slow machine the new path could land after the parent path, giving an invalid path with a double slash.
- f8183b1: Fix headings that could appear in another viewer's language. On a wiki where some people use Japanese and others English, moving to the app or mail settings screen could show its heading in the language of whoever loaded a page last.
- Updated dependencies [7361018]
  - @crowi/api-contract@2.0.2

## 2.0.1

### Patch Changes

- cac5b89: Update the HTML parser dependency `parse5` to 8.1.1, which fixes a reported denial of service (GHSA-wp8c-jm64-5g84: two consecutive low surrogates make the parser throw). Crowi feeds it HTML that comes from page content — HTML documents published as pages, the HTML sanitizer, and Slack link previews — so the parser is reachable from what users write. `hast-util-raw` moves to 9.2.2 so the sanitizer and the editor preview use the fixed parser too. The copy that the mail-template CSS inliner (`juice` through `cheerio`) uses stays on 7.x, because `cheerio` has no release on the fixed major yet; it only parses Crowi's own mail templates.
- Updated dependencies [cac5b89]
  - @crowi/api-contract@2.0.1

## 2.0.0

### Patch Changes

- @crowi/api-contract@2.0.0

## 2.0.0-rc.44

### Patch Changes

- 080d778: When creating a personal access token, each scope's description now sits under the scope name instead of being squeezed beside it, and the list becomes a single column on phones. The app authorization screen also moves a description to the next line when it does not fit.
- @crowi/api-contract@2.0.0-rc.44

## 2.0.0-rc.43

### Patch Changes

- @crowi/api-contract@2.0.0-rc.43

## 2.0.0-rc.42

### Patch Changes

- 5d4733e: Suspended users' past contributions now show their usual name and avatar in page history and everywhere else, and deleted users' contributions show as "Deleted user" with a neutral avatar and no name, email, image or profile link outside the admin screens.
- Updated dependencies [5d4733e]
  - @crowi/api-contract@2.0.0-rc.42

## 2.0.0-rc.41

### Patch Changes

- @crowi/api-contract@2.0.0-rc.41

## 2.0.0-rc.40

### Patch Changes

- bb266bf: Updated Next.js to 16.5.2, which fixes vulnerabilities reported in Next.js (credential disclosure through Server Action redirect chains, denial of service in streaming Route Handler HEAD handling and in image optimization, cross-site scripting through cross-origin link prefetch, an authorization bypass in middleware through duplicate query parameters, and others).
- @crowi/api-contract@2.0.0-rc.40

## 2.0.0-rc.39

### Patch Changes

- 738d71d: The search page no longer wraps its results in a second frame, so on a phone the results use the full width instead of sitting inside a padded card. On narrow screens, page lists (search, portal listings, user pages, bookmarks, trash) leave the author's name to the avatar and give its room to the page's directory, so rows with the same title can be told apart.
- b67d7a0: Changing a page's permissions now asks for confirmation when the change affects link sharing: when people who joined through a shared link would lose access, or when shared links of the pages that switch settings would stop working. The page permission panel and the web approval of a proposed change show how many people lose access at that moment (or that the number could not be determined) and apply the change only after it is confirmed; adding settings of its own to a page or returning it to inherited settings now retires the shared-link registrations and keys of the pages that move, even when the new settings also share by link. Opening a shared URL whose link no longer works, by someone who already knows the page exists, now shows a dedicated "this shared link no longer works" screen instead of the generic permission message.
- Updated dependencies [b67d7a0]
  - @crowi/api-contract@2.0.0-rc.39

## 2.0.0-rc.38

### Patch Changes

- 9a7fc96: The header that stays at the top while scrolling now has room below its second row, and the white ring around viewer avatars no longer sticks out under the icon (the mobile viewer banner also centres its avatars).
- 14f69bb: On desktop, the list of people viewing a page is now a slim banner, in the same place above the title, with the number of viewers and the connection state; clicking it opens the viewer list from the bottom of the screen. People who are editing are marked with blinking dots and counted next to the viewers, and the page no longer shifts when someone joins or leaves.
- 773da7a: Opening the sign-in screen while already signed in now takes you straight to the page you were heading to.
  
  The federated sign-in buttons (such as Google) now appear in a fully signed-out browser, and signing in or registering with them works to the end.
- 17cedcf: Relative links now work: Markdown links such as `](sibling)` or `](..)` and explicit relative wikilinks (`[[./x]]`, `[[../x]]`) open the page they name from the current page's directory without a full reload, and appear in that page's backlinks. Pages written earlier get their backlinks the next time they are saved.
- Updated dependencies [17cedcf]
  - @crowi/api-contract@2.0.0-rc.38

## 2.0.0-rc.37

### Patch Changes

- a40b0ea: Fix the realtime editor's browser backup of unsaved text. Dismissing the "restore unsaved changes?" prompt from an earlier visit no longer stops the backup of what you are typing now, so a crash or a closed tab after the dismissal no longer loses that text. A periodic backup older than 24 hours is no longer offered ahead of a kept copy that is still waiting to be resolved.
- cd0db8c: Update Next.js to 16.5.1. Upcoming Next.js security fixes are released only for the 16.5 line.
- @crowi/api-contract@2.0.0-rc.37

## 2.0.0-rc.36

### Patch Changes

- @crowi/api-contract@2.0.0-rc.36

## 2.0.0-rc.35

### Patch Changes

- 1327030: The page visibility that lets everyone who can sign in to the wiki read a page is now called "Everyone" (「全員」) instead of "Public" (「公開」), with a people icon, and the visibility menu explains it as "Everyone who can sign in to this wiki" so it is not mistaken for publishing the page on the internet.
- e264beb: The page visibility chip in the page header now sits next to the table of contents button instead of beside the page title, both in the full header and in the compact bar shown after scrolling, so long titles keep their width on phones. Pages without a table of contents still show the chip on that row.
- @crowi/api-contract@2.0.0-rc.35

## 2.0.0-rc.34

### Patch Changes

- cea7bcf: An administrator's password reset now mails the user a reset link, signs them out and disables their current password; no screen shows an administrator a password any more, including when unlinking an external account. Invitations are always mailed. Password resets and invitations now require mail to be configured. An administrator cannot reset their own password from the user list, and a reset is refused while `CLIENT_URL` is not set. Sending a reset link, unlinking an external account, changing a user's email address and cancelling a pending page creation are recorded in the administrator audit history.
- 183da12: Hardened realtime collaboration connections: what a read-only connection can send to editors is now restricted, only people who actually edited are recorded as collaborators, and revoking a credential now closes the collaboration, presence and notification connections opened with it.
- 1a1213b: Link-share URLs now carry an unguessable key, and only the people who manage the share can see it, replace it, and remove participants. URLs handed out before this release no longer admit new people, and turning link sharing off removes those who joined. On wikis using the new page permissions, rebuilding the search index is recommended.
- 74ae09b: Deleting a role on the admin Roles page now asks for confirmation first, and says that a role a page's permissions still use cannot be deleted.
- 43a121e: Moving a folder no longer places pages into an area with its own access policy inside the destination, or onto a user's home page path; the move dialog says to move such pages separately. Restore now accepts only pages that are in the trash, and rename only pages that are not.
- Updated dependencies [cea7bcf]
- Updated dependencies [1a1213b]
- Updated dependencies [ed12407]
  - @crowi/api-contract@2.0.0-rc.34

## 2.0.0-alpha.33

### Major Changes

- 2b90b6c: Pages now have role-based permissions with hierarchical inheritance (RFC-0026). There are four levels, read, comment, edit and manage, given to Roles and users on a page's access policy; a user entry overrides that user's Roles, including with "none", and anyone with the link can be given read, comment or edit. A page without its own policy follows the nearest page above it that has one, and otherwise the wiki-wide default, which always includes everyone and is edited on the admin Access page; the top page `/` always follows that default. A wiki installed on an empty database starts under these permissions with everyone at manage, so it stays as open as before. Administrators get no implicit access to page content.
  
  Every page and portal has an Access panel, opened from the page header or the editor's settings drawer. Anyone who can read the page sees their own level, where the settings come from and who has which level; a manager adds Role and user entries chosen by name, gives link access, and goes back to inheriting, and a save that would leave nobody, or no longer the person saving, able to manage the page asks for confirmation first. On a portal the panel lists the pages below that follow it. Readers and commenters no longer see Edit, and Rename, Make this a portal and Delete are greyed out without manage, and opening the editor of a page you cannot edit returns to the page view with a notice. A page's history shows each access change with the levels before and after, including changes caused elsewhere by a parent's policy, a move, trash, restore or a repair. The page header chip changes the legacy visibility on a wiki that has not switched yet.
  
  Every place that shows a page decides who may read it the same way: the page view, lists and counts, the sidebar tree, autocomplete, backlinks, bookmarks, recently viewed pages, history, attachments, presence and search. Opening a page you cannot read answers 403 `PAGE_NOT_GRANTED` and the web app says so. Notifications go only to people who can read the page, for watchers and mentions alike, so nothing reaches notifier plugins on behalf of anyone else. Realtime editing re-checks open connections on every permission or lifecycle change and every 15 seconds, closes a connection that loses access, and keeps the unsaved text for the user to copy, download or discard. Moves, trash and restore can be previewed and ask which policy a page should follow when it crosses into a different scope. Page bodies are rendered through a closed HTML policy inside an isolated box, so someone who can edit a page cannot run code, submit forms or imitate the page's controls through its content. Raw HTML forms, buttons, inputs, scripts, `<style>` blocks, iframes and other active embeds no longer render, positioning, z-index, transforms, `url()` and custom properties are dropped from inline styles, and inline SVG is shown as an image, so links inside SVG or PlantUML diagrams are no longer clickable; stored Markdown is not changed.
  
  Administrators manage Roles and their members on the new Roles page, and on the Access page edit the wiki-wide default, read the audit trail, and see what is broken or stuck in the permission state, including pending page creations. An existing wiki keeps its legacy visibility until its operator switches it: `crowi-admin migrate apply --id <id>` enables three protection stages and runs the cutover migrations while every API replica is stopped, `crowi-admin access` finishes, cancels or rolls back the cutover, and `crowi-admin access-repair` repairs broken permission state. Search index writes are queued per page and a failed write is held rather than retried; `crowi-admin rebuild search-work` lists held work and retries or repairs it.
  
  Upgrading: stop every API and web server, start them on the same release, and ask users to reload open tabs (a tab on the previous web build is not protected, and collaborative editing tokens from earlier versions are refused). To roll back, do it before enabling the new permissions, and never roll back only the web app after enabling them. Before the cutover, make `/` public (the migrations stop with `top-page-not-public:<page id>` otherwise) and rebuild search, since the cutover records a reconciliation taken after a full rebuild. On a fresh install, restore any legacy data before the first start: a deployment started on an empty database refuses to start with `cutover-unmigrated-data` once it finds a page without a policy. Startup now stops with a controlled error when an index Crowi declares already exists with different options (see the operations guide "Repairing the authorization indexes"). Permission changes reach other replicas over the Redis channel `crowi:authorization:invalidate:v1`; when `REDIS_URL` is set but Redis is not ready at boot, the API still starts and answers permission changes with 202 `AUTHORIZATION_INVALIDATION_PENDING` until Redis is restored and the API restarted.

### Patch Changes

- 47383d0: On wide screens the heading copy link now sits in the margin to the left of the heading instead of being cut off, the highlighted section's close button is no longer clipped, jumping to a footnote or another in-page anchor stops below the page header instead of underneath it, and display math gets a little more vertical room so tall decorations such as `\overbrace` are not cut off.
- Updated dependencies [2b90b6c]
- Updated dependencies [2b90b6c]
  - @crowi/api-contract@2.0.0-alpha.33

## 2.0.0-alpha.32

### Patch Changes

- 7694ae3: MCP clients can now attach files to a page: `crowi_begin_attachment_upload` issues a 10-minute upload URL, the client PUTs the raw bytes to it, and the response carries a Markdown snippet for `crowi_update_page`. Also raises the web proxy's request-body limit so large uploads through the Next rewrite are no longer truncated.
- a42fa50: The personal access token dialog now shows what the `read` and `write` scopes cover: ticking one checks and locks every scope it includes (and a per-resource write locks the matching read), with a short description next to each. The token is created with only the scopes that are not already covered by another, so a `write` token lists `read` and `write` instead of a long list.
- Updated dependencies [7694ae3]
  - @crowi/api-contract@2.0.0-alpha.32

## 2.0.0-alpha.31

### Patch Changes

- @crowi/api-contract@2.0.0-alpha.31

## 2.0.0-alpha.30

### Minor Changes

- cdfd5ae: Added a button to the page header that switches a page between the standard width and a full-width reading mode, which hides the side navigation and the table of contents column and lets the body use the whole window, useful for tables with many columns. The choice is stored in the browser, so it carries over across pages and reloads.

### Patch Changes

- 980edb0: Updated Next.js to 16.4.5, which fixes vulnerabilities reported in Next.js (cache disclosure and poisoning around `use cache`, an SVG rejection bypass in image optimization, response injection when forwarding fetched responses, and an HttpOnly cookie exposure on Edge runtime routes).
- Updated dependencies [d810545]
  - @crowi/api-contract@2.0.0-alpha.30

## 2.0.0-alpha.29

### Patch Changes

- @crowi/api-contract@2.0.0-alpha.29

## 2.0.0-alpha.28

### Patch Changes

- cdfac96: The editor now colours `[label](/path with spaces)` as a link under the same conditions the preview turns it into one, instead of showing the destination as plain text.
- @crowi/api-contract@2.0.0-alpha.28

## 2.0.0-alpha.27

### Patch Changes

- 0320a37: Update the dependency Next.js to 16.4.3, which fixes advisories in Next.js including remote code execution in the image optimization API with SVG files and in `use cache` functions, and a denial of service through Server Actions. Crowi's own code uses neither `use cache` nor Server Actions.
- dbebd0a: Cancelling the OAuth consent screen no longer redirects to an unregistered redirect URI; the server now validates the redirect URI and builds the access_denied redirect, and the screen shows an error instead of navigating when the request is invalid.
- 4506c88: OAuth refresh tokens are now grouped by an immutable per-sign-in family id. Revoking an authorized app (or reuse detection) revokes every refresh token of that sign-in at once, including tokens that fell out of the rotation chain and tokens created by a refresh still in flight, without walking the rotation history. The authorized-apps list also gets a dedicated index. An already-issued access token stays valid until it expires (one hour by default).
  
  Upgrade note: on boot, every existing refresh token without a family id is revoked, so existing OAuth clients such as the CLI must sign in once again after upgrading. Stop all old replicas before starting the new version.
- Updated dependencies [dbebd0a]
  - @crowi/api-contract@2.0.0-alpha.27

## 2.0.0-alpha.26

### Patch Changes

- 2132468: The frame drawn around the page after moving to another page and pressing a key (such as Page Down) is now a faint line around the whole content area instead of a strong ring that cut across the article, which sat off to one side on wide screens with the table of contents shown.
- 9ff626b: On the top page, clicking the sidebar's top link or the site logo refreshes the page list in place, so pages created since the visit appear without reloading the browser. A faint reload icon on hover hints at it.
- Updated dependencies [1773ab0]
  - @crowi/api-contract@2.0.0-alpha.26

## 2.0.0-alpha.25

### Minor Changes

- 2f353d3: Administrators can now switch HTML sanitization for Markdown from the Security admin page (on by default): turning it off allows decorative style/class, passive layout elements and external HTTPS iframes in page bodies and the edit preview from the next time a page is opened, without modifying stored bodies. Even when off, author CSS background images (URL and other resource references) and CSS variables stay unavailable, and a style whose parsing does not match or that repeats a declaration is dropped as a whole attribute. External HTTPS iframes receive a fixed permission grant and only an initial Web, API or artifact origin is excluded, while ordinary Web pages can no longer be framed under either setting (the artifact relay document is the only exception). The Security settings API now also accepts partial updates, saving only the fields that are sent.

### Patch Changes

- 52a2d23: The web app now always renders page, history and preview HTML through a strict allow-list sanitizer, so arbitrary HTML and CSS written in a page body (scripts, event handlers, `style`, custom `class`, unknown attributes) no longer take effect, while generated output such as code highlighting, math, diagrams, link cards and URL expansion keeps its current look, and the stored page body is never changed. The renderer stamps generated HTML with an origin mark and its pipeline version moves to 2.0.0, so existing pages are recomputed on read. Markdown and HTML links with `javascript:`, `vbscript:` or `data:` URLs lose their href and show their label as plain text while ordinary links such as `tel:`, `file://` and `slack://` are kept, and images with a non-raster `data:` URL (such as SVG) or a disallowed scheme are shown as their alt text. `@crowi/api-contract` gains the shared `html-sanitizer` subpath.
- f8fc038: Page list rows (page lists, bookmarks, profile pages, search results and recently viewed pages) no longer load or return the latest revision's body, rendered AST and metadata, which makes long lists lighter and faster. The revision object is still present on each row with its id, path, author and content type; fetch the page itself to read its body. The portal page shown above a list is unchanged, and `crowi recent --json` and `{{revision.body}}` templates no longer include the body.
- 210cdfa: The rename dialog no longer undoes a select-all made in the new-path field right after it opens. Selecting everything with Ctrl/Cmd+A and typing or pasting a path within the first moments used to snap the selection back to the page name, so the new path landed after the old parent path (`/a/b//a/b-new`) and the server refused it; only the select-all the dialog's own focus handling performs when focus returns to the field is narrowed to the page name now.
- 977a122: Pages no longer keep re-requesting the history, search and notifications views in the background while they stay open. A link into one of those views, such as the "updated N ago" link in a page or portal header, made the browser fetch it hundreds of times a second until the tab was closed.
- Updated dependencies [2f353d3]
- Updated dependencies [52a2d23]
- Updated dependencies [f8fc038]
  - @crowi/api-contract@2.0.0-alpha.25

## 2.0.0-alpha.24

### Patch Changes

- 24e3fcf: Artifact authors now get the link rules before they write and a fixed correction message when a save is refused. The MCP write tools describe the allowed link forms, the query and reserved-route bans, and the `%25` spelling for a literal percent sign, and a rejection carries an optional `diagnosticCode` that REST, MCP and the CLI show the same way. An absolute link to a reserved route is now refused at save time, which also applies when restoring an older revision that contains one; the web "restore this revision" action now shows the rejection reason together with how to fix the body through MCP or the CLI and save it with the current revision ID.
- 8e845a1: Artifact pages can no longer be edited by mistake as Markdown: the Web hides every body-edit entry for an artifact page and shows a notice that points to the CLI or MCP when its edit URL is opened directly, and the server now checks the current revision's type on every body save (including internal writers and the realtime collaboration save path) so an artifact body is only stored together with a validated HTML write, while CLI / MCP updates that omit the type, version restore, history, download, rename and permission changes keep working.
- 0978619: A fresh install no longer flips from Japanese to English with a page reload right after setup. Without a language cookie the web app now picks the language from the browser's Accept-Language header, and accounts created through the installer, self-registration, invitations and external sign-in start with that language instead of always English.
- 1636111: Update the dependency Next.js to 16.3.8, which fixes advisories in Next.js including Server-Side Request Forgery in image optimization and cache poisoning of SSG/ISR pages.
- 9b81e1d: GET /pages/list now returns a 500 internal error for every request shape when listing fails, instead of an empty list for requests without `path_prefix`. The rename dialog shows an error with a retry button, and blocks the move, when its subpage list cannot be loaded.
- Updated dependencies [24e3fcf]
- Updated dependencies [8e845a1]
- Updated dependencies [885d09f]
- Updated dependencies [0978619]
- Updated dependencies [9b81e1d]
  - @crowi/api-contract@2.0.0-alpha.24

## 2.0.0-alpha.23

### Minor Changes

- af3068c: Artifact pages can now link to other wiki pages with ordinary `a` / `area` links (absolute, relative to the artifact's own page, or with a `#fragment`): a normal click or Enter moves the wiki to the page in the same tab, cmd/ctrl-click and `target="_blank"` open a new tab, and the wiki only follows links to regular wiki pages while the reader is actually interacting with the artifact, asking for confirmation instead when the link was activated right after the page opened or after the reader acted on the page around the artifact.

### Patch Changes

- e0add21: In a maximized artifact, the sandboxed-content notice now sits below the artifact and scrolls into view instead of staying pinned to the bottom of the screen, where it took up a large share of a phone's height.
- 8e804d5: Update the dependency Next.js to 16.3.6, which fixes a remote code execution reported in `next/og`'s `ImageResponse`. Crowi does not use `next/og`, so its pages did not reach that code.
- Updated dependencies [af3068c]
  - @crowi/api-contract@2.0.0-alpha.23

## 2.0.0-alpha.22

### Minor Changes

- 0b2ea32: An HTML artifact page now grows to fit its content, so the page scrolls as one document instead of showing a second scrollbar inside the artifact's frame, and the page title carries an "Artifact" pill above it, like the one a portal carries in its header.

  To make the height measurable, the artifact delivery route (`GET /api/artifact/{pageId}/{revisionId}`) now appends one fixed script after the stored document that reports the document's height to the page, and its `Content-Security-Policy` always authorises that script by hash — so `script-src` is no longer `'none'` for an artifact without scripts of its own. The stored HTML is unchanged, and the download route still returns exactly what was stored. A document that sizes itself from the viewport (for example `min-height: 100vh` plus padding) stops growing the frame after one step and scrolls the remainder inside it; until the first report arrives, the frame keeps its previous fixed height.

- b687b99: An HTML artifact page can now be maximized to fill the browser window, for artifacts wider than the page column, and from there switched to full screen where the browser supports full screen for page elements (not on iPhone). The artifact keeps its state across both: its frame is restyled in place, never reloaded. Escape or the Restore button returns to the normal page; Escape works even while focus is inside the artifact, forwarded by the script artifact delivery appends, unless the artifact handles Escape itself. The sandboxed-content notice stays visible while maximized.

### Patch Changes

- 746d2c1: The App admin page's status card now shows the actual configured registration mode (Open / Restricted / Closed) instead of always displaying the literal string "open", and Restricted is now correctly described as requiring admin approval rather than being invitation-only, matching the Security admin page's labels and wording.
- e61d490: Fixed scroll sync between the editor and the preview on the edit page running away: scrolling down no longer keeps both panes scrolling far past where you stopped, and scrolling up in either pane is no longer pushed back down.
- ec48b94: Shorten the settings security tab label in Japanese and English to fit narrow screens and describe security and integration settings collectively.
- Updated dependencies [746d2c1]
- Updated dependencies [0b2ea32]
  - @crowi/api-contract@2.0.0-alpha.22

## 2.0.0-alpha.21

### Minor Changes

- 0a8bff6: Viewing an HTML artifact page (RFC-0020) now reads and operates like the rest of Crowi instead of standing out as a special case. The whole page column — title, page actions, body, comments, backlinks, and attachments — widens to use the space the table-of-contents rail would otherwise occupy, and the app header widens to match. The page menu drops "Copy markdown" and "Make this a portal" (neither means anything for HTML) and replaces "Download markdown" with "Download HTML", which always saves the file as a browser download rather than opening it; history, rename, delete, like, watch, share, and comments all still work exactly as they do on a Markdown page. Page lists, the sidebar tree, and search suggestions mark an artifact page with a small icon next to its title (not a status pill, since being an artifact is a permanent trait of the page, not a temporary state).

  Search treats an artifact page's HTML body as non-text: it is excluded from the search index on every backend (the built-in MongoDB search, Elasticsearch, and OpenSearch), so a keyword that only appears inside the markup will not match it, and a result row for it only ever shows a snippet when its path is the match. The page itself is still fully findable by its path and title.

- d0fef67: Viewing an HTML artifact page (RFC-0020) now runs its content instead of the endless "Rendering…" it showed before. Opening the page shows a brief "Preparing artifact..." spinner while it automatically mints a short-lived signed URL, then loads the content inside a sandboxed frame that cannot navigate to other sites, submit forms, or open popups, with a permanent notice next to the frame that it is sandboxed, agent-generated content and that anything typed into it may not stay private. Switching to a different revision from the page's history tears the frame down and runs the new revision automatically in turn. If preparing the frame fails, a notice explains why and offers to try again. On a server where artifact delivery isn't configured, the page explains that instead of running anything.

### Patch Changes

- 7f4b42c: Line the header up with the page content at every window width. Page and portal views used to run slightly wider than the header's logo and account menu (and than a folder listing without a portal); they now share the same column. Between 1280px and 1440px wide, where a page shows its table of contents beside the body, the header now spans the body and the table of contents instead of staying narrower in the middle.
- aeefbe4: Opening a URL that sends you on to another one no longer leaves a focus ring drawn around the whole page. This covers all three: a page's id URL (`/<page id>`), a path a page was renamed away from, and a link that arrived double-encoded and had to be recovered. Moving between pages with the keyboard still puts focus, and its ring, on the page content as before.
- 5e35855: The sidebar panel opened from the header on narrower windows now stays open while you move between pages with it, instead of closing after a page change; it still closes with its close button, Escape, or a click outside. The page tree also keeps showing while the next page's part of the tree loads, rather than briefly collapsing to a loading placeholder, both in that panel and in the sidebar on wide windows.
- 08c0b19: Keep a page that also has pages under it (e.g. `/team/docs` alongside `/team/docs/guide`) reachable from where you would look for it. The sidebar now lists it at the top of its folder whenever that folder is open, including while you are viewing one of the pages inside it (previously it disappeared as soon as you opened a child page). The folder's page list (`/team/docs/`) now shows it as the first row, next to the "this path has content" banner, instead of listing only the pages inside the folder.
- Updated dependencies [0a8bff6]
- Updated dependencies [0fef93e]
- Updated dependencies [bee7d66]
  - @crowi/api-contract@2.0.0-alpha.21

## 2.0.0-alpha.20

### Minor Changes

- 35e4640: Open the whole month in the page sidebar when you are inside a date hierarchy. Crowi's flow-note idiom (`<notebook>/YYYY/MM/DD/<title>`) leaves one or two pages under each day, so the sidebar used to show a column of bare day numbers and open only the day you were on — a shape that says nothing about what any other day holds. From a `YYYY/MM/` node and anywhere below it, every day of that month now lists the pages inside it, turning the rail into a readable month log; a year node still lists only its months, as before. The node you are on is scrolled into view when the opened month runs longer than the rail. `GET /pages/children` gains an optional `depth` (1-2, default 1) that widens the response to that many levels, returned as one flat list where each row carries its full path; the server already scanned the whole subtree, so a deeper request costs no extra query, and omitting `depth` returns exactly what it always did.
- 9b97b70: Bring the page sidebar back on viewports too narrow for the left rail. The rail needs room beside the centred column and hides below 1440px — most laptops — which previously left the nav links and the page hierarchy tree with no way back for the rest of the session. A panel icon now sits beside the site logo wherever the sidebar applies — hanging off to its left, leaving the logo where it was, on any viewport whose header has gutter to spare: pointing at the icon floats the same sidebar out over the content as a rounded, shadowed panel inset from the window edges, clicking pins it open, and it dismisses on Escape, on a click outside, on following a link, and on widening the window far enough for the rail to take over. Touch taps to open rather than opening on contact, and the panel carries its own close button since the icon sits underneath it on a phone. The compact header that takes over on scroll carries the same control, next to its scroll-to-top button — which now stays on screen on narrow viewports, where it used to sit just past the left edge.

### Patch Changes

- 39637a5: Give the page-history screen more room and make its diff readable on a phone. The card frame around the screen body is gone, so the revision table and the diff now use the full width the full-bleed layout already gave them; the table and the diff keep their own borders as the frames that delimit content. Below 768px the diff always renders unified — side-by-side columns are narrower than any markdown line at that width — and the split/unified control is hidden there instead of offering a mode that cannot be read. A wider viewport keeps the control and still defaults to split view.
- d707549: Open the right page when a shared link arrives percent-encoded twice. A page path may contain spaces, and Crowi's own links write a space as `+`; both `+` and `%20` read back as a space. But a link that passes through a tool which re-encodes an already-encoded URL arrives with its escapes escaped — `%2520` instead of `%20` — and one decode leaves the four literal characters `%20` sitting in the middle of the path. Crowi looked that up as a page name, found nothing, and offered to create an empty page while the real one sat a keystroke away. Now, once the literal path has missed, Crowi decodes once more and, if a page exists at the result, sends you there with the usual "redirected from" note, carrying any requested revision along. A page genuinely named with a `%` escape is unaffected: its own lookup succeeds first and the recovery never runs.
- 35aa704: Close 20 security advisories, including a critical one. Next.js moves to 16.3.3, which fixes unauthenticated remote code execution through the image optimization API when it handles AVIF files, and a second unauthenticated path that only affects Windows-hosted servers. Hono moves to 4.13.5 or later, nodemailer to 9.1.1, sharp to 0.35.4, and js-yaml to 4.3.2 on the 4.x line and 3.15.2 on the 3.x one. Three dependencies Crowi does not declare itself — svgo, baseline-browser-mapping and the 3.x js-yaml — are pinned to their patched versions, because no parent of theirs offers a version that already resolves there.
- 9f8f513: Keep the "Copy markdown" button on screen down to the same width as the rest of the reading shell. The right rail's breakpoint was tied to whether the page had a table of contents, so a page with few headings lost the whole column — copy button included — at 1440px, while a page with a TOC kept its column down to 1280px. Both now collapse at 1280px, and narrower viewports still reach the action through the page menu as before.
- Updated dependencies [35aa704]
- Updated dependencies [35e4640]
  - @crowi/api-contract@2.0.0-alpha.20

## 2.0.0-alpha.19

### Patch Changes

- @crowi/api-contract@2.0.0-alpha.19

## 2.0.0-alpha.18

### Patch Changes

- 955dbbf: Copy buttons (page markdown, code blocks, heading anchors, the restricted-share URL, and the MCP setup section) now report a failed copy instead of doing nothing. On a non-secure origin, where `navigator.clipboard` doesn't exist, the button explains that a secure connection (HTTPS) is required; any other clipboard failure shows a generic "couldn't copy" message without guessing at a cause. The page-markdown button's "Copied" state also no longer survives a page navigation — it now resets whenever the underlying page changes.
- 7353e03: Bump `lucide-react` to 1.x and move it into the pnpm workspace catalog so `@crowi/web` and `@crowi/site` always share one version. lucide 1.x dropped brand-logo icons; the GitHub mark on the public site's home page is now an inlined official GitHub SVG mark instead of lucide's `GithubIcon`. All other icons keep their existing names and only pick up 1.x's minor line-drawing refinements.
- e0dd589: Migrate the last 4 eslintrc-based configs (the repo root, `@crowi/api`, `@crowi/collab`, `@crowi/plugin-search-mongo`) to flat config (`eslint.config.mjs`), so every workspace in the repo now lints through the same config format that `@crowi/web` and `@crowi/site` already used. `eslint` itself moves into the pnpm catalog at `^9.39.5`, so all 7 linted workspaces share one version instead of the previous 8.57.1/9 split.

  This is dev tooling only — no runtime behavior, public type, or API shape changes. Every workspace's lint output was diffed line-by-line against the pre-migration baseline and came back identical (0 errors, same warnings, same files, same line numbers), including `@crowi/api`'s guard rules that block ad hoc test-file DB connections and direct Redis `.duplicate()` calls outside the one helper that installs an error listener first — those guards were restructured from 3 eslintrc override blocks down to 2 flat-config entries (flat config turned out to share eslintrc's "later config replaces, not merges, a repeated rule key" behavior, so the restructuring is a smaller version of the same workaround, not a different one) and their existing regression test (`packages/api/src/test/eslint-db-guard.test.ts`) still passes unmodified assertion-for-assertion, now driving the real flat config via ESLint's Node API with `cwd`-only discovery instead of the removed `useEslintrc` option.

  `eslint` stays on the 9.x series rather than moving to 10: `eslint-config-next` (used by `@crowi/web` and `@crowi/site`) pins `eslint-plugin-react`, whose latest release (7.37.5) calls two APIs ESLint 10 removed outright, so linting a `.tsx` file crashes rather than warns. There is currently no published `eslint-config-next` release that resolves this. Flat config is unaffected by that gap — ESLint 9 already reads it natively — so this migration removes eslintrc from the repo entirely without waiting on the upstream fix; bumping to ESLint 10 later is a single catalog version change once `eslint-plugin-react` supports it.

- a334308: Upgrade TypeScript 5.8 → 6.0 across the whole workspace catalog, plus the two tools whose own peer ranges gated it: `ts-jest` 29.3 → 29.4 (the current version still excluded TS 6) and `@typescript-eslint` 6.21 → 8.68 (moved into the catalog so all five workspaces that declare it directly stay in lockstep). `eslint` itself is untouched, jest stays on the same major, and TypeScript 7 (a native/Go rewrite still landing ecosystem-wide support) is out of scope — this bump is the sanctioned bridge release for that eventual move.

  Runtime behavior and every public type/API shape are unchanged; the generated `.d.ts` output was diffed against the pre-upgrade build across all 316 declaration files and the only differences found were union-member reordering (an internal declaration-emitter artifact, byte-identical content once sorted) with zero content changes.

  Two compiler-level fallouts were absorbed without weakening `strict` or any other type-safety setting:

  - TS 6 hard-errors on two now-deprecated `tsconfig` options that will disappear in TS 7 (`moduleResolution: "node"` and any `baseUrl`, the latter also implicitly injected by `tsup`'s own declaration bundler on every workspace that ships a `.d.ts`). The shared `tsconfig/base.json` now sets `ignoreDeprecations: "6.0"`, which is TypeScript's own documented bridge flag for this exact transitional release; actually migrating off these options is real resolution-strategy work that belongs with the eventual TS 7 move, not this version bump.
  - TS 6 stopped auto-including `@types/*` packages for workspaces using `moduleResolution: "bundler"` unless a tsconfig's `types` array names them explicitly. Several `library.json`-based packages picked up this newly-required `types: ["node"]` / `types: ["jest", "node"]`, matching the explicit-`types` convention several sibling packages (`svg-sanitize`, `admin-cli`, the search plugins, etc.) already used for the same reason.

  `@typescript-eslint` 8's `recommended` preset also added `no-require-imports` (superseding the deprecated `no-var-requires` most call sites already had a justified `eslint-disable` comment for) and tightened `no-empty-object-type` against empty `interface X extends Y {}` declarations. Every new diagnostic was resolved individually: existing suppression comments were extended to cover the new rule name, a handful of genuinely dead/redundant `require()` calls were deleted, two `require()` calls were converted to static imports, and three `Pick<...>`-only marker interfaces became plain type aliases (a mechanical, meaning-preserving rewrite, not a design change).

  `@crowi/web` and `@crowi/site` lint through `eslint-config-next`, which bundles its own `typescript-eslint` dependency rather than reading the workspace catalog. That bundled copy (8.53.0) declared `typescript: >=4.8.4 <6.0.0`, a TS6-excluding range. A `pnpm.overrides` entry (`"typescript-eslint@<8.68.0": "8.68.0"`) forces it to the same 8.68.0 already used directly by the five workspaces above, whose peer range (`>=4.8.4 <6.1.0`) accepts TS 6. No new lint errors surfaced in either workspace after the bump.

  One TS6-excluding tool remains in the graph with no available fix: `openapi-typescript` 7.13.0 (used only by `@crowi/api-contract`'s dev-time OpenAPI-types codegen script, `scripts/generate-openapi-types.ts`) declares `typescript: ^5.x`, and 7.13.0 is still the latest release. This surfaces only as a non-fatal `pnpm install` peer-dependency warning — pnpm does not fail installs on unmet peers by default, and the tool isn't part of `type-check` / `build` / `test` / `lint`. It was verified functionally: `pnpm --filter @crowi/api-contract generate` runs clean under TS 6, and `pnpm check:openapi` confirms the regenerated artifacts are byte-identical to the committed ones. Revisit once openapi-typescript ships a TS6-compatible release.

- Updated dependencies [a334308]
  - @crowi/api-contract@2.0.0-alpha.18

## 2.0.0-alpha.17

### Minor Changes

- 33cb08f: Add self-service OAuth session management under Settings > Security. Users can now see a list of the OAuth refresh-token rotation-chain tips issued to apps they've authorized (client name, granted scopes, when authorized, when last refreshed, and when it expires) and revoke any of them individually. Revoking stops future token refreshes reachable from that row, but an already-issued access token remains usable until it naturally expires (up to 1 hour by default) — there is no immediate-revocation mechanism for access tokens. The new `GET /me/oauth-sessions` and `DELETE /me/oauth-sessions/{id}` endpoints never expose the underlying token or its hash, and never include the browser's own web login session in the list.
- A page's history now shows what happened to the page itself, not just its content. Renames, visibility changes, moves to the trash, restores and draft publishes appear as their own rows — who did it and when — interleaved with the content revisions in the order they happened, on one timeline (RFC-0021). Each row carries the concrete detail behind it: a rename names the old and new paths and whether a redirect was left behind, a visibility change names both sharing levels, and trash and restore rows name the path the page left or returned to. Comparing revisions works as before — only content rows are selectable, and the default comparison still opens on the most recent change. A new `GET /pages/{pageId}/history` endpoint backs the screen, paginated by an opaque cursor and readable by anyone who can read the page. Pages whose history predates this release keep showing their revisions, simply without a position in the metadata ordering, and users who have since been deleted or suspended appear as an unknown user rather than by name.

  **Clients other than the built-in UI must be updated before upgrading.** `POST /pages/rename`, `POST /pages/rename-subtree`, the soft-delete branch of `DELETE /pages`, and `POST /pages/revert` now require an `Idempotency-Key` header. Each of those runs as a durable operation: a repeated delivery of the same request returns the current page with `Idempotency-Replayed: true` instead of moving anything twice, and the same key sent with a different destination is refused with 409 `IDEMPOTENCY_KEY_CONFLICT`. Hard delete and internal callers such as user-page activation are unchanged and record nothing.

  **Replace every api replica at once when upgrading to this version rather than rolling them.** While a page is between the two writes of a move it is briefly excluded from reads, listings and search rather than being served under an ambiguous path, and a replica running an older version does not recognise that state — it can start a second move on top of one already underway, leaving both unfinished. A single-instance deployment satisfies this automatically. A move interrupted by a crash leaves the page in that recoverable state, and `crowi-admin page-history repair --transitions` settles it or reports it with the operation, page and path so an operator can act; it never rewrites a page whose state it cannot classify.

  Hard-deleting a page or cancelling a draft purges that page's history events, so a deleted page's history never outlives it. Page creation and draft cancellation deliberately record nothing. Page content, search indexing, backlinks, notifications and live-collaboration updates are unaffected.

- c810729: Saving local storage, AWS S3, or Elasticsearch configuration from `/admin/plugins` now runs a non-blocking connectivity/permission check right after the existing save and hot-reload finish. Local and S3 do a real `put` / `get` / `delete` round trip under a reserved key namespace, entirely separate from uploaded attachments; Elasticsearch calls the cluster's `info` API once. The admin UI shows the outcome next to the existing save toast — "saved, but verification failed" with one of a small set of fixed reasons (unreachable, authentication failed, not found, write denied, unknown) — without ever undoing the save; a failed check is informational only.

  The check always reflects just the api instance that answered the save request, never a cluster-wide result, and every form control (including the linked-identities confirmation dialog) is disabled while a save is in flight so edits can't race the response.

  Plugin authors can opt into the same mechanism via the new optional `CrowiPlugin.verifyConfig` hook in `@crowi/plugin-api`, documented in that package's README.

### Patch Changes

- 09e0294: The admin user list now marks a federated identity with the provider's own brand mark (the Google "G" for a Google identity) instead of a generic link icon, so an admin can see which service a user is connected to without opening the row menu. A user with several linked providers gets one mark each, and a provider Crowi ships no mark for keeps the link icon — the marks are the same inline SVGs the sign-in screen draws, so no third-party host is contacted to render the page.
- 09e0294: Reading a page now offers a "Copy markdown" button pinned under the table of contents, so handing a whole page to an AI assistant no longer costs a trip through the page actions menu. The button copies the same markdown source as the existing menu item (which stays where it is) and confirms on itself rather than through a toast; it appears on portals too, and is absent for a page with an empty body. Viewports too narrow for the TOC rail keep reaching the action through the actions menu.
- Updated dependencies [c3329f5]
- Updated dependencies [5270087]
- Updated dependencies [33cb08f]
- Updated dependencies
- Updated dependencies [c810729]
  - @crowi/api-contract@2.0.0-alpha.17

## 2.0.0-alpha.16

### Major Changes

- 9a288e3: Linking a federated identity (Google, or any other configured provider — RFC-0014) from `/me` is rebuilt as three authenticated steps instead of one unauthenticated top-level redirect. Pressing "link" on an unlinked provider now sends an authenticated request that mints the identity-provider authorization URL, then the browser navigates there directly; returning from the provider shows a one-time confirmation on the Security tab ("Link the Google account `xxx@example.com`?", or just the provider name when the provider doesn't return a displayable email) that the user must explicitly confirm before the identity is attached — closing the dialog or navigating away links nothing. The previous flow was unauthenticated at the point the identity provider redirected back, which meant a copied authorization link could be used by anyone to attach an identity provider account they controlled to whichever Crowi account had started that link — a permanent backdoor into that account for whoever opened the copied link. The new flow authenticates both the start and the final confirmation, binds the target account to the server-resolved session at start time (never to anything the callback carries), and re-validates that the account is still active with an unchanged authentication state immediately before attaching the identity.

  **Breaking**: the `POST /api/auth/providers/:name/link-grants` endpoint and the `link`/`link_grant` query parameters on `GET /api/auth/providers/:name/start` are removed; a request using either now fails instead of degrading to a plain sign-in. Normal federated sign-in, unlinking, and `GET /api/auth/providers/identities` are unchanged.

  **Operator note**: because this release replaces the shared OAuth state cookie's linking payload with a flow-specific one, deployments running more than one API replica must drain and replace all replicas at the same time for this release — a one-at-a-time rolling update is not supported, since an old replica can still read (and delete before validating) the new cookie format during the overlap window, which would also break unrelated in-flight sign-ins on that replica. Single-instance deployments satisfy this automatically. Multi-instance deployments must also have `REDIS_URL` configured so the confirmation code is visible to whichever replica handles the follow-up confirmation request.

### Patch Changes

- 5cbbcb8: Add a "Download markdown" action to the page actions menu, right below "Copy markdown", so a page's current revision body can be saved as a `.md` file without going through the clipboard first. The filename is derived from the page's last path segment (Unicode preserved, filesystem-unsafe characters replaced with a hyphen, falling back to the page id when no usable segment exists); an empty body downloads nothing, matching the existing copy action's no-op behavior.
- Updated dependencies [9a288e3]
  - @crowi/api-contract@2.0.0-alpha.16

## 2.0.0-alpha.15

### Patch Changes

- c1cb3d5: Admins can now see which users have a linked federated identity (RFC-0014) and disconnect one from the user list — the users table shows a linked-account icon per row, and a new row action unlinks a provider. If the target user has no password, the admin unlink issues a random one and shows it once (mirroring the existing password-reset flow); an existing password is left untouched. An admin can never unlink their own identity from this screen, and unlinking is refused instance-wide while password sign-in is disabled, since either would strand the account. The unlink removes the same registration-journal row the self-service unlink already cleans up, so the disconnected provider account cannot walk straight back into the account through the sign-in screen.

  An account with a linked federated identity can no longer have its email address changed by an admin either: `PUT /admin/users/{id}/email` now refuses a different address with `409 EMAIL_LOCKED_BY_FEDERATED_IDENTITY`, the same way the self-service `PUT /me` already does. Unlinking the identity first is the only way to change it. The user-edit dialog no longer has an email field at all — `PATCH /admin/users/{id}` now updates only the display name, and email changes go exclusively through the dedicated "Change email" dialog, so there is exactly one email-writing path to lock.

- Updated dependencies [c1cb3d5]
  - @crowi/api-contract@2.0.0-alpha.15

## 2.0.0-alpha.14

### Minor Changes

- cb0608a: Render a document-leading YAML frontmatter block as a muted key/value table instead of letting it fall through as a broken horizontal rule and paragraph.

  Pages that start with a `---`-delimited frontmatter block (common when pasting a spec, RFC, or other document with metadata headers) used to render that block as a mangled paragraph, since the renderer had no concept of frontmatter at all. The pipeline now parses a document-leading `---` block, scans it line-by-line into an ordered list of key/value entries (never a full YAML parse, so there is no anchor/alias expansion attack surface), and displays it as a compact two-column table above the body. A frontmatter block that is empty renders nothing; one that is malformed, or exceeds a bounded size, is preserved verbatim as a fenced `yaml` code block so no content is ever lost. A `---` anywhere other than the very first line of the document is unaffected and still renders as an ordinary horizontal rule. Existing pages pick up the new rendering the next time they're viewed; an operator can also run `crowi-admin rebuild rendered-ast` to backfill the stored copy in bulk.

- e8d5fa5: Render GitHub Alerts markers (`> [!NOTE]`, `[!TIP]`, `[!IMPORTANT]`, `[!WARNING]`, `[!CAUTION]`) as titled callouts instead of a block quote with a stray `[!NOTE]` line in it.

  A block quote at the top level of a page whose first line is one of the five markers (upper, lower or mixed case) now renders as a callout with its own English title, icon and accent colour, in both the page view and the editor preview. The quote's contents are otherwise untouched — links, lists, code, images and nested quotes inside it render exactly as they do anywhere else. Anything that is not unambiguously a marker deliberately keeps today's rendering, marker text and all: an unknown token like `[!HINT]`, a marker sharing its line with body text, an escaped `\[!NOTE]`, a marker with no content under it, and a marker inside a list item or another quote. Existing pages pick up the new rendering the next time they're viewed: the renderer pipeline goes from 1.1.0 to 1.2.0, and a page whose stored render output is still 1.1.0 is recomputed while serving that read — nothing is written back to the database, so no save and no migration is needed for the callout to appear. An operator can still run `crowi-admin rebuild rendered-ast` to backfill the stored copies in bulk. During a rolling deployment, replicas still on the previous version keep serving the old rendering for the same page until they are all updated. Clients on the versioned AST contract (the iOS app) receive these quotes as ordinary block quotes with their literal `[!NOTE]` marker line and its line break still in place, so they keep rendering these pages as they do today and need no update.

- 5096980: Attachment uploads now share a single 50 MB size limit across the "Attach file" button, editor paste, and drag-and-drop — previously these disagreed (100 MB / 10 MB / 50 MB respectively), and the paste limit in particular did nothing to bound memory usage since the request body was already fully buffered before it was checked. Operators can lower the limit with the new `CROWI_UPLOAD_MAX_BYTES` environment variable (a value above 50 MB is clamped to 50 MB, since the limit is also the per-upload memory budget); see the environment variables table in the configuration docs. `GET /attachments/upload-policy` now reports this single limit as `maxBytes.attachment` (the separate `paste`/`dnd` figures are gone), and the editor upload request no longer sends an `intent` field — the web drag-and-drop handler now reads its size ceiling from this policy response instead of a hard-coded constant. If a reverse proxy sits in front of crowi and rejects an upload with its own (smaller) body-size limit before the request reaches the api, the web editor and the `crowi attach add` CLI command now recognize that the rejection didn't come from crowi itself and tell the user to check the proxy configuration instead of reporting crowi's own limit; the deployment docs gained a section on setting the proxy's body-size limit (nginx defaults to 1 MB) to a margin above crowi's own limit, since an exact match can still reject a request crowi would have accepted.

### Patch Changes

- 67ac9ee: Resolve every Radix primitive through the `radix-ui` meta package (upgraded to ^1.6.7) so the library is loaded exactly once. Two dialogs had already been patched individually for leaving the page unclickable after they closed; the actual cause was that `DismissableLayer` existed twice — once via `radix-ui`, once via a direct `@radix-ui/react-*` dependency — and each copy kept its own layer registry, so neither released the body `pointer-events` lock the other had taken. Any other overlay pair split across the two copies could have frozen the page the same way. An ESLint rule now rejects direct `@radix-ui/react-*` imports so the duplication cannot return, and an end-to-end test pins the menu-to-dialog handoff that was broken.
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

- 21044fc: Fix plugins disappearing from the admin sidebar. A plugin whose `adminPlacement.section` named a section the sidebar has no heading for — `auth` or `notification`, both of which the plugin contract allows — was dropped instead of placed, leaving its settings page reachable only by typing the URL. Auth-provider plugins hit this by default, since the section is inferred from `registerAuth`. Such entries now fall back to the general settings group. Google and Slack also get their real logos in the sidebar and, for Google, on the sign-in button, replacing the generic key and share glyphs.
- d3350be: Security fix: the `crowi.accessToken` mirror cookie — written so headerless `<img src="/api/attachments/...">` requests can authenticate without an `Authorization` header — is now scoped to `path=/api/attachments` instead of `path=/`. Previously the browser attached this cookie to every same-origin request (pages, admin, every other API route); now it is only sent to the three attachment-delivery routes it exists for.

  `storeTokens` and `clearTokens` also explicitly expire any pre-existing `path=/` cookie from a prior deploy, so upgrading clients don't retain a stray root-scoped copy of the token across login, silent refresh, or logout.

- 0b62bc0: An account with one or more linked federated identities (Google, or any other configured provider — RFC-0014) can no longer move its own email address through `PUT /me`. The address on a federated account was verified by the identity provider at sign-in; letting the holder of a stolen `profile:write` credential (a leaked personal access token or OAuth grant) redirect the confirmation link to an address they control would hand the account's recovery identifier away. A request that submits a different email now fails with `400 EMAIL_LOCKED_BY_FEDERATED_IDENTITY` and applies nothing from that request — name and language changes sent in the same request are not saved either, so the outcome is all-or-nothing. Resubmitting the current, unchanged address still saves name/language normally, and accounts with no linked identity are completely unaffected — the confirm-by-email flow behaves exactly as before.

  The profile response (`GET /me` and `PUT /me`) now carries a `federated` boolean. The Profile tab uses it to disable the email field and show a note pointing to the Security tab, where the linked account can be reviewed or unlinked; this is a UX aid only; the server-side rule above is what actually enforces the lock.

- Updated dependencies [9a06104]
- Updated dependencies [0b2656a]
- Updated dependencies [0b62bc0]
  - @crowi/api-contract@2.0.0-alpha.13

## 2.0.0-alpha.12

### Minor Changes

- 5d5fa9a: Close the auth cookie-fallback gap RFC-0019 §7.5 flagged and scope `/mcp` to Personal Access Tokens only, so a JSON-RPC API and non-attachment routes can no longer be reached with just an ambient browser cookie.

  BREAKING (`@crowi/api`): `createJwtAuth`'s cookie fallback (the `crowi.accessToken` cookie, previously accepted whenever the `Authorization` header was missing OR unparseable) is now header-only for every consumer except attachment delivery — admin, `/pages/*`, `/auth/me`, `/auth/logout`, the protected `/oauth/*` routes, `/search`, and every plugin route registered with the default `auth: 'user'` tier. A request that used to succeed via a stray or forged `crowi.accessToken` cookie with no (or a malformed) `Authorization` header now gets a `401 AUTHENTICATION_REQUIRED`; a normal browser session, which always sends the header from `localStorage`, is unaffected.

  BREAKING (`@crowi/api`): the `crowi.accessToken` cookie fallback is now accepted ONLY on `GET`/`HEAD` for the three headerless attachment delivery routes — `/attachments/:id`, `/attachments/:id/original`, and `/attachments/by-key/*` (plus the `/files/:id` redirect target) — matching exactly the `<img src>` / direct-navigation shape the cookie exists for. Every other attachment route (upload, meta, delete, add) now requires the header.

  BREAKING (`@crowi/api`): `/mcp` is now Personal Access Token (PAT) only. A web-session Bearer token, the `crowi.accessToken` cookie, and an OAuth access token (`oauth_access`) are all rejected with a JSON-RPC `401` — MCP previously rode the same shared auth as the rest of the API and accepted any of those. This is a deliberate defense-in-depth narrowing ahead of RFC-0022's resource/audience-bound OAuth support; once that lands, a properly scoped `oauth_access` token will be accepted again.

  `@crowi/web`'s `apiFetch`, `useAddAttachment`, the editor's paste/drag-and-drop upload, and the admin plugin-action button no longer send a request with no `Authorization` header when the access token is missing — they recover it through the existing refresh flow first, and fail closed (the existing session-expired handling) instead of depending on the ambient cookie a normal page load already sends.

- c5f243a: Admins now see a non-blocking warning banner (on every wiki page and in `/admin/plugins`) when the currently selected storage or search driver is missing configuration it needs to actually work — such as the S3 bucket name, or the Elasticsearch/OpenSearch cluster URL — so misconfiguration is caught before it causes an upload or search failure instead of only surfacing as a 500 later.

  - New `CrowiPlugin.readiness` SDK declaration lets a plugin state which of its own config fields must be set once a specific driver is selected; `@crowi/plugin-storage-aws-s3` (`bucket`), `@crowi/plugin-search-elasticsearch`, and `@crowi/plugin-search-opensearch` (`url`) declare it.
  - New admin-only `GET /admin/plugins/readiness` endpoint reports only the plugin name, its admin placement, and the unset field names — never the actual config value, URL, or any secret.
  - The wiki header and the `/admin/plugins` list link straight to the affected plugin's config screen; saving the missing field clears the warning on the next refetch.
  - Non-admins never see the banner and never trigger the readiness request.

### Patch Changes

- df8fbea: Fix the admin user list becoming unclickable after closing a dialog opened from a row's action menu — resetting a password, editing a user, or changing an email address left the whole page unresponsive behind an invisible overlay, with a reload the only way out.
- Updated dependencies [d4342cd]
- Updated dependencies [c5f243a]
- Updated dependencies [8b42663]
- Updated dependencies [f6a3ffe]
  - @crowi/api-contract@2.0.0-alpha.12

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

- 5d9c379: The "New page" button on the drafts page now opens the shared create-page modal instead of expanding a bare path field. The modal completes the path against existing pages as you type, which the plain input could not do, so the two entry points no longer offer different levels of help for the same task.
- 5ee250d: Enlarging a diagram (PlantUML, Mermaid) now scales it up to fill the lightbox instead of showing the same-sized picture in a wider box. Diagrams larger than the lightbox still open at full size and scroll, so wide sequence diagrams stay readable.
- Updated dependencies [ce69b4a]
- Updated dependencies [4736e06]
- Updated dependencies [7a7394f]
  - @crowi/api-contract@2.0.0-alpha.11

## 2.0.0-alpha.10

### Minor Changes

- ec999f5: Add an MCP setup guide to the user settings page, and rename the tab that holds it from "Security" to "Password / API tokens / MCP" so its contents are discoverable from the tab strip.

  The new "MCP setup" card sits between the password form and the personal access tokens list, mirroring the order a user actually follows: issue a PAT (noting that a write scope is what lets the AI create and edit pages), then register the server. It shows the instance's own `/api/v2/mcp` endpoint (resolved from `NEXT_PUBLIC_API_URL` or the browser origin, so it is correct for both same-origin and split-host deployments) and copy-pasteable registration snippets for both Claude Code (`claude mcp add --transport http …`) and the Codex CLI (`codex mcp add … --bearer-token-env-var`, plus the equivalent `~/.codex/config.toml` block), each with its own verification step and a link to the MCP operations documentation.

- c771334: Rework live presence on narrow screens into a dedicated card, and stop treating a brief reconnect as "presence is gone".

  Below 768px, "who is viewing this page right now" used to be a `[👁 N]` chip above the title — which sat awkwardly close to the historical `[👁 N] Seen` chip below the title, two different facts wearing the same icon and number. It is now a dedicated card placed directly under the statistics chips, so the mobile header reads title → author/updated → statistics → live presence → body. The card shows up to three overlapping avatars plus `+N`, a plain-language count that includes you ("5 viewing now" / 「5 人が現在閲覧中」), and a connection indicator that is readable from its text rather than colour alone. The whole card is one tap target opening the same viewer sheet as before, and the 60px compact header keeps a short `Live · N` trigger. Wide-viewport headers are unchanged.

  The card also collapses away entirely when you are the only person present and expands smoothly when someone joins, compensating your scroll position so the body text never jumps while you are reading. On the connection side, the client now distinguishes an automatic reconnect that is still being retried from a connection that has terminally failed: during a retry the card stays put in a neutral "Reconnecting…" state showing the viewers it last knew about, instead of vanishing on every momentary network blip, and the green `Live` indicator only appears once viewer updates have actually arrived on the current connection.

### Patch Changes

- 0af3af0: Fixed the trash page list (`/trash/...`) double-decoding legacy `+`-joined path segments, which could mangle deleted pages whose name used the `+`-as-space URL convention.
- 8a5433c: Fix four presence (live "who's viewing this page") consistency bugs.

  Viewer membership is now refcounted per WebSocket connection instead of per user, so closing one tab of a multi-tab/multi-replica session no longer makes the user vanish from the viewer list while a sibling tab is still open — only the last connection leaving actually removes them. Viewer-list broadcasts now carry a monotonically increasing per-page generation number (a backward-compatible additive field on the `viewers` WebSocket message) so an old, out-of-order snapshot can never overwrite a newer one on the client. Navigating between pages no longer flashes the previous page's viewer list (including their identities) on the next page's first render. Finally, when the server fails to register a viewer (e.g. a transient Redis error) it now closes the WebSocket so the client's existing reconnect logic recovers, instead of leaving the connection open with a permanently stale viewer list.

- Updated dependencies [8a5433c]
  - @crowi/api-contract@2.0.0-alpha.10

## 2.0.0-alpha.9

### Patch Changes

- b4a6d8e: Fix Mermaid diagrams rendering as invisible (0×0) on both the saved page view and the live editor preview.

  Three independent root causes, all fixed:

  - Mermaid's generated SVG declares `width="100%"` with no absolute height (only a `viewBox`), giving the base64-embedded `<img>` no resolvable intrinsic size once placed inside the diagram wrapper's `inline-block` element (whose own width is itself `auto`, sized from its content) — the two collapsed to 0×0. The renderer now derives `width`/`height` attributes from the sanitized SVG's own `viewBox` and adds them to the emitted `<img>` tag.
  - The page view and editor preview's `img:` markdown component overrides were both dropping any `width`/`height` a renderer plugin declared instead of forwarding them to the rendered `<img>` element, silently discarding the fix above.
  - Gantt charts specifically rendered with a corrupted, negative-width layout (not just invisible) — traced to Mermaid's Gantt renderer falling back to a 0px layout width because jsdom's `offsetWidth` (used by this plugin's isolated render-worker) always returns `0` rather than `undefined`, so Mermaid's own `undefined`-only fallback never activated. The render worker now sets Mermaid's `gantt.useWidth` config explicitly to sidestep that measurement entirely.

  Existing pages with a Mermaid diagram saved before this fix keep serving their previously-rendered (invisible) markup until next edited and saved — this matches how this renderer's cache versioning has always behaved for schema changes.

  - @crowi/api-contract@2.0.0-alpha.9

## 2.0.0-alpha.8

### Minor Changes

- 708c0d5: Add `@[card](url)` link-card embeds with editor affordance.

  New core `@[card](url)` embed tag (`registry.addEmbedTag(name, renderer)` embed-tag registration seam, RFC-0002; a later release folded the original `@crowi/plugin-renderer-link-card` plugin implementation directly into `@crowi/api` as a core-reserved embed tag and removed the plugin package, see the emoji/link-card core-absorption changeset). Writing `@[card](url)` fetches the target page's OGP meta tags (`og:title` / `og:description` / `og:image` / `og:site_name`) and renders a title / description / domain / image preview card. A page with no `og:image` renders as a text-only card; a fetch failure (timeout, non-2xx, blocked, bad scheme, oversized response) degrades to the unified fallback card (see the emoji/link-card core-absorption changeset) — a plain link to the original URL, with no OGP fields and no error-red styling. The fetch is SSRF-guarded (rejects private / loopback / link-local / unique-local / metadata addresses, whether specified directly, via DNS resolution, or via a redirect target — each of up to 3 manual redirect hops is re-validated), time-capped at 5s, size-capped at 512KB, and concurrency-capped at 5 simultaneous fetches. `og:image` is always linked directly to the source site (no proxying or caching).

  The web editor gains a hover/focus affordance that converts a bare `http(s)://` URL to `@[card](url)` and back, leaving an already-labelled `[label](url)` link untouched.

- d680c0c: Add server-side Mermaid diagram rendering (RFC-0002 Phase 6.1).

  New `@crowi/plugin-renderer-mermaid` plugin: ` ```mermaid ` fenced code blocks are rendered entirely server-side in an isolated, network-denied child process (no client-side Mermaid JS ever ships to the browser) and embedded as a sanitized, base64-encoded SVG `<img>`. Supports flowchart, sequence, class, state, ER, journey, pie, and git-graph diagrams, with a shared, independently-tested DOM-based SVG sanitizer (new, private `@crowi/svg-sanitize` package) that also replaces `@crowi/plugin-renderer-plantuml`'s previous regex-only sanitizer. No operator configuration is required, and existing pages keep rendering their `mermaid` fences as plain code blocks until the author explicitly re-saves them.

  The editor's live preview now renders Mermaid diagrams as you type, not just after saving: a new `previewPolicy` opt-in on `CodeBlockRenderer` lets a renderer participate in non-persistent preview rendering (page-less, no cache writes), gated by the same per-user admission-control concurrency limits and priority scheduling used for saved-page rendering, plus a per-user rate limit on the preview endpoint and proper request cancellation when a newer keystroke supersedes an in-flight preview.

  The page-view diagram wrapper (click-to-enlarge, cap-to-width, dark-mode-neutral surface) is generalized from PlantUML-only to any diagram renderer, so Mermaid diagrams get the same affordance PlantUML diagrams already had.

- a32204f: Absorb the emoji shortcode transform and the `@[card](url)` link-card embed directly into `@crowi/api` core — both are now always-on Markdown features and no longer need to be installed as separate renderer plugins. The `@crowi/plugin-renderer-emoji` and `@crowi/plugin-renderer-link-card` packages have been removed from the workspace entirely; they are no longer published.

  Link-card OGP fetching is controlled by a new admin Security setting, "Allow link cards for external URLs" (default ON, matching the previous plugin-installed behaviour and GitHub/Slack/Notion-style link unfurling). Disabling it stops all new outbound OGP requests immediately — including bypassing the render cache entirely, so a card fetched while enabled is never served stale after a disable, and a disable never leaves a cached fallback behind after a re-enable — and every render that cannot show a real preview (a disabled toggle, a fetch failure, a blocked/air-gapped host) now shows the exact same non-error-styled fallback card (a plain link to the original URL) instead of the old dedicated error-card variant.

  Operators upgrading with `@crowi/plugin-renderer-emoji` or `@crowi/plugin-renderer-link-card` still listed in `crowi.config.json` (or their npm packages still listed as a runner dependency) see a one-time boot warning instead of a hard failure — remove the two entries (and the matching `dependencies`) once convenient; they no longer do anything, and the packages no longer exist to install.

  `@crowi/plugin-api`'s `EmbedRenderer` gains an optional `shouldBypassCache(input)` hook — a renderer whose output depends on a runtime policy toggle (like link-card's) can use it to skip the render cache entirely for a given dispatch instead of only checking the toggle inside `render()`, which would otherwise let a stale cache hit serve pre-toggle output.

- 3b27a67: Add a "Subpages" tab to the user page.

  `/user/<username>` now has a third footer tab, "Subpages", listing every page that actually exists under `/user/<username>/` (recursively, across all depths), regardless of who created it — distinct from the existing "Pages" tab, which lists pages this user created regardless of path. The preview shows up to 10 rows plus the total count, with a "View all" link to `/user/<username>/pages` for the full, paginated listing (30 per page). Visibility follows the same grant/status rules as every other page listing.

  Also hardens draft creation (`POST /pages/drafts`): if the seed revision fails to save after the draft `Page` document was created, the orphaned `Page` is now compensating-deleted so it can no longer resurface as a permanently broken row in listings such as the new Subpages tab.

### Patch Changes

- 284bb9a: Keep preview content visible near the end of documents when editor and preview line heights differ.
- 5ff7a04: Fold unchanged lines by default in the page history revision diff, GitHub-style: only the changed lines (with 3 lines of surrounding context) render, and unchanged regions collapse behind a click-to-expand indicator. A new toggle next to the existing split/unified view button switches to showing every line, including unchanged context, and back. Comparing two identical revisions now shows a plain "no changes" message instead of a diff container.
- a775598: Fix the editor image display-attribute affordance showing two stacked panels over the same image. When the caret sat inside an image's Markdown while the mouse also hovered it (e.g. right after clicking the markup to edit it), the hover trigger and the cursor trigger each rendered their own identical panel. The hover trigger now yields to the (stable) cursor trigger on the same image span, and if a hover panel is already open when the caret enters that span it closes so only one panel remains. A hover panel for a different image is left untouched.
- 91537b4: Editor image display-attribute affordance: the `align` / `float` controls now show icons instead of the text labels `align: left` … `float: right`. The `align` icons depict where the image box sits within the frame; the `float` icons depict an image box with text wrapping around it, so the effect is recognisable at a glance. The former text label is preserved as each button's hover tooltip and accessible name (`aria-label`), and the selected-state highlight is unchanged. Separately, floated images now always clear at the next section heading (`#`–`######`) in both page view and the editor preview, so a heading no longer wraps alongside a preceding floated image.
- a207caa: Fix the mobile page-actions menu's share item, which was mislabeled "Title + URL" while silently copying just the bare URL with no confirmation or way to grab the title/Markdown variants.

  It's now labeled "Copy URL" and opens the same share panel as the desktop link-share popover in a modal: the id URL is still auto-copied the instant it opens (with the "URL Copied!" confirmation), and the panel also offers "Title + URL" and Markdown rows with their own copy buttons — matching the desktop experience exactly, since both surfaces now share one panel component.

- c447269: Bump `next` 16.2.6 → 16.2.11 to clear 9 Dependabot security advisories
  (alerts #638-#664, 3 manifest locations × 9 advisories: `packages/web/package.json`,
  `apps/crowi-site/package.json`, `pnpm-lock.yaml`), all patched in 16.2.11 per
  GitHub's advisory data (vulnerable range `>=16.0.0, <16.2.11` for each):

  - Denial of Service in App Router using Server Actions
  - Middleware / Proxy bypass in App Router applications using Turbopack and single locale
  - Unauthenticated disclosure of internal Server Function endpoints
  - Denial of Service in the Image Optimization API using SVGs
  - Server-Side Request Forgery in rewrites via attacker-controlled destination hostname
  - Unbounded Server Action payload in Edge runtime
  - Cache confusion of response bodies for requests with bodies containing invalid UTF-8 byte sequences
  - Cache confusion of response bodies for requests with bodies
  - Server-Side Request Forgery in Server Actions on custom servers

  Direct dependency bump in both consumers (`@crowi/web`, `@crowi/site`), no
  override needed. No code changes required; type-check/test/build green for
  both packages.

- b953a17: Fixed `GET /.well-known/oauth-authorization-server` returning a 500 in self-hosted production. `next.config.ts`'s `rewrites()` used to proxy that path to an absolute API URL that gets frozen into `routes-manifest.json` at `next build` time for `output: 'standalone'` builds; since the Docker image never sets that build-time URL, it always baked in the dev fallback (`http://localhost:4301`), and nothing listens on that port inside the production web container. `next.config.ts` is now exported as a phase-gated function so this rewrite is only included for `next dev` (where the destination is evaluated fresh from the environment each time the dev server starts, so it always stays correct); production builds no longer carry it at all, so web never attempts to proxy this path itself.
- 1a4d883: Stop the presence WebSocket from reconnecting every ~4.5 minutes. The presence token is a handshake-only credential — the server never re-verifies it once a connection is established — so the old proactive `refetchInterval` that re-minted it before every expiry only tore the live socket down and re-broadcast the viewer list to every viewer of the page, for no auth benefit. The token query now holds a single token for the connection's whole life (matching the collab editor's token hook), and recovery from a genuinely expired token (a 4401 close) goes through an explicit token invalidate with capped exponential backoff instead of the removed timer.
- 785f0bd: Improve link-card editing with a single conversion action near the active editor position and a clear, static preview card before metadata is fetched on save.
- 7819e03: The editor/preview scroll sync now uses a "sliding reference" alignment instead of always pinning the matched line at the viewport top. As you scroll toward the end of the document (the common state while appending text), the alignment point slides down toward the viewport bottom, so the freshly-rendered end of a taller preview stays visible instead of being pushed off-screen. Scrolling to the very top still aligns both panes' tops exactly as before, and the transition in between is continuous — no sudden jump at any point while scrolling either pane.
- b6feef8: Fix editor↔preview scroll sync jumping backwards and then snapping at the end of a document. Source-line anchors are only injected on top-level block starts, so every line after the last anchor (a trailing list's remaining items, a trailing paragraph's continuation lines, and the editor's bottom padding) collapsed onto that anchor's position. The sliding-reference alignment then moved the preview UP as the editor scrolled DOWN, and the endpoint pin closed the accumulated gap as one visible jump. The line-to-position mapping now extends to the true document edges, so the preview tracks the editor monotonically and reaches the bottom continuously.
- Updated dependencies [d9eb1c0]
- Updated dependencies [a899fdd]
- Updated dependencies [f1bcd2b]
- Updated dependencies [29b3679]
- Updated dependencies [a32204f]
- Updated dependencies [b0e2c76]
- Updated dependencies [3b27a67]
  - @crowi/api-contract@2.0.0-alpha.8

## 2.0.0-alpha.7

### Minor Changes

- 1625e85: Markdown images now support a Pandoc-style attribute block right after the image: `![alt](url){width=60% align=center}`. Supported keys are `width` / `height` (a number followed by `%` or `px`, within sane bounds) and `align` (`left`/`center`/`right`) / `float` (`left`/`right`, wins over `align` when both are set). A standalone image (nothing else in its paragraph) renders as a `<figure>` so `align`/`float` apply; an image followed by more text stays inline and only `width`/`height` apply. Any out-of-range or unrecognised value is simply dropped instead of breaking the page, and a plain `![alt](url)` with no attribute block renders exactly as before.

  The new server-side transform is bundled into the core renderer pipeline (`RENDERER_PIPELINE_VERSION` 0.7.0 → 0.8.0), and the web renderer re-validates every display attribute by value — not by trusting the `data-crowi-image-*` attribute names — so the same rules apply whether they came from the Markdown transform or were hand-written as raw HTML. The editor also gained a hover/focus tooltip on image spans for setting width/align/float without typing the `{...}` syntax by hand; it respects read-only mode (including the realtime-collab editor cap being reached mid-session). Uploading an attachment via paste/drag-and-drop/the insert button still emits a plain image with no attributes by default.

- fa5023f: `GRANT_RESTRICTED` ("Anyone with the link") pages now actually work like a link-share invite. Opening a restricted page's id URL (`/<page._id>`, and the revived legacy `/_r/<page._id>` short link) via `IdRedirector` adds the visitor to the page's `grantedUsers` on first visit, so a follow-up direct visit to the page's real path — or from the list/search — no longer 404s. Previously `GRANT_RESTRICTED` behaved like `GRANT_SPECIFIED` for anyone who hadn't already been added, silently breaking the promise made by the link-share popover. A permanent banner now appears at the top of a `GRANT_RESTRICTED` page (hidden for wip/deprecated/draft/stale-revision views, where the link wouldn't actually be claimable) that honestly states sharing the URL below invites the recipient as an editor, with a copy-to-clipboard control and no dismiss option.

  The grant-on-first-access write is confined to a new `POST /pages/link-access` endpoint called only by `IdRedirector`: it is web-session only (OAuth/PAT tokens are rejected before the per-user rate limiter counts them), rate-limited at 30 req/min/user, and atomic (a concurrent grant change or soft-delete can never be raced into an invite). `GET /pages?page_id=` and every other by-id caller (`/_edit`, `/_attachments`, comment/bookmark/watch helpers) are unchanged — visiting those does not grant access.

  Also fixes a search-index visibility gap surfaced while implementing this: search results could include stale hits for soft-deleted / redirect-stub pages, and the Elasticsearch/OpenSearch drivers now exclude `wip` / `deprecated` pages from the index (matching list visibility) instead of leaving them as permanent dead hits.

- 30bd5df: Add a fullscreen expand affordance for Markdown tables on the page view.

  Every table (GFM or raw HTML) now gets a small, always-present "Expand table" button in a toolbar row above it — low-opacity by default, full-opacity on hover/focus, and always full-opacity on touch (coarse-pointer) devices, since discoverability without hovering was the whole point on mobile. Clicking it opens the same table at near-fullscreen size in a Radix `Dialog`, with both horizontal and vertical scrolling, so wide or tall tables are far easier to read on small viewports. The table itself is mounted in exactly one place at a time (inline or in the dialog), so `id` attributes and `url(#id)` SVG references inside a table never collide or break. This is a page-view-only change — the editor preview's table rendering is untouched.

### Patch Changes

- 8631cc3: Enforce page permissions on `GET /backlinks`.

  The endpoint now grant-checks the target `page_id` before listing its backlinks, returning 404 (hiding existence) to callers who cannot read the page — previously any authenticated user could probe the existence and link graph of a private page by id. Each `fromPage` in the response is now also grant-checked individually and dropped if the caller cannot read it, the same way hidden-draft `fromPage`s already were. The route gains a `404` response in its contract.

- 484c4d7: Fix the CodeMirror markdown editor's list Tab/Shift-Tab indent width and Backspace behavior. Tab/Shift-Tab now indent or dedent a nested list item by exactly one nesting level (2 spaces for `- `, 3 for `1. `) regardless of how deeply the item is already nested — previously the indent width grew with the item's existing indentation, so nesting under a level-1 item added 4 spaces instead of 2. When marker kinds mix (an ordered parent with a bullet child, or an ordered list whose digit count changes, e.g. `10.` nesting `9.`), Tab/Shift-Tab now use the marker width of the item actually being nested under or dedented from, instead of the current item's own marker width, which previously produced malformed indentation or left a stray space on dedent. Backspace at a list item's content start (right after the marker) or at a blockquote's content start now always deletes exactly one character; it no longer intermittently strips the marker/quote or snaps the content to the parent's column depending on how the current indentation happened to parse. As a result, Enter's tight list continuation is now active in production (it was previously shadowed by an upstream binding), and pressing Enter mid-list in an ordered list correctly renumbers the following items instead of leaving a duplicate number.
- c863808: Page viewing now self-heals when the live push channel misses an update: a viewer's tab going hidden then visible again, the presence socket reconnecting after a sleep/network drop, and a 3-minute background timer all trigger a reconcile against the server's current head, catching up on any save that happened while disconnected — the previous push-only sync could permanently miss updates made while a tab was backgrounded. A save made from another tab or device by the viewer themself now also swaps in silently (no banner) instead of never appearing, and losing read access while viewing a page now switches the view to the access-denied state automatically instead of leaving the protected content on screen.
- ef8e05b: Fix Markdown tables collapsing into a one-character-per-line column on narrow (mobile) screens when a cell holds a long unbroken token such as a file path or identifier — the table now keeps its column structure and scrolls horizontally within its existing wrapper instead, matching GitHub / Claude Code table behaviour. The fix is scoped to table cells only (`th`/`td`); ordinary paragraph and list text keeps wrapping long tokens exactly as before, and it applies equally to GFM `|...|` tables and raw HTML `<table>` written directly in the page body.
- d697e26: Isolate a single plugin's boot-time failure so it no longer takes the whole server down with it.

  `PluginManager.bootstrap()`'s activation loop and `mountPluginRoutes`'s `registerRoutes` loop previously had no per-plugin try/catch, unlike the existing `runReconfigure`/`deactivate` lifecycle paths — a plugin that threw during `activate()` (a bad `registerStorage`, a failing `onInstall` migration, ...) or during `registerRoutes` (an exception while building its HTTP routes) took the entire boot down, leaving even the admin UI unreachable for disabling it. Both loops are now isolated per plugin: an `activate()` failure logs `[crowi:plugin:<name>] activation failed; plugin disabled: <message>`, excludes that plugin from `PluginManager.getLoadedPlugins()`/`getLoadedPlugin(name)`, and is recorded in the new `PluginManager.getFailedPlugins()`; a `registerRoutes` failure logs `[crowi:plugin:<name>] registerRoutes failed; this plugin's HTTP routes are not mounted: <message>` but leaves the plugin's driver registrations (and its `getLoadedPlugins()` membership) intact, since activation itself already succeeded. `GET /admin/plugins` now includes failed plugins with `status: 'failed'` and their error message (successful plugins get `status: 'active'`), and the admin plugin list shows an "Activation failed" badge for them. Deliberately out of scope for this change: rolling back a partially-completed `activate()` call's earlier `register*` calls, and a hard-fail path for plugins that provide an implicit-default driver (`storage.driver: 'local'` / `search.driver: 'mongo'`) — every plugin is isolated the same best-effort way for now.

- Updated dependencies [134de8b]
- Updated dependencies [8631cc3]
- Updated dependencies [8ff0e64]
- Updated dependencies [d697e26]
- Updated dependencies [fa5023f]
  - @crowi/api-contract@2.0.0-alpha.7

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

- 86a9fb0: Enforce page permissions on comment read and delete.

  `GET /api/v2/comments` now grant-checks the owning page (resolved from `page_id`, or from the revision's page for `revision_id`) before returning comment bodies, and returns 404 (hiding existence) to callers who cannot read the page. Previously any authenticated user could read the comments of any private page or revision by id. `DELETE /api/v2/comments` now also verifies the target comment actually belongs to the supplied `page_id`, so a user granted on one page can no longer delete a comment on a page they cannot access by passing a mismatched id. The comment list route gains a `404` response in its contract.

- 95f7862: Fix an unthrottled reconnect loop against `GET /notifications/token` that occurred whenever `WS_TOKEN_SECRET` was left unset (a supported single-instance configuration): the server now reuses one random fallback signing secret per process instead of minting a new one on every call, and the browser now applies capped exponential backoff to repeated invalid-token WebSocket closes as a defense-in-depth safeguard against the same failure mode in other configurations (e.g. a `WS_TOKEN_SECRET` mismatch across instances).
- Updated dependencies [86a9fb0]
- Updated dependencies [8533d15]
- Updated dependencies [715c25d]
  - @crowi/api-contract@2.0.0-alpha.6

## 2.0.0-alpha.5

### Patch Changes

- Version bump to stay in lockstep with the fixed `@crowi/api` / `@crowi/api-contract` group (no `@crowi/web` code change).

## 2.0.0-alpha.4

### Patch Changes

- c840f8b: Centralize the web client's auth state on a single React Query source so session changes propagate consistently across the whole UI.

  Logging out — or a session expiry / a logout in another tab — now wipes the entire client cache, so signing in as a different user afterwards never shows the previous user's pages, notifications, or other cached data. A logout in another tab also propagates to the current tab, which navigates to the login screen instead of staying on a stale authed view; re-logging in as a different account in another tab likewise swaps the current tab over to the new user.

  Re-authenticating inline in the editor (the session-expiry modal) now restores the signed-in user immediately instead of leaving the header empty, and if another tab logs out while the editor holds an unsaved buffer, the current tab opens the inline re-auth modal in place rather than redirecting and discarding the buffer. Authenticated reloads and transient server (5xx) blips at startup no longer flash the header into a "logged out" state.

## 2.0.0-alpha.2

### Minor Changes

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

- 7315b1a: PlantUML diagrams now stay within the article width instead of overflowing the
  column (and dragging the page wider than the viewport). Hovering a diagram
  reveals a `+` affordance, and clicking it opens a near-full-screen lightbox that
  shows the diagram at natural size with scroll/pan, so wide sequence diagrams
  stay readable. Applies on both the page view and the editor preview, for the SVG
  embed and the PNG fallback.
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

- 4c45f41: Fix the page becoming unclickable after closing a rename or delete dialog
  opened from an actions ("...") menu — on a page, and on items/folders in page
  lists. A modal Radix dropdown and a modal Radix dialog each toggle
  `pointer-events: none` on `<body>`; when the dialog opened as the menu closed,
  their add/remove races left the style stuck on `<body>`, blocking all clicks.
  Those menus are now non-modal, so only the dialog manages body pointer-events
  and it is cleaned up correctly on close.
- 7315b1a: Stop iOS Safari from zooming the viewport when focusing the page search box or
  the editor. A theme-level rule now enforces a 16px minimum font-size on all
  editable surfaces (inputs, textareas, selects, contenteditable, and the
  CodeMirror editor) on iOS only, so every current and future mobile screen is
  zoom-safe without per-component overrides. Non-iOS sizing is unchanged.
- b51b611: Fix the page-history list not refreshing after an edit or a revert. Revision
  creating mutations (page update, revert-to-revision) now invalidate the
  `['revisions']` query, so a newly-pushed revision shows up in `/_history`
  immediately instead of being hidden behind the 60s default React Query
  `staleTime` until a full browser reload.
- cd0d9f8: Fix portal edits not appearing after save. Saving a portal and returning to it
  kept showing the pre-edit body: the post-save cache invalidation refreshed the
  single-page detail query (`['page']`) but not the list/portal family
  (`['pages']`) that the portal view is rendered from. Both save paths (the
  realtime `crowi:save` flow and the HTTP `useUpdatePage` fallback) now share one
  `invalidatePageContentQueries` helper that refreshes the page detail, the
  list/portal + sidebar family, page history, and drafts together, so the
  invalidation set can no longer drift between them.
- 10faee9: Rename dialog: when it opens, pre-select just the page name (the last path
  segment) instead of placing the cursor at the end. You can immediately retype
  the leaf without disturbing the parent path — the same affordance as renaming a
  file in an editor. Parent folders and the trailing slash of folder paths stay
  unselected.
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

- 470269f: Make the web Docker image runtime-configurable so a single `crowi/crowi-web`
  image can target any api without a rebuild — for both same-origin and
  cross-origin topologies.

  **Same-origin (reverse-proxy, default):** the browser always talks to relative
  paths (`/api/v2`, `/files/...`) on its own origin, and the Next server's
  `rewrites()` proxy forwards them to the api at the runtime-injected
  `CROWI_API_URL` server env (read at boot, not baked into the client bundle).
  WebSocket endpoints (collab / presence / notifications) derive their URL from
  `window.location` by default, so realtime works same-origin with no build-time
  URL bake. The Dockerfile no longer accepts a `NEXT_PUBLIC_API_URL` build-arg.

  **Cross-origin (split web/api hosts):** `NEXT_PUBLIC_API_URL` /
  `NEXT_PUBLIC_COLLAB_URL` are now read at runtime via `next-runtime-env`
  (`<PublicEnvScript />` in the root layout injects the operator's start-time env;
  the client reads it instead of a build-time-inlined value). A single image can
  therefore be pointed at any api origin (HTTP + WS) just by setting those env
  vars at container start — no rebuild required. The api side needs `CLIENT_URL`
  set to the web origin for CORS (documented in the deployment topologies guide).

  `NEXT_PUBLIC_API_URL` is still honored as a dev / Vercel build-time fallback, so
  `pnpm dev` and Vercel deployments are unchanged. Env-unset deployments keep the
  previous same-origin behavior (relative paths + `window.location` WS).

### Patch Changes

- 0e51181: Fix the page breadcrumb overflowing the viewport on mobile. A deep page path
  previously ran off the right edge of narrow screens, leaving the trailing
  ancestors clipped and unclickable. The breadcrumb now collapses the middle
  ancestors behind a `…` dropdown below the `md` breakpoint — keeping Home, the
  first level, and the immediate parent on a single line, with the hidden levels
  still reachable from the dropdown. From `md` up the full trail keeps rendering
  inline, so desktop is unchanged.
- ea3f255: Always redirect to the installer when the instance is not yet installed. The
  `InstallerGate` previously rendered the requested page (login / register /
  wiki) while the install-status check was still loading and even while the
  redirect to `/installer` was in flight, so a fresh, not-yet-installed instance
  would briefly show a usable-looking login form. The gate now holds back the
  page behind a loading state until the status is known and only reveals
  `children` once the instance is confirmed installed (or the user is legitimately
  on `/installer`). A per-origin "installed" flag is cached so already-installed
  instances skip the gate on subsequent loads without an extra round-trip.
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

- Updated dependencies [0e9a07c]
  - @crowi/api-contract@2.0.0-alpha.1

## 2.0.0-alpha.0

### Minor Changes

- 7f77407: Restructure the admin sidebar into clearer sections. User management now sits
  directly under Settings, followed by a new "Shared services" position, then
  Storage / Mail / Notifications. Two new sections were added: "Search" (holds
  the search index page and search-backend plugins such as Elasticsearch) and
  "Renderers" (holds renderer plugins such as PlantUML). The Authentication entry
  moved into the Settings section (just under Security), and the Backlinks entry
  was removed from the admin UI (rebuilding backlinks is now an `crowi-admin` CLI
  operation). Plugins are auto-placed by their registered hook: `registerSearch`
  → Search, `registerRenderer` → Renderers.
- 22050f6: Profile picture upload now opens a crop dialog: you pick a square region (drag to reposition, slider to zoom), and only the cropped image — downscaled to 256×256 and re-encoded (WebP, PNG fallback) on the client — is uploaded. Previously the originally selected file was sent as-is, so a multi-megapixel phone photo would upload at full size. The API contract is unchanged (same multipart `file` field).
- c7443c4: Add a "Create page" modal to the header. Previously the only way to make a
  new page was to navigate to an unknown path by hand. The modal lets you
  build a `/`-rooted path with Tab-cycle completion against existing pages:
  Tab/Shift+Tab cycle through prefix-matching paths (shallowest first) and
  write the choice straight into the input, so you can keep typing to reach
  the path you want. Paths that already exist are flagged and can't be
  re-created; submitting opens the create-mode editor for the new path.

  Backed by a new `anchor=prefix` mode on `GET /pages/autocomplete` so the
  completion list only contains true prefixes of what the user has typed.

- 3147560: Redesigned `/me/creating-pages` (pages in progress) from its information architecture up. Drafts are unpublished triage targets — the layout now prioritises answering "is this still live work?" and "keep it or discard it?" at a glance, so the row structure and actions were rebuilt.

  - Two-line row layout: path (mono / link to the editor) on top, then created-at · last-edited-at. `updatedAt` was previously unused and is now surfaced, but is omitted right after creation (within 1 minute) where it would be redundant. `Page.updatedAt` is advanced by the Hocuspocus compaction store, so it keeps moving during Yjs editing.
  - Row-end actions are two icon-only ghost buttons (edit / cancel), cutting the row height down from the previous two labelled outline buttons.
  - The "start a new page" form changed from a heavy Card+Header+Description+Body structure to a lightweight inline panel toggled by a "+ New page" button in the header. This also removes the duplicated copy where the H1 subheading and the form description said the same thing twice.

  Body preview / character count was intentionally left out: a draft's body lives in the Hocuspocus Y.Doc / `Page.yjsState` as the source of truth, and `Page.revision.body` only reflects it on an explicit save. Reconstructing the Y.Doc from the listing could show it accurately, but the cost isn't worth it, so the two-line layout was kept.

- ce294dd: Rebuilt the Markdown editor on CodeMirror 6 and brought back the two-column live preview. The `/_edit` page now uses a dedicated viewport-width layout — editor on the left, preview on the right (Tabs toggle on narrow widths) — and the preview follows typing with a 250ms debounce. The preview goes through the server-side renderer pipeline (`POST /api/v2/pages/preview`), so it renders via the same mdast → React path as page display, making the editing and saved views look identical.

  `MarkdownEditor` is implemented as a controlled component (`value` / `onChange` / `readonly` / `extraExtensions`). The `extraExtensions` slot is the foundation for injecting the `yCollab` extension in the future realtime collab work (RFC-0003).

- aa6ced5: Rework the editor action layout. The Cancel button moves to a close (X)
  button in the editor's top-right corner, and a new page-settings button
  sits next to Save: it opens a bottom drawer that holds the page's
  visibility (grant) selector, which used to live in the header. The drawer
  is the home for any future per-page setting so the editor chrome stays
  uncluttered.
- a0a34f9: Editor quality-of-life for new pages. Creating a page now opens the editor
  ready to write: the editor auto-focuses and the caret lands on the blank
  line below a path-derived H1 title that is pre-filled for you. The title is
  derived so a daily note keeps its context — `/user/foo/memo/2026/06/08`
  seeds `# memo/2026/06/08`, while `/crowi/qa/rfc-0011-mcp-server` seeds
  `# rfc-0011-mcp-server`.

  Saving now leaves the editor and returns to the page view, which loads the
  revision you just saved instead of a stale cached copy — a freshly created
  page no longer briefly shows "page not found", and an existing page no
  longer shows its pre-edit content, on return.

- a804e1c: The `/_edit` page now uses a layout that fills the whole viewport, with the editing header and save footer pinned to the screen while the editor and preview each scroll independently inside.

  In addition, **bidirectional scroll sync** between editor and preview is implemented. Rather than legacy Crowi's simple proportional scrollTop, it syncs via fractional-line interpolation combining line + in-block offset ratio, so it follows continuously even inside long blocks like code fences or lists instead of snapping to the top of a line. The server embeds `data-source-line` on each top-level node of the preview mdast (`POST /api/v2/pages/preview`), and the web-side `useScrollSync` hook bridges those markers to CodeMirror's line-block info with linear interpolation. The editor → preview / preview → editor round-trip is a bijection, so the position doesn't drift as you move back and forth.

- bdd5426: Keep editors signed in when a session expires mid-edit instead of bouncing them to the login screen. When the access token lapses while editing a page, the app first tries a silent refresh using the still-valid refresh token, so in the common case nothing is shown and editing continues uninterrupted. Only when the refresh token has also expired does a non-dismissible re-login modal appear in place, letting the user re-authenticate without leaving the editor. Throughout, the in-progress Y.Doc and any unsaved input are preserved (the editor is never unmounted), and on recovery the collaborative connection, autosave, and presence all reconnect by refetching the short-lived collab/presence tokens. Re-authenticating in one browser tab also recovers every other open editor tab via a storage event, closing their modals and reconnecting them. The new-page (create) flow is out of scope and keeps its previous behaviour of redirecting to login.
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

- 24f1872: Fix the installer re-showing after a successful first-run install, and add post-install onboarding. Creating the first admin now signs them in, lands on `/admin` with a one-shot congratulations dialog, and shows a setup checklist (storage / search / mail / users). Logging in with no explicit `?continue=` target now lands on the user's own page (`/user/<username>`) instead of the site root.
- b071c9c: Redesigned the page list (the list page at trailing-`/` paths) for scannability. Each row is now a title-first two-line layout that brings the last path segment forward as the page name and groups the directory path, author, and updated time into a muted second line. Like / comment counts are right-aligned so they form columns, making cross-row comparison easy. A layout-matching skeleton is shown while loading.

  When a portal page exists, its body and page actions (rename / delete / like / bookmark / watch) are shown as before, marked with a "Portal" label.

  Added a renameTree UI to the rename dialog for moving the subpages underneath as a batch (subtree count display + move preview). Executing the batch move is guarded until the backend supports it; for now only a single page can be moved.

  Made the page-name display logic date-hierarchy aware. A path whose tail is consecutive numeric segments, like `/user/foo/diary/2026/05/23`, displays "2026/05/23" rather than "23" as the page name everywhere — in the list, the page-header H1, and the browser tab title. This is a faithful display-side expression of Crowi's path-based page-name design — the structure where `/diary/2026/` shows a per-year list and `/diary/2026/05/` a per-month one.

  Rewrote the user-profile "created pages" / "bookmarks" listings (the `/user/<name>` tabs, `/user/<name>/recent-create`, `/user/<name>/bookmarks`) on the same shared primitives as the list page (`PageRowsCard` / `PageRowsSkeleton` / `PageListSectionHeader` / `PageListEmptyCard` / `LoadMoreButton`), unifying the look of rows, card padding, skeletons, count display, and empty states. At the same time the default page sizes were raised — list 50 → 100, user listings 10 → 30 — to match the post-redesign density.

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

- 5fefe85: Add mobile search. The header search input is hidden below 768px, leaving
  phones / narrow tablets with no way to search. A search icon now sits next
  to the logo on those widths; tapping it opens a full-screen search surface
  — an auto-focused search bar pinned at the top with a results area filling
  the rest of the viewport (live suggestions while typing, recently-viewed
  pages when empty, and "see all results" / Enter to open the full search
  page).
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

- f7446a0: Add copy affordances to page reading. Code blocks now show a GitHub-style
  copy button on hover (top-right) that copies the block's text. The page
  actions (dot) menu gains a "Copy markdown" item that copies the page's
  markdown source to the clipboard, with a toast on success.
- 8f12462: Add sorting to the directory / portal page listing. The list page now offers a sort control with three options — last updated, date created, and name — surfaced as a dropdown in the listing's section header.

  `GET /pages/list` gains optional `sort` (`updatedAt` | `createdAt` | `path`) and `order` (`asc` | `desc`) query parameters, defaulting to `updatedAt` descending so existing callers are unaffected. Sorting applies to the path and root listings; the per-user "created pages" listing keeps its own newest-authored-first order.

- faf5dd7: Render spaces in wiki page paths as `+` in the URL instead of the noisy
  `%20`, and read `+` back as a space — restoring the legacy Crowi
  convention. Visiting
  `/Weall/dev/infra/v0/mysql+connect+to+production+db` now opens the page
  `/Weall/dev/infra/v0/mysql connect to production db`, and every in-app
  link / navigation to a page with spaces (lists, search, backlinks,
  breadcrumbs, sidebar, notifications, rename / restore / delete redirects)
  produces the readable `+` form. Stored paths and the API are unchanged —
  the conversion happens only at the Next.js routing boundary, mirroring the
  server-side `[[wiki link]]` handling. As in legacy Crowi, a literal `+`
  cannot appear in a page path (it is always read as a space).
- 637f0c9: Add a left rail mirroring the right-rail table of contents (same width,
  sticky offset, and breakpoint). Its shared top section — Top / My page /
  Members / Notifications, plus an Admin shortcut for administrators — shows
  on every page so it no longer disappears on non-wiki routes; full-bleed
  routes (editor / history) opt out, and the member directory and the
  `/me`, `/trash`, OAuth, and `_`-prefixed routes show the nav links
  without a tree.

  Below it, the current path's ancestry renders as a single expanded tree,
  identical for list (portal) and content pages: each ancestor level lists
  its sibling directories and the branch toward where you are opens one
  level deeper, down to the current node — a content page is highlighted
  among its siblings, a portal directory is highlighted and expanded so its
  own children show below it. The directory you're in always renders as a
  labelled node (viewing `/crowi/rfc/0002` surfaces `rfc/` rather than a
  bare page list). Navigating to an ancestor portal keeps the surrounding
  tree in place instead of collapsing to its children. Portal directories
  carry a compass icon.

  A user space (`/user/{username}/…`, including the my-page / bookmarks /
  created-pages routes) is topped with that user's home as a node — their
  avatar (uploaded image, else a generated fallback) — and roots there with
  no "⤴", since the roster is reached from the nav links; the member
  directory itself is never shown as a tree node.

  Backed by a new `GET /pages/children` endpoint that aggregates the
  immediate child segments under a path server-side (respecting page grant
  and draft visibility), returning the complete first-level set rather than
  a paginated slice.

- e04ac03: Make the page view's 3-column layout degrade column-by-column instead of
  dropping both side rails at once. From 1440px up, the left navigation, the
  content, and the right TOC all show (content stays dead-centre as before).
  Below 1440px the left navigation hides but the content keeps its TOC.
  Below 1280px the right TOC rail collapses into a "目次" button in the page
  header (expanded and compact) that opens a popover with the same entries
  and scroll-spy highlight — and it stays available all the way down to
  mobile. The narrowest layout is otherwise unchanged.
- 1f20bee: Add a "Create Portal" CTA and a "What is Portal?" help dialog to portal-less folder paths. When a trailing-slash path (e.g. `/project/`) has no portal page yet, the page list now offers a way to create one (routing to the standard `/_edit?path=` create flow at the portal path), reproducing the legacy `page_list.html` "Create Portal" side button.

  A draft portal is no longer shown as the portal: it is visible only to its creator (RFC-0004) and has no committed revision to render (it showed a perpetual "Rendering…"). Instead, when the current user has a draft portal in progress here, the folder header shows a "portal in progress" notice with a "Continue editing" button into its draft editor; drafts owned by others fall back to the create CTA.

- 8f12462: Redesign portal pages (the document at a trailing-`/` path) as a folder entrance rather than a content page. Portals previously reused the full page header on top of the document's own markdown, which left two competing titles (the path-basename H1 and the document's `# heading`) and a wall of social metadata (the 0-count like / view / comment / backlink chips, plus the watch / bookmark / link-share toolbar) that read as noise on what is really a directory index.

  The portal now leads with a compact context strip: a breadcrumb overline ending in the current folder name, a "Portal" tag shown only when a portal document actually exists, and a single muted provenance line (updater + relative update time). Actions are slimmed to bookmark (kept as a visible button), edit, and a kebab menu that folds like / watch / copy-link in. The path-basename H1 is dropped — the portal document's own leading markdown heading stands as the single page title, and only when the body has no leading H1 does the folder name fall back in as the title.

- d33674c: Localize the public auth screens (en / ja).

  The sign-in, registration, and the new invite-accept / activate /
  password-reset / forgot-password / email-change-confirm pages had Japanese
  copy hardcoded in the components. Their titles, labels, buttons, and
  error/empty states now go through paraglide (`auth.*` messages) so they
  render in the viewer's language.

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

- da3d85e: Harden the web app against server outages, hung connections, and render
  exceptions so it no longer gets stuck on a permanent "Loading…" or a blank
  white screen.

  - `apiV2Fetch` (and the `refreshAccessToken` raw fetch) now carry an
    `AbortController` timeout (default 20s, overridable via
    `NEXT_PUBLIC_API_TIMEOUT_MS`). A hung response is aborted and surfaced as a
    network error instead of spinning forever. The timeout signal is composed
    with any caller-supplied `signal`, so existing react-query cancellation and
    user-initiated aborts keep working and are not misclassified as connection
    failures.
  - Added App Router error boundaries: `app/error.tsx` renders a themed error
    card with a reload action for route-segment render exceptions, and
    `app/global-error.tsx` provides a locale-independent fallback screen when the
    root layout itself throws.
  - Query errors are now aggregated into the existing `ConnectionProvider` via
    `QueryCache.onError`: network/timeout aborts raise the connection banner and
    5xx responses raise the server-error modal, while 401 stays delegated to the
    token-refresh interceptor. react-query retry is tuned to fail fast on 4xx and
    retry network/5xx a small number of times, so spinners resolve into a clear
    error state quickly.

### Patch Changes

- 4807001: Fix dark mode on the pre-auth screens (login / register / reset-password /
  installer). The selected segment of the theme and language toggles is a
  near-white pill, but its label used `text-foreground`, which turns white in
  dark mode and disappeared — it now uses a fixed dark colour. The animated
  backdrop also gained a dark-mode gradient (same brand hues, deeply darkened)
  so it no longer clashes with the dark auth card.
- e9bc1bf: Drop the "No comments yet." empty-state line on pages with no comments and
  instead invite the first comment via the textarea placeholder ("Write the
  first comment on this page..."). The placeholder reverts to "Write a
  comment..." once the page has at least one comment.
- e243a49: Stabilize the create-page modal layout. The modal is now top-anchored so
  the path input stays put around 40% of the viewport instead of drifting
  upward as the candidate list grows; the modal extends down toward the
  bottom (leaving a small gap) and the candidate list scrolls internally
  when there are many matches. Long candidate paths now truncate instead of
  overflowing the modal width.
- d774eb8: In the "this path is already taken / being created by …" draft conflict alert, the owner's name is now a link to their user page (`/user/<username>`), so you can reach out to them directly. Shared by the `/_edit?path=` create flow and the `/me/creating-pages` new-draft form.
- f3fdf10: Add an "Edit" button to the right of the draft-page notice so the author can
  jump straight into the editor (and publish on save) without hunting for the
  header edit action.
- 42344c1: Two editor UI fixes. The page-visibility dropdown no longer wraps its
  longest option ("anyone with the link") onto a second line — the menu now
  grows to fit each label on one line. And the full-screen editor no longer
  lets the page micro-scroll a few pixels at the footer: the editor column's
  reserved height now accounts for the page-grant accent strip under the
  header, so the layout fits the viewport exactly.
- 523bc5d: Soft-wrap long lines in the page editor. Lines previously overflowed off
  the right edge and required horizontal scrolling to read — painful on
  mobile in particular. The editor now wraps like a normal textarea so the
  whole line stays visible.
- 4a16a58: Render the revision-history page (`/_history`) at full viewport width. The
  shared `(auth)` layout caps content at `max-w-4xl`, which left the side-by-side
  revision diff too narrow — long lines wrapped and changes were hard to read. A
  dedicated `_history` layout now breaks out of that column (the same
  viewport-wide escape `_edit` uses), without pinning to the viewport height so
  the page still scrolls normally.
- a20c600: Added an icon indicator to GRANT_RESTRICTED ("anyone with the link") pages. Previously only SPECIFIED / OWNER were distinguished with a Lock icon, leaving RESTRICTED indistinguishable from public. A Link2 icon is now shown at the start of the row in PageListItem and in PageHeader (both expanded and sticky), visually separating "anyone the link was shared with can view" from "only listed users".
- f568734: Disallow renaming a user's home page (`/user/<username>`). Its path is bound
  to the username, so the rename action is hidden in the page menu and the
  rename API rejects it with 400 PAGE*INVALID_NAME (mirroring the existing
  delete guard). The guard covers every route into a rename: the single-page
  rename (source and destination — a page can't be moved \_onto* a home path
  either) and the folder/subtree move (a `/user/` subtree that would sweep in
  every home page is refused). Pages under the home (e.g.
  `/user/<username>/memo`) are unaffected.
- 0a7fd4f: Use the compass icon consistently to mark portal pages. Portal pages (paths ending in `/`) were flagged with three different icons depending on where they appeared — a folder in the page list and a document in the search results / recent-pages dropdown — while the portal header and "What is a portal?" dialog already used a compass. They now all use the compass, so a portal reads the same everywhere and matches the "Portal" sidebar label. The folder icon is kept only on the fallback header shown for folders that have no portal yet, so "has a portal" stays visually distinct from "no portal".
- 8fb4f36: Remove the non-functional "English (US)" / "English (UK)" entries from the
  profile language selector, leaving only the locales we actually ship messages
  for (English / 日本語). Existing users whose saved `lang` is a regional
  variant are shown "English" pre-selected.
- a6d0a2e: Render unrecognised inline HTML tags in a page body as the literal text the
  author typed, instead of silently dropping them. Writing something like `shows
"No <thing> yet" tooltip` previously rendered as `No  yet` — the markdown
  pipeline parsed `<thing>` into an empty unknown DOM element, which both vanished
  from the output and made React log "The tag <thing> is unrecognized in this
  browser…". Unknown raw-HTML tags are now escaped before rendering so they show
  verbatim; recognised HTML/SVG tags, custom elements, and shiki code-highlight
  markup are unaffected. Applies to both the page view and the editor preview.
- cf4f3e7: Fix one-way editor scroll sync in the page editor: scrolling the editor
  no longer failed to move the preview. The collaborative editor remounts
  its inner CodeMirror view (via `key`) once the realtime document becomes
  ready, producing a fresh scroll element. The scroll-sync hook had bound
  its editor→preview listener to the _original_ element and never
  re-bound, so after the ~100ms collab handshake that listener was dead
  (preview→editor kept working because it dereferences the live editor
  handle). The hook now re-binds when the editor view is recreated.
- dbc4b0a: Refine how portals appear in the sidebar tree. Directory rows now keep the
  folder icon and show a small portal marker after the name (e.g. `crowi/ ◎`)
  instead of swapping the leading folder icon for a compass. Draft (unpublished)
  portals no longer count as portals in the sidebar — a draft-only path is not
  shown at all, and a folder that merely has a draft portal shows as a plain
  folder without the marker.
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
