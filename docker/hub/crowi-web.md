<p align="center">
  <img src="https://raw.githubusercontent.com/crowi/crowi/main/packages/web/public/logo/500w.png" width="400" alt="Crowi">
</p>

# Crowi web

**The Markdown wiki where your team's knowledge stays, written by people and AI.**

[Website](https://crowi.wiki) · [Docs](https://crowi.wiki/en/docs/guide/quickstart) · [Releases](https://github.com/crowi/crowi/releases) · [GitHub](https://github.com/crowi/crowi) · [Discord](https://discord.gg/RyJ2zWPrPe)

This image is the **web app** of [Crowi](https://crowi.wiki): a render-only Next.js server. It holds no data of its own and is always run together with the api image, [`crowi/crowi`](https://hub.docker.com/r/crowi/crowi), behind one reverse proxy.

| Image | Contents |
| --- | --- |
| [`crowi/crowi`](https://hub.docker.com/r/crowi/crowi) | The api, bundling every first-party storage / search / mail / renderer driver (`-slim`: only local storage, MongoDB search and SMTP) |
| `crowi/crowi-web` | The web app: a render-only Next.js server |

## Tags

Use the same version as the api image.

| Tag | Points to |
| --- | --- |
| `<version>` (for example `2.0.0`) | That release. **Pin one of these in production.** |
| `latest` | The newest stable release |
| `rc` | The newest release candidate |
| `unstable`, `unstable-<sha>` | The newest main commit that passed CI; `<sha>` is the first 7 characters of the commit. Not a release. linux/amd64 only |

Release images are built for linux/amd64 and linux/arm64.

## Run it

The compose file, the proxy configuration and the `.env` are in **[Run the official images](https://crowi.wiki/en/docs/operations/install-docker)**. The web container needs no host port: the browser only sees the proxy's origin.

## License

MIT. See [LICENSE](https://github.com/crowi/crowi/blob/main/LICENSE).
