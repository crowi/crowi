---
'@crowi/api': patch
'@crowi/api-contract': patch
---

The API can now move many pages at once from a mapping table (up to 500 entries and 500 pages): `POST /pages/batch-moves/preview` reports every collision without writing anything, `POST /pages/batch-moves` runs exactly what was previewed, and `GET /pages/batch-moves/{operationId}` shows its progress. It needs page access policies to be in effect, and it refuses any entry that would change who can read or edit a page; move that entry on its own with the single-page move. Moving pages are hidden until the batch finishes. A request that answers 202 is not done yet: send the same body with the same `Idempotency-Key` to continue it. If nobody resends it, an administrator can finish the batch with the recovery sweep (`POST /admin/access/recovery/sweep`) once its 30-second lease has expired.

If a batch stops and cannot continue, an administrator stops every api replica and runs `resume-operation` with `crowi-admin access-repair`, and if it stops for the same reason, `close-unproven-operation`, which makes each page visible where it is now. A page whose permission fields were rewritten outside Crowi stays hidden: settle it with `adopt-marker`, then close the operation again. After a batch was closed part-way, do not use `repoint-page` on the pages that stayed behind, because it gives them the nearest parent's permissions and can make them public; instead, move them next to their parent with the single-page move (choosing `adopt-destination`), or move the pages that did move back.

When upgrading, stop every api replica before starting the new build. A replica still on the old build cannot continue a pending batch.
