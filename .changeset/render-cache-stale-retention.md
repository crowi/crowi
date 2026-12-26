---
'@crowi/api': patch
---

Rendered diagrams and link cards stay on screen when the service behind them is briefly down: the last good result is shown for up to 24 hours, and an expired one is shown at once while a new one is prepared in the background. Until now the saved result was deleted about a minute after it expired, so readers waited for a new render or saw an error in its place. Existing installations switch over when the server first starts on the new version.
