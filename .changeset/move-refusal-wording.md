---
"@crowi/web": patch
"@crowi/api": patch
"@crowi/api-contract": patch
---

Moving a page together with more than 4,096 pages below it now says that the limit was exceeded instead of blaming the destination path, and a move refused because of a page you may not move says so. The permission data list on the Access admin screen no longer shows an internal name, and "Redirected from" and the close button of dialogs follow the screen's language.
