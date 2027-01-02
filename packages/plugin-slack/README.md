# @crowi/plugin-slack

Slack integration for Crowi 2.0. **Link unfurling and feed notifications**: when a
Crowi page link is shared in Slack, the bot replaces it with a rich
preview (title, excerpt, breadcrumb, last-updated). Only pages that every
signed-in user can read get it. A link to a folder with no page of its own gets
a card with the folder name, breadcrumb, and a count of the pages below it that
every signed-in user can read (up to "More than 10"). Every other link, and
page-ID-shaped paths (`/<24 lowercase hex>`), get one identical "No preview
available for this link." card, so the card does not tell whether a page exists.

See [RFC-0013](https://github.com/crowi/crowi/blob/main/docs/rfcs/0013-slack-plugin.md)
for the full design, and the operator setup guide at
`apps/crowi-site/content/docs/{ja,en}/operations/slack.mdx`.

## What it provides

- **Config** (`@sensitive`, encrypted at rest): `botToken` (`xoxb-…`) and
  `signingSecret`.
- **"Generate Slack App manifest"** admin button (`@action`): returns the
  Slack App manifest JSON to paste into Slack's "create app from manifest"
  flow, pre-filled with this instance's inbound URL, the `link_shared`
  bot event, the wiki host as the unfurl domain, and least-privilege OAuth
  scopes (`links:read`, `links:write`, `chat:write`, `channels:read`,
  `groups:read`, `users:read`, `users:read.email`).
- **Feed digests**: posts the digest of a saved feed with `chat.postMessage`.
  The feed's notification settings list public channels (`conversations.list`)
  and the private channels the person shares with the app, found from their
  confirmed address (`users.lookupByEmail`, `users.conversations`). A save
  reads the channel with `conversations.info`, and each scheduled send checks
  it the same way. The app posts only to channels it has been added to. An app
  installed without the newer scopes has to be updated from a newly generated
  manifest and reinstalled; unfurling and public channels keep working.
- **Inbound webhook** `POST /api/plugins/@crowi/plugin-slack/events`
  (public; authenticated by Slack's request signature, not a Crowi
  session): verifies the HMAC signature (with a ±5-minute replay guard),
  echoes the `url_verification` challenge, and unfurls `link_shared`
  events asynchronously (idempotent under Slack's retries).

## Setup

1. Add `@crowi/plugin-slack` to your runner project's `package.json` and
   to `crowi.config.json`'s `plugins`.
2. In the admin UI (Slack settings, under Notifications), click
   **Generate Slack App manifest** and copy the JSON.
3. Create a Slack App from that manifest, install it to your workspace.
4. Paste the **Bot User OAuth token** and **Signing secret** into the
   admin form and save. `reconfigure` rebuilds the Slack client live.
5. Share a link to a page every signed-in user can read in Slack — it unfurls.
   A folder URL with such pages below it shows a folder card whose title links to
   the URL as posted.

### Dev tunnel

Slack cannot reach `localhost`. In development, run a tunnel
(ngrok / cloudflared) and set `SLACK_MANIFEST_REQUEST_URL` to its public
origin (e.g. `https://abc123.ngrok.app`); the generated manifest's
`request_url` is built from it. When unset, the manifest falls back to
`CLIENT_URL`.

### Upgrading past the `/api/v2` → `/api` prefix cutover

If you already installed this plugin and registered a Slack App **before**
your Crowi instance's coordinated `/api/v2` → `/api` cutover (see
"api prefix cutover" in the self-hosting operations guide), the inbound
webhook URL Slack has on file is now stale — after the cutover, `@crowi/api`
no longer serves `/api/v2/*` at all, so events silently stop arriving
(Slack's retries eventually fail and it may disable the Event Subscription).
This is a manual, operator-side step; Crowi cannot update Slack's
configuration for you. Once your runner has upgraded `@crowi/api` past the
cutover, do one of the following:

- Click **Generate Slack App manifest** again in the admin UI and paste the
  regenerated JSON into your existing Slack App (App Manifest tab), or
- Manually edit your Slack App's **Event Subscriptions → Request URL** to
  `https://<your-host>/api/plugins/@crowi/plugin-slack/events` and re-verify
  it (Slack re-sends the `url_verification` challenge on save).

New installs created after the cutover already get the canonical
`/api/plugins/...` URL from the generated manifest and need no follow-up.

## Scope

Slash commands, interactivity and a notifier driver (forwarding page
notifications) are not implemented; see RFC-0013.
