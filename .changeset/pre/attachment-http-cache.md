---
"@crowi/api": minor
"@crowi/plugin-api": minor
"@crowi/plugin-storage-local": minor
"@crowi/plugin-storage-aws-s3": minor
"@crowi/web": minor
---

Attachments are re-fetched far more cheaply. Images and files now carry an ETag and are revalidated against the current page permission on every request, so a browser that already has the file gets a body-less 304, and PDFs, video, audio and resumed downloads can fetch just the bytes they need with Range requests. MP4, WebM, MP3 and WAV attachments play (and seek) in the attachment detail view, with the original download always available. Local and AWS S3 storage support this; GCS and external storage plugins keep delivering the whole file. External storage plugins can opt in through the new optional `StorageDriver.openRead`. Reverse proxies must not compress raw attachment responses (the Caddy and nginx examples are updated).
