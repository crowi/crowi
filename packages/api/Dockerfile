# syntax=docker/dockerfile:1.7
#
# Multi-stage build for the official Crowi image in a pnpm monorepo.
#
# The image is built from a reference *runner project*, NOT from `@crowi/api`
# directly. `@crowi/api` is plugin-free (SDK + core only); the runner project
# owns `@crowi/api` plus a set of first-party plugins + `crowi.config.json`.
# Deploying the runner project therefore yields a tree where every bundled
# driver is present and selectable via `crowi.config.json` with no rebuild.
#
# Two images are built from this one Dockerfile, parameterized by build args:
#   - full (default): RUNNER_APP=@crowi/runner-app  / apps/crowi-runner
#       — all twelve first-party drivers; switch via config, no rebuild.
#   - slim:           RUNNER_APP=@crowi/runner-app-slim / apps/crowi-runner-slim
#       — only the three implicit-default drivers (storage-local + search-mongo
#         + mail-smtp); MongoDB-only; a base for full customization.
#
#   # full (default)
#   docker build -f packages/api/Dockerfile -t crowi:full .
#   # slim
#   docker build -f packages/api/Dockerfile -t crowi:slim \
#     --build-arg RUNNER_APP=@crowi/runner-app-slim \
#     --build-arg RUNNER_APP_DIR=apps/crowi-runner-slim .
#
# Stages:
#   1. base     — Node + pnpm 10.34.3 (matches root packageManager), for the
#                 build stages only.
#   2. builder  — install the runner-app subgraph, build @crowi/api and all
#                 transitive workspace deps (api-contract, plugin-*, runner)
#                 with tsup/tsc.
#   3. deployer — `pnpm deploy --filter ${RUNNER_APP} --prod` to extract a
#                 self-contained runtime tree (the runner project's package.json
#                 + crowi.config.json + production node_modules with @crowi/api
#                 and every bundled plugin resolved to concrete paths).
#   4. runtime  — minimal Node image with only the deployed tree + non-root
#                 user.
#
# Build context: repository root (`docker build -f packages/api/Dockerfile .`).
# The runner project's bundled `crowi.config.json` IS baked in (it only selects
# active drivers — no secrets). Operators override driver selection by mounting
# their own `crowi.config.json` at /app/crowi.config.json; per-driver
# credentials live in the Mongo Config collection, edited from the admin UI.
#
ARG NODE_VERSION=24-bookworm-slim

# Which runner project to build/deploy from. RUNNER_APP is the pnpm package
# name (used by `--filter`); RUNNER_APP_DIR is its path under the repo (used by
# COPY). Defaults select the full image; override both for slim.
ARG RUNNER_APP=@crowi/runner-app
ARG RUNNER_APP_DIR=apps/crowi-runner

# -----------------------------------------------------------------------------
# Stage 1: base
# -----------------------------------------------------------------------------
FROM node:${NODE_VERSION} AS base
RUN corepack enable && corepack prepare pnpm@10.34.3 --activate
WORKDIR /workspace

# -----------------------------------------------------------------------------
# Stage 2: builder
# -----------------------------------------------------------------------------
FROM base AS builder
ARG RUNNER_APP
ARG RUNNER_APP_DIR

# Repo-root metadata + the workspace packages the runner project needs.
# ${RUNNER_APP_DIR} is the reference runner project we build from. apps/crowi-site
# (LP/docs site, unrelated + has a fumadocs postinstall) is intentionally NOT
# copied, keeping the build context lean. We copy all of apps/ so either runner
# project (full or slim) is present; the unused sibling is harmless (pnpm only
# installs the --filter subgraph below).
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json .npmrc ./
COPY packages/ ./packages/
COPY apps/crowi-runner/ ./apps/crowi-runner/
COPY apps/crowi-runner-slim/ ./apps/crowi-runner-slim/

# Install only the runner project's workspace subgraph. `--filter
# ${RUNNER_APP}...` keeps the install limited to the runner-app + its
# transitive workspace deps (@crowi/api + the bundled plugins + api-contract +
# runner) + their external deps.
RUN pnpm install --frozen-lockfile --filter ${RUNNER_APP}...

# Build @crowi/api and all transitive workspace deps (api-contract, plugin-*,
# runner). The `...` syntax expands to "this package + everything it depends on".
# The runner-app itself has no build step (it only declares dependencies).
RUN pnpm --filter ${RUNNER_APP}... build

