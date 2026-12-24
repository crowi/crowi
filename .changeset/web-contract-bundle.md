---
'@crowi/web': patch
'@crowi/api-contract': patch
---

Every screen loads less JavaScript on first visit: the web app now loads a browser build of `@crowi/api-contract` (`@crowi/api-contract/browser`) that leaves out the OpenAPI metadata and unused code.
