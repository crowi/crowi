---
"@crowi/api": patch
"@crowi/plugin-slack": patch
"@crowi/api-contract": patch
"@crowi/web": patch
---
Update the HTML parser dependency `parse5` to 8.1.1, which fixes a reported denial of service (GHSA-wp8c-jm64-5g84: two consecutive low surrogates make the parser throw). Crowi feeds it HTML that comes from page content — HTML documents published as pages, the HTML sanitizer, and Slack link previews — so the parser is reachable from what users write. `hast-util-raw` moves to 9.2.2 so the sanitizer and the editor preview use the fixed parser too. The copy that the mail-template CSS inliner (`juice` through `cheerio`) uses stays on 7.x, because `cheerio` has no release on the fixed major yet; it only parses Crowi's own mail templates.
