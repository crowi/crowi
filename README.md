<div align="center">
  <img src="packages/web/public/logo/500w.png" width="500" alt="Crowi">
</div>

<h1 align="center">Crowi</h1>
<p align="center"><strong>The Markdown wiki where your team's knowledge stays, written by people and AI.</strong></p>

<p align="center">
  <a href="https://crowi.wiki">Website</a> ·
  <a href="https://crowi.wiki/en/docs/guide/quickstart">Docs</a> ·
  <a href="https://github.com/crowi/crowi/releases">Releases</a> ·
  <a href="https://discord.gg/RyJ2zWPrPe">Discord</a>
</p>

<p align="center">
  <img src="https://github.com/crowi/crowi/actions/workflows/ci.yml/badge.svg" alt="GitHub Actions CI">
</p>

<p align="center">
  <img src="apps/crowi-site/public/lp/hero-en.webp" width="860" alt="A weekly summary page in Crowi, with the page tree on the left and the people viewing it at the top">
</p>

> [!NOTE]
> Crowi 2.0 is currently a release candidate. For real use, pin a version from the [releases](https://github.com/crowi/crowi/releases) and back up your data before updating.

## What is Crowi

Crowi is an open-source wiki you run on your own server. Your team writes pages in Markdown, and every page lives at a path you choose, such as `/handbook/onboarding`. The paths are the hierarchy, so the wiki takes the shape your team already thinks in.

- **Write together.** Several people can edit a page at once, and you can see who else is reading it.
- **Work with your AI tools.** Claude Code, Codex and other AI tools can search, read and update the wiki through the built-in MCP server or the `crowi` command. They can only reach what the person who issued the token can.
- **See what changed.** Every version of a page is kept. Compare any two and go back when you need to.
- **Decide who can see what.** Set who can view, comment, edit or manage a page, and the pages below it follow.
- **Find it again.** Full-text search, links and backlinks lead you back to what someone already wrote.
- **Put more than text on a page.** Use tables, equations, and Mermaid or PlantUML diagrams, or publish a whole HTML document as a page.
- **Fit it to your setup.** Storage, search, email and sign-in are plugins. Use the ones provided or write your own.

There is more on [crowi.wiki](https://crowi.wiki).

## Get started

Crowi runs from the official Docker images, [`crowi/crowi`](https://hub.docker.com/r/crowi/crowi) and [`crowi/crowi-web`](https://hub.docker.com/r/crowi/crowi-web), with MongoDB. Follow **[Run the official images](https://crowi.wiki/en/docs/operations/install-docker)** to bring it up with Docker Compose.

Next steps:

- [Connect your AI tools (MCP)](https://crowi.wiki/en/docs/guide/mcp)
- [Use the command line](https://crowi.wiki/en/docs/guide/cli)
- [Choose your own set of plugins](https://crowi.wiki/en/docs/operations/self-hosting)
- [Upgrade from Crowi 1.x](https://crowi.wiki/en/docs/operations/upgrading-from-v1), keeping your existing pages. 1.x is no longer maintained.

## Development

You need Node.js 24, pnpm and Docker.

```bash
pnpm install
docker compose up -d      # MongoDB, Redis and the other services
cp .env.example .env      # then set SECRET_TOKEN to the output of: openssl rand -base64 32
pnpm dev                  # open http://localhost:4304
```

- [Set up a development environment](https://crowi.wiki/en/docs/develop/dev-setup)
- [Architecture](https://crowi.wiki/en/docs/develop/architecture)
- [Develop a plugin](https://crowi.wiki/en/docs/develop/plugins-developing)

Bug reports, ideas and fixes are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) before you open a pull request, and report vulnerabilities as described in [SECURITY.md](SECURITY.md). To talk to the people building Crowi, join the [Discord](https://discord.gg/RyJ2zWPrPe).

## Sponsors

Crowi is developed and maintained independently. If it helps you or your team, please consider supporting it through [GitHub Sponsors](https://github.com/sponsors/sotarok). Sponsorship funds maintenance, security fixes and work on the [roadmap](https://crowi.wiki/en#roadmap).

## License

[MIT](LICENSE)
