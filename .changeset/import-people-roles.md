---
'@crowi/api': minor
'@crowi/api-contract': minor
'@crowi/web': minor
---

Prepare data import for people, Roles and memberships: imported people are created as suspended accounts with no credential and a placeholder address, the admin user list marks them and asks for a real email address before activation, and the access history shows the import as a system action. Addresses under `import.invalid` are now reserved and cannot be registered or mailed.