# -----------------------------------------------------------------------------
# Stage 3: deployer
# -----------------------------------------------------------------------------
# `pnpm deploy` collects the runner-app and its production-only workspace
# deps (@crowi/api + every bundled @crowi/plugin-* + plugin-api + runner) into
# /deploy with the workspace: protocol resolved and node_modules injected. The
# resulting tree is self-contained (no symlinks pointing outside the dir) and
# carries the runner project's package.json + crowi.config.json at its root, so
# `node node_modules/@crowi/api/dist/app.js` boots with /deploy as the
# projectDir and resolves every bundled plugin from there.
#
# NB: @crowi/plugin-api and @crowi/runner are declared as direct deps of the
# runner-app (not only transitively via @crowi/api) precisely so pnpm deploy
# injects them into this tree — a package's transitive workspace deps are
# otherwise left as symlinks to the source checkout, which don't exist here.
FROM builder AS deployer
ARG RUNNER_APP
# --legacy: pnpm v10 changed `pnpm deploy` to refuse non-injected workspaces by
# default (ERR_PNPM_DEPLOY_NONINJECTED_WORKSPACE unless inject-workspace-packages
# =true). --legacy keeps the pre-v10 deploy algorithm (resolve workspace: deps +
# copy into node_modules) this stage relies on, scoped to this build step so dev
# installs are unaffected (vs. flipping inject-workspace-packages repo-wide).
RUN pnpm deploy --legacy --filter=${RUNNER_APP} --prod /deploy
# Nothing reads third-party source maps or type declarations at runtime, and
# they are about half of node_modules. Those of @crowi/* stay, for images built
# on this one.
RUN find /deploy -type f \( -name '*.map' -o -name '*.d.ts' -o -name '*.d.mts' -o -name '*.d.cts' \) -not -path '*/@crowi/*' -delete

# -----------------------------------------------------------------------------
# Stage 4: runtime
# -----------------------------------------------------------------------------
FROM node:${NODE_VERSION} AS runtime
# The `pnpm` command without pnpm itself, which the server does not need:
# corepack downloads it on first use. The pin keeps root (images built on this
# one) on the repository's version instead of the latest release.
RUN corepack enable \
  && mkdir -p /root/.cache/node/corepack \
  && echo '{"pnpm":"10.34.3"}' > /root/.cache/node/corepack/lastKnownGood.json

# System fonts for server-side diagram rasterization. The Mermaid renderer
# plugin rasterizes its sanitized SVG to a PNG (sharp → librsvg) for the
# `crowiDiagram` sidecar native clients render, and librsvg resolves the
# SVG's font-family stack against the SYSTEM fonts — node:*-bookworm-slim
# ships NONE, and the failure is silent rather than ugly: measured in this
# exact image, Latin labels rasterize to ZERO ink pixels (the text simply
# is not drawn) and CJK labels to tofu. fonts-dejavu-core (~2.5MB) is the
# Latin fallback for Mermaid's "trebuchet ms, verdana, arial, sans-serif"
# stack; fonts-noto-cjk (~89MB) covers Japanese/Chinese/Korean labels —
# the base package only, NOT fonts-noto-cjk-extra, which is several times
# larger and adds nothing for diagram labels. `fontconfig` itself is what
# provides /etc/fonts/fonts.conf: without it every rasterization logs
# "Fontconfig error: Cannot load default config file" and falls back to
# an implementation-defined directory scan that happens to work today.
# With it, `fc-match sans-serif` → DejaVu Sans and `sans-serif:lang=ja` →
# Noto Sans CJK JP, deterministically.
#
# Runtime stage only — nothing rasterizes at build time. The web's SVG
# output is unaffected either way: browsers use the reader's own fonts.
RUN apt-get update \
  && apt-get install -y --no-install-recommends fontconfig fonts-dejavu-core fonts-noto-cjk \
  && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production
ENV PORT=3000
ENV HOSTNAME=0.0.0.0

WORKDIR /app

# Put the deployed tree's bin dir on PATH so the bundled CLIs resolve by name.
# The node base image's `docker-entrypoint.sh` only prepends `node` when the
# first arg is NOT a known command; without .bin on PATH,
# `docker compose run --rm api crowi-admin <cmd>` is mis-read as
# `node crowi-admin` and fails — the operator would otherwise have to spell out
# the full /app/node_modules/.bin/crowi-admin path. Makes `crowi-admin` (admin
# CLI) and `crowi-api` (server bin) directly invocable.
ENV PATH="/app/node_modules/.bin:${PATH}"

# Copy the deployed runner-project tree (package.json, crowi.config.json,
# node_modules/ with @crowi/api + bundled plugins). /app is the runner
# project root = the api's projectDir. The built-in `node` user (uid 1000)
# ships with node:bookworm-slim — chown to it so the process runs unprivileged.
COPY --from=deployer --chown=node:node /deploy /app

USER node

EXPOSE 3000

# Liveness only (/healthz): a DB outage must not mark every container
# unhealthy, since replacing them would not fix the database. The image has no
# curl/wget, so use Node's built-in fetch.
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/healthz',{signal:AbortSignal.timeout(4000)}).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"

# Direct `node` invocation avoids PID 1 / signal-handling issues that arise
# when going through `npm start` -> shell -> node. The api dist lives under the
# runner project's node_modules; running it with WORKDIR=/app means
# PluginManager.bootstrap() resolves projectDir=process.cwd()=/app and finds
# crowi.config.json + the bundled plugins there. (Equivalent to the runner
# project's `npm start` = `crowi-api` bin, minus the shell hop.)
CMD ["node", "node_modules/@crowi/api/dist/app.js"]
