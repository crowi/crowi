---
'@crowi/api': patch
'@crowi/api-contract': patch
---

Smaller downloads. `@crowi/api-contract` no longer ships source maps or the unused `.d.mts` declarations (about 25.7 MB to 10.5 MB unpacked), and `@crowi/api` no longer ships test-only files. The api images drop third-party source maps and type declarations, and all images drop the preinstalled pnpm: the full api image is about 170 MB to 135 MB to pull. Running `pnpm` as root inside an image now downloads it on first use.
