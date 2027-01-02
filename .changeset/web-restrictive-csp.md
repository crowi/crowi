---
"@crowi/web": patch
---

The web app now sends a restrictive `Content-Security-Policy` with a per-request nonce on every page, so only the scripts Crowi itself loads can run and a script injected into a page is blocked. If your reverse proxy adds its own `Content-Security-Policy`, remove it when you upgrade; deployments that serve the api from another origin only need `NEXT_PUBLIC_API_URL` (and `NEXT_PUBLIC_COLLAB_URL`), and nginx must forward the original host with `proxy_set_header Host $http_host;`.
