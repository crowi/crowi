---
'@crowi/cli': patch
---

Running a command again with the `--idempotency-key` it printed no longer fails with "argument missing" now and then. The generated key could start with `-`, which the command line read as another option.
