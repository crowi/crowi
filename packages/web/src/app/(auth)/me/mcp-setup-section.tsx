'use client';

import { CROWI_MCP_CLIENT_ID, MUSE_CLIENT_HOST, MUSE_CLIENT_ID } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { getLocale } from '@paraglide/runtime.js';
import { AlertCircle, Check, Copy, ExternalLink } from 'lucide-react';
import { ClaudeMark, GrokMark, OpenAiMark, OpenCodeMark } from '@/components/connected-app-marks';
import { ConnectedAppIcon } from '@/components/connected-app-icon';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { aiServiceName } from '@/lib/ai-service-hosts';
import { resolveMcpEndpoint } from '@/lib/resolve-mcp-endpoint';
import { copyFailureMessage, useCopyFeedback } from '@/lib/use-copy-feedback';
import { useMcpConnection, useMcpOAuthAvailability } from '@/lib/use-mcp-connection';

/** Stand-in for the PAT in every copy-pasteable snippet. */
const TOKEN_PLACEHOLDER = '<YOUR_TOKEN>';

/** Env var the Codex config reads the bearer token from. */
const CODEX_TOKEN_ENV = 'CROWI_MCP_PAT';

/** Read-only snippet with a copy button pinned to its top-right corner. */
function CodeBlock({ code }: { code: string }) {
  const { copied, failed, copy } = useCopyFeedback();
  const title = copyFailureMessage(failed) ?? m['me.mcp.copy']();
  return (
    <div className="relative min-w-0">
      <pre className="overflow-x-auto rounded-md border bg-muted p-3 pr-12 text-xs leading-relaxed">
        <code className="font-mono">{code}</code>
      </pre>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="absolute right-1 top-1 bg-muted dark:hover:bg-accent"
        onClick={() => copy(code)}
        title={title}
        aria-label={title}
      >
        {copied ? <Check className="size-4 text-green-600" /> : failed ? <AlertCircle className="size-4 text-destructive" /> : <Copy className="size-4" />}
      </Button>
    </div>
  );
}

/** Message text whose `backticked` parts are commands, paths or values. */
function withInlineCode(text: string): React.ReactNode {
  return text.split('`').map((part, index) =>
    index % 2 === 1 ? (
      <code key={index} className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-foreground [overflow-wrap:anywhere]">
        {part}
      </code>
    ) : (
      part
    ),
  );
}

function Note({ children }: { children: string }) {
  return <p className="text-xs text-muted-foreground">{withInlineCode(children)}</p>;
}

/** Connecting a local tool by approving it in the browser: no token to issue or paste. */
function OAuthClientTabs({ endpoint, readOnly }: { endpoint: string; readOnly: boolean }) {
  const claudeCommand = `claude mcp add --transport http --client-id ${CROWI_MCP_CLIENT_ID} crowi ${endpoint}\nclaude mcp login crowi`;
  const codexCommand = `codex mcp add crowi --url ${endpoint} --oauth-client-id ${CROWI_MCP_CLIENT_ID}`;
  const codexConfig = `[mcp_servers.crowi]\nurl = "${endpoint}"\n\n[mcp_servers.crowi.oauth]\nclient_id = "${CROWI_MCP_CLIENT_ID}"`;
  const grokConfig = `[mcp_servers.crowi]\nurl = "${endpoint}"\n\n[mcp_servers.crowi.oauth]\nclientId = "${CROWI_MCP_CLIENT_ID}"`;
  const openCodeConfig = JSON.stringify({ mcp: { servers: { crowi: { type: 'remote', url: endpoint, oauth: { client_id: CROWI_MCP_CLIENT_ID } } } } }, null, 2);
  const configFirst = (path: string, config: string, loginCommand: string) => (
    <>
      <p className="text-sm text-muted-foreground">{withInlineCode(m['me.mcp.oauth_config_desc']({ path }))}</p>
      <CodeBlock code={config} />
      <p className="text-sm text-muted-foreground">{m['me.mcp.oauth_config_login']()}</p>
      <CodeBlock code={loginCommand} />
      <Note>{m['me.mcp.oauth_note_browser']()}</Note>
    </>
  );
  const commonNotes = (removeCommand: string) => (
    <>
      <Note>{m['me.mcp.oauth_note_browser']()}</Note>
      <Note>{m['me.mcp.oauth_note_update']()}</Note>
      <Note>{m['me.mcp.oauth_note_remove']({ command: removeCommand })}</Note>
    </>
  );

  return (
    <section className="space-y-3">
      <h3 className="text-sm font-medium">{m['me.mcp.oauth_title']()}</h3>
      <p className="text-sm text-muted-foreground">{m['me.mcp.oauth_lead']()}</p>
      {readOnly && <p className="text-sm">{m['me.mcp.read_only_local']()}</p>}
      <Tabs defaultValue="claude" className="space-y-3">
        <TabsList className="h-auto flex-wrap justify-start">
          <TabsTrigger value="claude">
            <ClaudeMark />
            {m['me.mcp.tab_claude']()}
          </TabsTrigger>
          <TabsTrigger value="codex">
            <OpenAiMark />
            {m['me.mcp.tab_codex']()}
          </TabsTrigger>
          <TabsTrigger value="grok">
            <GrokMark />
            Grok Build
          </TabsTrigger>
          <TabsTrigger value="opencode">
            <OpenCodeMark />
            OpenCode
          </TabsTrigger>
        </TabsList>

        <TabsContent value="claude" className="space-y-3">
          <p className="text-sm text-muted-foreground">{m['me.mcp.oauth_claude_desc']()}</p>
          <CodeBlock code={claudeCommand} />
          {commonNotes('claude mcp remove crowi')}
        </TabsContent>

        <TabsContent value="codex" className="space-y-3">
          <p className="text-sm text-muted-foreground">{m['me.mcp.oauth_codex_desc']()}</p>
          <CodeBlock code={codexCommand} />
          <p className="text-sm text-muted-foreground">{withInlineCode(m['me.mcp.oauth_codex_config_desc']())}</p>
          <CodeBlock code={codexConfig} />
          {commonNotes('codex mcp remove crowi')}
        </TabsContent>

        <TabsContent value="grok" className="space-y-3">
          {configFirst('~/.grok/config.toml', grokConfig, 'grok mcp login crowi')}
        </TabsContent>

        <TabsContent value="opencode" className="space-y-3">
          {configFirst('~/.config/opencode/opencode.json', openCodeConfig, 'opencode mcp auth crowi')}
        </TabsContent>
      </Tabs>
    </section>
  );
}

