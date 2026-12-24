---
"@crowi/web": patch
---

Signing in again from the editor after a session expires now only continues the edit with the account that opened the editor. Signing in as someone else (in the dialog or in another tab) keeps your text on screen, sends nothing with the other account, and asks for the original account. Browser tabs that were open before the upgrade keep running the old script, so save and close editors, then reload, when you upgrade.
