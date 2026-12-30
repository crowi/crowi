---
'@crowi/api': patch
'@crowi/web': patch
'@crowi/api-contract': patch
---

The review screen of a proposed permission change now says in words what approving it will do: a title, one conclusion, who can do what before and after, and the affected pages by folder. It reads the current state when it opens and again when you approve, and does not approve something other than what it showed. Every proposal now waits for approval for 24 hours instead of 15 minutes. A proposal made with a token now also appears in your in-wiki notifications. The notification endpoints return these rows only when called with `includeAccessChanges=true`.