/** The AI services an administrator allowed, each connected by pasting the MCP URL into its custom connector. */
function ExternalServices({ hosts, readOnly }: { hosts: readonly string[]; readOnly: boolean }) {
  return (
    <section className="space-y-3">
      <h3 className="text-sm font-medium">{m['me.mcp.external_title']()}</h3>
      <p className="text-sm text-muted-foreground">{m['me.mcp.external_lead']()}</p>
      <ul className="divide-y rounded-md border text-sm">
        {hosts.map((host) => {
          const name = aiServiceName(host);
          return (
            <li key={host} className="space-y-2 px-3 py-2 [overflow-wrap:anywhere]">
              <div className="flex items-center gap-2">
                <ConnectedAppIcon host={host} />
                {name === null ? (
                  <span className="font-mono">{host}</span>
                ) : (
                  <span>
                    <span className="font-medium">{name}</span> <span className="font-mono text-muted-foreground">{host}</span>
                  </span>
                )}
              </div>
              {host === MUSE_CLIENT_HOST && (
                <>
                  <Note>{m['me.mcp.external_client_id']()}</Note>
                  <CodeBlock code={MUSE_CLIENT_ID} />
                </>
              )}
            </li>
          );
        })}
      </ul>
      <p className="text-sm text-muted-foreground">{m['me.mcp.external_steps']()}</p>
      {readOnly && <p className="text-sm">{m['me.mcp.read_only_external']()}</p>}
    </section>
  );
}

