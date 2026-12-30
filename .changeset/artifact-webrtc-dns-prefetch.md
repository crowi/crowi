---
'@crowi/api': patch
'@crowi/web': patch
---

HTML artifacts are now served with instructions to the browser not to open WebRTC connections and not to look up the hosts of links in advance; a browser that does not support them ignores them. The guide now says that the sandbox makes it harder for an artifact to send data elsewhere, not that it prevents it, and the admin screen no longer describes artifacts without Google Fonts as fully offline.
