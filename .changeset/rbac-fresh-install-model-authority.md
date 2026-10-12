---
"@crowi/api": minor
---

A wiki installed on an empty database now starts under the new page permissions (page access policies) from its first boot, with every protection stage enabled and the authority switched. The staged migration and cutover procedure is only needed when upgrading an existing wiki, which keeps the legacy permissions until its operator runs it. When the build or plugin set does not meet a prerequisite, a fresh install starts under the legacy permissions and logs a warning naming the prerequisite; that start records nothing, so a later start on the still-empty database begins under the new permissions once the prerequisite holds.
