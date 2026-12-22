<p align="center">
  <img src="https://raw.githubusercontent.com/crowi/crowi/main/packages/web/public/logo/500w.png" width="400" alt="Crowi">
</p>

# Crowi

**The Markdown wiki where your team's knowledge stays, written by people and AI.**

[Website](https://crowi.wiki) · [Docs](https://crowi.wiki/en/docs/guide/quickstart) · [Releases](https://github.com/crowi/crowi/releases) · [GitHub](https://github.com/crowi/crowi) · [Discord](https://discord.gg/RyJ2zWPrPe)

Crowi is an open-source wiki you run on your own server. Your team writes pages in Markdown at paths you choose, edits them together in real time, and lets AI tools such as Claude Code and Codex search, read and update the wiki through the built-in MCP server.

This image is the **api** (with the plugin runner). Crowi runs as two images behind one reverse proxy:

| Image | Contents |
| --- | --- |
| `crowi/crowi` | The api, bundling every first-party storage / search / mail / renderer driver |
| `crowi/crowi:<version>-slim` | The api with only local storage, MongoDB search and SMTP. Runs on MongoDB alone |
| [`crowi/crowi-web`](https://hub.docker.com/r/crowi/crowi-web) | The web app: a render-only Next.js server |

## Tags

| Tag | Points to |
| --- | --- |
| `<version>`, `<version>-slim` (for example `2.0.0`) | That release. **Pin one of these in production.** |
| `latest`, `latest-slim` | The newest stable release |
| `rc`, `rc-slim` | The newest release candidate |
| `unstable`, `unstable-slim`, `unstable-<sha>`, `unstable-<sha>-slim` | The newest main commit that passed CI; `<sha>` is the first 7 characters of the commit. Not a release, and a database that has run it cannot go back to a release. linux/amd64 only |

Release images are built for linux/amd64 and linux/arm64. The published versions are listed on [GitHub releases](https://github.com/crowi/crowi/releases).

## Run it

Crowi needs MongoDB, and Redis when you run more than one api replica. The api, the web app and the realtime WebSockets share one origin, so a reverse proxy goes in front of the two images.

Follow **[Run the official images](https://crowi.wiki/en/docs/operations/install-docker)** for the compose file, the proxy configuration and the `.env`. Read [Deployment topologies](https://crowi.wiki/en/docs/operations/deployment) before going live, and [Upgrading](https://crowi.wiki/en/docs/operations/upgrade) before moving to a new version.

## License

MIT. See [LICENSE](https://github.com/crowi/crowi/blob/main/LICENSE).