/** Connecting with a personal access token: the only way for a wiki without browser sign-in, CI, attachments and permission proposals. */
function PatInstructions({ endpoint }: { endpoint: string }) {
  const claudeCommand = `claude mcp add --transport http crowi ${endpoint} \\\n  --header "Authorization: Bearer ${TOKEN_PLACEHOLDER}"`;
  const codexCommand = `export ${CODEX_TOKEN_ENV}=${TOKEN_PLACEHOLDER}\ncodex mcp add crowi --url ${endpoint} --bearer-token-env-var ${CODEX_TOKEN_ENV}`;
  const codexConfig = `[mcp_servers.crowi]\nurl = "${endpoint}"\nbearer_token_env_var = "${CODEX_TOKEN_ENV}"`;

  return (
    <div className="space-y-6">
      <p className="text-sm text-muted-foreground">{m['me.mcp.pat_lead']()}</p>
      <section className="space-y-2">
        <h3 className="text-sm font-medium">{m['me.mcp.step_token_title']()}</h3>
        <p className="text-sm text-muted-foreground">{m['me.mcp.step_token_desc']()}</p>
      </section>

      <section className="space-y-3">
        <h3 className="text-sm font-medium">{m['me.mcp.step_client_title']()}</h3>
        <Note>{m['me.mcp.token_placeholder_note']({ placeholder: TOKEN_PLACEHOLDER })}</Note>
        <Tabs defaultValue="claude" className="space-y-3">
          <TabsList>
            <TabsTrigger value="claude">
              <ClaudeMark />
              {m['me.mcp.tab_claude']()}
            </TabsTrigger>
            <TabsTrigger value="codex">
              <OpenAiMark />
              {m['me.mcp.tab_codex']()}
            </TabsTrigger>
          </TabsList>

          <TabsContent value="claude" className="space-y-3">
            <p className="text-sm text-muted-foreground">{m['me.mcp.claude_desc']()}</p>
            <CodeBlock code={claudeCommand} />
            <Note>{m['me.mcp.claude_scope_note']()}</Note>
            <Note>{m['me.mcp.claude_verify_note']()}</Note>
          </TabsContent>

          <TabsContent value="codex" className="space-y-3">
            <p className="text-sm text-muted-foreground">{m['me.mcp.codex_desc']()}</p>
            <CodeBlock code={codexCommand} />
            <Note>{m['me.mcp.codex_env_note']()}</Note>
            <p className="text-sm text-muted-foreground">{withInlineCode(m['me.mcp.codex_config_desc']())}</p>
            <CodeBlock code={codexConfig} />
            <Note>{m['me.mcp.codex_verify_note']()}</Note>
          </TabsContent>
        </Tabs>
      </section>
    </div>
  );
}

export function McpSetupSection() {
  // `McpSetupSection` only ever mounts client-side, after `useProfile()`'s
  // query resolves (the `(auth)` tree has no HydrationBoundary/prefetchQuery,
  // so `page.tsx` renders its `isLoading` branch through both SSR and
  // hydration and only swaps to this section afterwards) — so `window` is
  // always available by the time this runs and a plain call is enough; no
  // SSR/hydration-parity mechanism is needed.
  const endpoint = resolveMcpEndpoint();
  const availability = useMcpOAuthAvailability(endpoint);
  // A failed read only hides the external services; the local tool guidance does not depend on it.
  const { data: connection } = useMcpConnection();
  const readOnly = connection?.scopeCap === 'read';

  const { copied: isEndpointCopied, failed: endpointCopyFailed, copy: copyEndpoint } = useCopyFeedback();
  const endpointCopyTitle = copyFailureMessage(endpointCopyFailed) ?? m['me.mcp.copy']();

  const docsUrl = `https://crowi.wiki/${getLocale() === 'ja' ? 'ja' : 'en'}/docs/guide/mcp`;

  return (
    <div className="space-y-6">
      <div className="space-y-2">
        <Label htmlFor="mcp-endpoint">{m['me.mcp.endpoint_label']()}</Label>
        <div className="flex gap-2">
          <Input id="mcp-endpoint" readOnly value={endpoint} className="min-w-0 font-mono text-sm bg-muted" />
          <Button type="button" variant="outline" size="icon" onClick={() => copyEndpoint(endpoint)} title={endpointCopyTitle} aria-label={endpointCopyTitle}>
            {isEndpointCopied ? (
              <Check className="size-4 text-green-600" />
            ) : endpointCopyFailed ? (
              <AlertCircle className="size-4 text-destructive" />
            ) : (
              <Copy className="size-4" />
            )}
          </Button>
        </div>
      </div>

      {availability === 'checking' && <p className="text-sm text-muted-foreground">{m['me.mcp.checking']()}</p>}

      {availability === 'available' && (
        <>
          <OAuthClientTabs endpoint={endpoint} readOnly={readOnly} />
          {connection && connection.externalHosts.length > 0 && <ExternalServices hosts={connection.externalHosts} readOnly={readOnly} />}
          <details className="rounded-md border p-3">
            <summary className="cursor-pointer text-sm font-medium">{m['me.mcp.pat_summary']()}</summary>
            <div className="mt-4">
              <PatInstructions endpoint={endpoint} />
            </div>
          </details>
        </>
      )}

      {(availability === 'insecure' || availability === 'unavailable') && (
        <>
          <p className="text-sm">{availability === 'insecure' ? m['me.mcp.insecure']() : m['me.mcp.unavailable']()}</p>
          <PatInstructions endpoint={endpoint} />
        </>
      )}

      <a href={docsUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-sm text-primary hover:underline">
        {m['me.mcp.docs_link']()}
        <ExternalLink className="size-3.5" />
      </a>
    </div>
  );
}
