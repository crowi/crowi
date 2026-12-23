---
'@crowi/api': patch
---

Return the documented error body when the admin app or mail settings are rejected. `PUT /admin/app`, `PUT /admin/mail` and `POST /admin/mail/test` answered a body that failed validation with the generic error shape instead of the `bodyResult` shape in the OpenAPI spec, so a client could not tell which nested field was wrong.
