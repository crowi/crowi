---
'@crowi/api': patch
'@crowi/web': patch
'@crowi/api-contract': patch
---

Changing a page's permissions now asks for confirmation when the change affects link sharing: when people who joined through a shared link would lose access, or when shared links of the pages that switch settings would stop working. The page permission panel and the web approval of a proposed change show how many people lose access at that moment (or that the number could not be determined) and apply the change only after it is confirmed; adding settings of its own to a page or returning it to inherited settings now retires the shared-link registrations and keys of the pages that move, even when the new settings also share by link. Opening a shared URL whose link no longer works, by someone who already knows the page exists, now shows a dedicated "this shared link no longer works" screen instead of the generic permission message.
