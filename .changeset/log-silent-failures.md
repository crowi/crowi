---
'@crowi/api': patch
---

A mail that could not be sent, and a search entry, notification, watch or backlink that failed after a page was saved, now leave a warning in the API log. Before, nothing showed the cause unless `DEBUG` was set. Signing in through an OAuth2 provider gives up on the token request after 10 seconds when the provider does not answer.
