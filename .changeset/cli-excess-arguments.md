---
"@crowi/cli": minor
"@crowi/admin-cli": minor
---

`crowi` and `crowi-admin` now exit with an error when given more arguments than a command accepts, instead of silently ignoring the extra ones (for example, `crowi search foo bar` used to search for `foo` only). Quote arguments that contain spaces, and check scripts that pass extra arguments. The `crowi` CLI now requires Node.js 20 or later.
