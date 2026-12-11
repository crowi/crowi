'use client';

import { useMemo, useState } from 'react';
import { Loader2, Save, CheckCircle2, AlertTriangle, Play, Copy, Check } from 'lucide-react';
import type {
  PluginConfigResponse,
  PluginField,
  PluginVerificationFailureReason,
  PluginVerificationResult,
  UpdatePluginConfigRequest,
} from '@crowi/api-contract';
import { Button } from '@/components/ui/button';
import { ErrorAlert } from '@/components/ui/error-alert';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { ExternalRoleIdsField } from '@/components/admin/external-role-ids-field';
import { SecretField } from '@/components/admin/secret-field';
import { LinkedIdentitiesExistError, PluginConfigValidationError, useUpdateAdminPluginConfig } from '@/lib/use-admin-plugins';
import { acquireRefreshedToken, apiBaseUrl } from '@/lib/api-client';
import { getAccessToken } from '@/lib/auth-token';
import { m } from '@paraglide/messages.js';

interface PluginConfigFormProps {
  config: PluginConfigResponse;
}

/**
 * Schema-driven config form for a single plugin. Walks the
 * `fields` array (produced server-side from the plugin's Zod
 * configSchema) and renders one input per field, picking the control
 * by `field.kind`. Tracks dirty state per field so the secret-field
 * three-state convention (untouched / cleared / replaced) maps
 * cleanly onto the wire shape.
 */
type SaveOutcome = 'hot-applied' | 'restart-required' | 'reconfigure-failed';

export function PluginConfigForm({ config }: PluginConfigFormProps) {
  const update = useUpdateAdminPluginConfig(config.name);

  const initialState = useMemo(() => deriveInitialState(config), [config]);
  const [state, setState] = useState<FieldState>(initialState);
  // The dirty baseline `state` is compared against. Starts as
  // `initialState` (the server-derived config this component mounted
  // with) but, unlike `initialState`, is also advanced to the just-saved
  // values on every successful save (see `save()`) — it does NOT wait for
  // the `config` prop itself to refetch and echo the new server state
  // back down. A save's own response already tells this component
  // definitively what is now persisted; making the notice's visibility
  // depend on a SEPARATE round-trip (the query invalidation this
  // triggers, then the resulting refetch actually completing) meant a
  // delayed or failed refetch left `dirty` permanently true and the
  // verification notice permanently hidden, even though the save itself
  // had already succeeded.
  const [baseline, setBaseline] = useState<FieldState>(initialState);
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const [savedOutcome, setSavedOutcome] = useState<SaveOutcome | null>(null);
  // feature-plugin-config-live-verification — non-blocking post-save
  // connectivity/permission probe results from the most recent save.
  // Always `[]` (never omitted, see `useUpdateAdminPluginConfig`'s wire
  // normalization) when nothing was verified.
  const [savedVerification, setSavedVerification] = useState<PluginVerificationResult[]>([]);
  const [serverError, setServerError] = useState<string | null>(null);
  const [issues, setIssues] = useState<Map<string, string>>(new Map());
  // Set when a save comes back 409 LINKED_IDENTITIES_EXIST. Holds the exact
  // body that was rejected so confirming re-sends the same values plus the
  // flag, rather than re-deriving from (possibly since-changed) form state.
  const [linkedIdentitiesConfirm, setLinkedIdentitiesConfirm] = useState<{ count: number; body: UpdatePluginConfigRequest } | null>(null);

  // feature-plugin-config-live-verification AC-7 — the save flow is
  // "in-flight" for as long as the mutation is pending OR the
  // linked-identities confirmation dialog it may have opened is still
  // showing. The dialog case matters separately from `isPending`: once
  // the 409 response lands, the mutation itself is settled (not
  // pending) while the operator decides whether to confirm — if editing
  // were allowed during that window, a since-edited field would be
  // silently discarded (the confirm button re-sends the ORIGINAL
  // rejected body) or, worse, `applySaved` would adopt an unsent edit as
  // the new saved baseline once the confirmed save resolves.
  const inFlight = update.isPending || linkedIdentitiesConfirm !== null;

  // Defensive: surface "no config" instead of crashing if the server
  // response shape is unexpected (e.g. stale bundle, transitional
  // error path).
  if (!Array.isArray(config.fields) || config.fields.length === 0) {
    return <p className="text-muted-foreground text-sm">{m['admin.plugins.no_config']()}</p>;
  }

  const dirty = isDirty(state, baseline, config.fields);

  const save = async (body: UpdatePluginConfigRequest) => {
    const response = await update.mutateAsync(body);
    setSavedAt(Date.now());
    setSavedOutcome(deriveOutcome(response));
    setSavedVerification(response.verificationResults ?? []);
    // Clear local "cleared / dirty" markers, and adopt the result as the
    // new dirty baseline — see `baseline`'s own doc for why this doesn't
    // wait on `config` to refetch. The SAME object is correct as both:
    // `applySaved` resets secrets to what the request just persisted, and
    // every other field compares in `isDirty` as the value that was sent
    // (string-array state stays raw text, but is normalized before comparing).
    const next = applySaved(state, config.fields);
    setState(next);
    setBaseline(next);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setServerError(null);
    setIssues(new Map());
    setSavedAt(null);
    setSavedOutcome(null);
    setSavedVerification([]);

    const body = buildRequest(state, config.fields);
    try {
      await save(body);
    } catch (err) {
      if (err instanceof LinkedIdentitiesExistError) {
        setLinkedIdentitiesConfirm({ count: err.count, body });
        return;
      }
      if (err instanceof PluginConfigValidationError) {
        const next = new Map<string, string>();
        for (const issue of err.issues) {
          const key = issue.path.map(String).join('.');
          if (!next.has(key)) next.set(key, issue.message);
        }
        setIssues(next);
      }
      setServerError(err instanceof Error ? err.message : m['admin.plugins.save_failed']());
    }
  };

  const handleConfirmLinkedIdentities = async () => {
    if (!linkedIdentitiesConfirm) return;
    setServerError(null);
    try {
      await save({ ...linkedIdentitiesConfirm.body, confirmLinkedIdentities: true });
      setLinkedIdentitiesConfirm(null);
    } catch (err) {
      setLinkedIdentitiesConfirm(null);
      setServerError(err instanceof Error ? err.message : m['admin.plugins.save_failed']());
    }
  };

  const showSaveNotice = savedAt !== null && !inFlight && !dirty;

  return (
    <form onSubmit={handleSubmit} className="space-y-5">
      {serverError && <ErrorAlert message={serverError} />}

      {config.fields.map((field) => (
        <FieldRow
          key={field.name}
          field={field}
          pluginName={config.name}
          state={state}
          setState={setState}
          issue={issues.get(field.name)}
          disabled={inFlight}
        />
      ))}

      {showSaveNotice && savedVerification.length > 0 && <VerificationNotice results={savedVerification} />}

      <div className="flex items-center justify-end gap-3 pt-2">
        {showSaveNotice && savedOutcome !== null && <SaveOutcomeBadge outcome={savedOutcome} />}
        <Button type="submit" disabled={inFlight || !dirty}>
          {update.isPending ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : <Save className="h-4 w-4 mr-1" />}
          {update.isPending ? m['admin.plugins.save_pending']() : m['admin.plugins.save']()}
        </Button>
      </div>

      <Dialog open={linkedIdentitiesConfirm !== null} onOpenChange={(open) => !open && setLinkedIdentitiesConfirm(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{m['admin.plugins.linked_identities_confirm_title']()}</DialogTitle>
            <DialogDescription>{m['admin.plugins.linked_identities_confirm_body']({ count: linkedIdentitiesConfirm?.count ?? 0 })}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="outline" disabled={update.isPending}>
                {m['admin.plugins.linked_identities_confirm_cancel']()}
              </Button>
            </DialogClose>
            <Button type="button" onClick={handleConfirmLinkedIdentities} disabled={update.isPending}>
              {update.isPending ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : null}
              {update.isPending ? m['admin.plugins.linked_identities_confirm_pending']() : m['admin.plugins.linked_identities_confirm_confirm']()}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </form>
  );
}

interface FieldRowProps {
  field: PluginField;
  pluginName: string;
  state: FieldState;
  setState: React.Dispatch<React.SetStateAction<FieldState>>;
  issue: string | undefined;
  /** feature-plugin-config-live-verification AC-7 — disables every editable control (and the `@action` button) while a save is in flight. */
  disabled: boolean;
}

function FieldRow({ field, pluginName, state, setState, issue, disabled }: FieldRowProps) {
  const description = field.description;
  // Localized label from the plugin's `configI18n` overlay; falls back to the
  // raw schema field name. `field.name` is still the wire key used for ids and
  // state, so only the *display* text switches to `labelDisplay`.
  const labelDisplay = field.label ?? field.name;
  const optional = field.optional ? <span className="text-muted-foreground text-xs ml-2">{m['admin.plugins.field_optional']()}</span> : null;

  // `@action` fields carry no editable value — they exist purely to render a
  // button that POSTs to the plugin's endpoint (e.g. "Generate Slack App
  // manifest") and shows the JSON result. Short-circuit before the value
  // controls so it never renders as a stray text input.
  if (field.action) {
    return <PluginActionButton pluginName={pluginName} action={field.action} description={description} disabled={disabled} />;
  }

  if (field.kind === 'secret') {
    const meta = state.values[field.name] as SecretFieldState | undefined;
    const labelText = field.optional ? `${labelDisplay}  (optional)` : labelDisplay;
    return (
      <div className="space-y-1.5">
        <SecretField
          id={`field-${field.name}`}
          label={labelText}
          value={meta?.draft ?? ''}
          hasValue={Boolean(meta?.serverHasValue)}
          dirty={Boolean(meta?.dirty)}
          clearRequested={Boolean(meta?.clearRequested)}
          onChange={(value) =>
            setState((prev) =>
              updateField(prev, field.name, (cur) => ({ ...(cur as SecretFieldState), draft: value, dirty: value !== '', clearRequested: false })),
            )
          }
          onClearRequested={() =>
            setState((prev) => updateField(prev, field.name, (cur) => ({ ...(cur as SecretFieldState), draft: '', dirty: false, clearRequested: true })))
          }
          onUndoClear={() =>
            setState((prev) => updateField(prev, field.name, (cur) => ({ ...(cur as SecretFieldState), draft: '', dirty: false, clearRequested: false })))
          }
          error={issue}
          disabled={disabled}
        />
        {description && <p className="text-muted-foreground text-xs">{description}</p>}
      </div>
    );
  }

  if (field.kind === 'boolean') {
    const value = Boolean(state.values[field.name]);
    return (
      <div className="flex items-start gap-3">
        <Switch id={`field-${field.name}`} checked={value} onCheckedChange={(v) => setState((prev) => setValue(prev, field.name, v))} disabled={disabled} />
        <div className="space-y-1">
          <Label htmlFor={`field-${field.name}`} className="text-sm font-medium">
            {labelDisplay}
            {optional}
          </Label>
          {description && <p className="text-muted-foreground text-xs">{description}</p>}
          {issue && (
            <p className="text-destructive text-xs" role="alert">
              {issue}
            </p>
          )}
        </div>
      </div>
    );
  }

  if (field.kind === 'enum') {
    const value = (state.values[field.name] as string | undefined) ?? '';
    return (
      <div className="space-y-1.5">
        <Label htmlFor={`field-${field.name}`}>
          {labelDisplay}
          {optional}
        </Label>
        <Select value={value} onValueChange={(v) => setState((prev) => setValue(prev, field.name, v))} name={field.name} disabled={disabled}>
          <SelectTrigger id={`field-${field.name}`} className="w-full max-w-md">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {field.options?.map((opt) => (
              <SelectItem key={opt} value={opt}>
                {opt}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {description && <p className="text-muted-foreground text-xs">{description}</p>}
        {issue && (
          <p className="text-destructive text-xs" role="alert">
            {issue}
          </p>
        )}
      </div>
    );
  }

  if (field.kind === 'string-array') {
    const text = (state.values[field.name] as string | undefined) ?? '';
    const id = `field-${field.name}`;
    const onTextChange = (next: string) => setState((prev) => setValue(prev, field.name, next));
    const label = (
      <>
        {labelDisplay}
        {optional}
      </>
    );
    const textarea = <Textarea id={id} value={text} onChange={(e) => onTextChange(e.target.value)} rows={4} disabled={disabled} />;
    return (
      <div className="space-y-1.5">
        {field.externalRoles ? (
          <ExternalRoleIdsField
            provider={field.externalRoles.provider}
            text={text}
            onTextChange={onTextChange}
            fallback={textarea}
            disabled={disabled}
            id={id}
            label={label}
          />
        ) : (
          <>
            <Label htmlFor={id}>{label}</Label>
            {textarea}
          </>
        )}
        {description && <p className="text-muted-foreground text-xs">{description}</p>}
        {issue && (
          <p className="text-destructive text-xs" role="alert">
            {issue}
          </p>
        )}
      </div>
    );
  }

  // string + number fall through to the same Input (number is text+coerce)
  const isNumber = field.kind === 'number';
  const value = state.values[field.name];
  const display = value === undefined || value === null ? '' : String(value);
  return (
    <div className="space-y-1.5">
      <Label htmlFor={`field-${field.name}`}>
        {labelDisplay}
        {optional}
      </Label>
      <Input
        id={`field-${field.name}`}
        type={isNumber ? 'number' : 'text'}
        value={display}
        onChange={(e) => {
          const raw = e.target.value;
          const next: unknown = isNumber ? (raw === '' ? null : Number(raw)) : raw;
          setState((prev) => setValue(prev, field.name, next));
        }}
        className="max-w-md"
        disabled={disabled}
      />
      {description && (
        <p className="text-muted-foreground text-xs">
          <LinkifiedText text={description} />
        </p>
      )}
      {issue && (
        <p className="text-destructive text-xs" role="alert">
          {issue}
        </p>
      )}
    </div>
  );
}

interface PluginActionButtonProps {
  pluginName: string;
  action: NonNullable<PluginField['action']>;
  /** Localized help text shown under the button; bare URLs are linkified. */
  description?: string;
  /** feature-plugin-config-live-verification AC-7 — disables the button independent of its own `pending` state, while the surrounding form's save is in flight. */
  disabled?: boolean;
}

/**
 * Renders an `@action` button next to (in place of) a config field and
 * executes the plugin's contributed endpoint on click. Plugin routes are
 * NOT on the typed `apiClient` chain (they have no request/response
 * contract), so we fetch the namespaced path directly at
 * `/api/plugins/<name>/<path>` with the admin's bearer token. The
 * response body (e.g. the Slack App manifest JSON) is shown in a dialog
 * with a copy button — the "show + copy" UX the manifest flow needs.
 */
function PluginActionButton({ pluginName, action, description, disabled = false }: PluginActionButtonProps) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const run = async () => {
    setPending(true);
    setError(null);
    try {
      // Plugin action routes sit behind `createJwtAuth`, which is header-only
      // (feature-auth-cookie-fallback-scope) — sending this without the header
      // when the token is momentarily absent used to be rescued by the cookie
      // and now just 401s. Recover through the same single-flight refresh
      // `apiFetch` uses, and fail closed rather than send it headerless.
      const token = getAccessToken() ?? (await acquireRefreshedToken());
      if (!token) {
        throw new Error(m['admin.plugins.action_failed']());
      }
      const headers: Record<string, string> = { 'Content-Type': 'application/json', authorization: `Bearer ${token}` };
      const response = await fetch(`${apiBaseUrl()}/plugins/${pluginName}${action.path}`, {
        method: action.method,
        headers,
      });
      const text = await response.text();
      if (!response.ok) {
        throw new Error(text || m['admin.plugins.action_failed']());
      }
      // Pretty-print JSON responses; fall back to the raw text otherwise.
      setResult(prettyJson(text));
      setCopied(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : m['admin.plugins.action_failed']());
    } finally {
      setPending(false);
    }
  };

  const copy = async () => {
    if (result == null) return;
    await navigator.clipboard.writeText(result);
    setCopied(true);
  };

  return (
    <div className="space-y-1.5">
      <Button type="button" variant="outline" onClick={run} disabled={pending || disabled}>
        {pending ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : <Play className="h-4 w-4 mr-1" />}
        {pending ? m['admin.plugins.action_pending']() : action.label}
      </Button>
      {description && (
        <p className="text-muted-foreground text-xs">
          <LinkifiedText text={description} />
        </p>
      )}
      {error && <ErrorAlert message={error} />}

      <Dialog open={result !== null} onOpenChange={(open) => !open && setResult(null)}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>{m['admin.plugins.action_result_title']({ label: action.label })}</DialogTitle>
            <DialogDescription>{m['admin.plugins.action_result_description']()}</DialogDescription>
          </DialogHeader>
          <Textarea readOnly value={result ?? ''} rows={16} className="font-mono text-xs" />
          <DialogFooter>
            <Button type="button" variant="outline" onClick={copy}>
              {copied ? <Check className="h-4 w-4 mr-1" /> : <Copy className="h-4 w-4 mr-1" />}
              {copied ? m['admin.plugins.action_copied']() : m['admin.plugins.action_copy']()}
            </Button>
            <DialogClose asChild>
              <Button type="button">{m['admin.plugins.action_close']()}</Button>
            </DialogClose>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/**
 * Render help text with bare `http(s)` URLs turned into links (e.g. a
 * plugin's "create your app here → https://…" hint). Plain text otherwise.
 */
function LinkifiedText({ text }: { text: string }) {
  const parts = text.split(/(https?:\/\/[^\s]+)/g);
  return (
    <>
      {parts.map((part, i) =>
        /^https?:\/\//.test(part) ? (
          <a
            key={`${i}:${part}`}
            href={part}
            target="_blank"
            rel="noopener noreferrer"
            className="text-primary underline underline-offset-2 hover:no-underline"
          >
            {part}
          </a>
        ) : (
          <span key={`${i}:${part}`}>{part}</span>
        ),
      )}
    </>
  );
}

/** Pretty-print a JSON string; return the input unchanged when it isn't JSON. */
function prettyJson(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

function deriveOutcome(response: { hotReloaded: boolean; reconfigureFailed: boolean }): SaveOutcome {
  if (response.reconfigureFailed) return 'reconfigure-failed';
  if (response.hotReloaded) return 'hot-applied';
  return 'restart-required';
}

function SaveOutcomeBadge({ outcome }: { outcome: SaveOutcome }) {
  if (outcome === 'reconfigure-failed') {
    return (
      <span className="inline-flex items-center gap-1 text-sm text-amber-700 dark:text-amber-300">
        <AlertTriangle className="h-4 w-4" />
        {m['admin.plugins.save_succeeded_reconfigure_failed']()}
      </span>
    );
  }
  const text = outcome === 'hot-applied' ? m['admin.plugins.save_succeeded_hot_applied']() : m['admin.plugins.save_succeeded_restart_required']();
  return (
    <span className="inline-flex items-center gap-1 text-sm text-emerald-700 dark:text-emerald-300">
      <CheckCircle2 className="h-4 w-4" />
      {text}
    </span>
  );
}

/**
 * feature-plugin-config-live-verification — shows the non-blocking
 * connectivity/permission probe outcome for the plugin(s) affected by the
 * most recent save. Fixed translations only (AC-8: never raw server/SDK
 * text — `results` already carries nothing but `plugin` + `status` +
 * a closed `reason` enum). Always includes the instance-scope caveat
 * (AC-10): this reflects only the api instance that answered the save
 * request, never a cluster-wide aggregate.
 */
function VerificationNotice({ results }: { results: PluginVerificationResult[] }) {
  return (
    <div className="space-y-1 text-sm" role="status">
      {results.map((result) => (
        <p
          key={result.plugin}
          className={
            result.status === 'ok'
              ? 'flex items-center gap-1 text-emerald-700 dark:text-emerald-300'
              : 'flex items-center gap-1 text-amber-700 dark:text-amber-300'
          }
        >
          {result.status === 'ok' ? <CheckCircle2 className="h-4 w-4 shrink-0" /> : <AlertTriangle className="h-4 w-4 shrink-0" />}
          {result.status === 'ok'
            ? m['admin.plugins.verification_ok']({ plugin: result.plugin })
            : m['admin.plugins.verification_failed']({ plugin: result.plugin, reason: verificationReasonText(result.reason) })}
        </p>
      ))}
      <p className="text-muted-foreground text-xs">{m['admin.plugins.verification_instance_scope_note']()}</p>
    </div>
  );
}

function verificationReasonText(reason: PluginVerificationFailureReason): string {
  switch (reason) {
    case 'unreachable':
      return m['admin.plugins.verification_reason_unreachable']();
    case 'auth-failed':
      return m['admin.plugins.verification_reason_auth_failed']();
    case 'resource-missing':
      return m['admin.plugins.verification_reason_resource_missing']();
    case 'write-denied':
      return m['admin.plugins.verification_reason_write_denied']();
    default:
      return m['admin.plugins.verification_reason_unknown']();
  }
}

interface SecretFieldState {
  serverHasValue: boolean;
  draft: string;
  dirty: boolean;
  clearRequested: boolean;
}

interface FieldState {
  values: Record<string, unknown>;
}

function deriveInitialState(config: PluginConfigResponse): FieldState {
  const values: Record<string, unknown> = {};
  if (!Array.isArray(config.fields)) return { values };
  for (const field of config.fields) {
    if (field.kind === 'secret') {
      const meta = config.values[field.name] as { hasValue?: boolean } | undefined;
      const secret: SecretFieldState = {
        serverHasValue: Boolean(meta?.hasValue),
        draft: '',
        dirty: false,
        clearRequested: false,
      };
      values[field.name] = secret;
    } else if (field.kind === 'string-array') {
      // The raw textarea text, not the array: normalizing on every keystroke
      // would drop the empty line Enter just created.
      const stored = (config.values[field.name] ?? field.defaultValue ?? defaultEmptyFor(field)) as string[];
      values[field.name] = stored.join('\n');
    } else {
      values[field.name] = config.values[field.name] ?? field.defaultValue ?? defaultEmptyFor(field);
    }
  }
  return { values };
}

function defaultEmptyFor(field: PluginField): unknown {
  switch (field.kind) {
    case 'boolean':
      return false;
    case 'number':
      return null;
    case 'string-array':
      return [];
    case 'enum':
      return field.options?.[0] ?? '';
    default:
      return '';
  }
}

export function normalizeStringArrayText(text: string): string[] {
  return text
    .split('\n')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function updateField(state: FieldState, name: string, fn: (cur: unknown) => unknown): FieldState {
  return { values: { ...state.values, [name]: fn(state.values[name]) } };
}

function setValue(state: FieldState, name: string, value: unknown): FieldState {
  return { values: { ...state.values, [name]: value } };
}

function buildRequest(state: FieldState, fields: PluginField[]): UpdatePluginConfigRequest {
  const values: Record<string, unknown> = {};
  for (const field of fields) {
    if (field.kind === 'secret') {
      const meta = state.values[field.name] as SecretFieldState;
      if (meta.clearRequested) {
        values[field.name] = '';
      } else if (meta.dirty && meta.draft !== '') {
        values[field.name] = meta.draft;
      }
      // otherwise leave it out of the body so the backend keeps the existing value
    } else if (field.kind === 'string-array') {
      values[field.name] = normalizeStringArrayText(state.values[field.name] as string);
    } else {
      values[field.name] = state.values[field.name];
    }
  }
  return { values };
}

function applySaved(state: FieldState, fields: PluginField[]): FieldState {
  const next: Record<string, unknown> = { ...state.values };
  for (const field of fields) {
    if (field.kind === 'secret') {
      const meta = state.values[field.name] as SecretFieldState;
      const serverHasValue = meta.clearRequested ? false : meta.dirty ? true : meta.serverHasValue;
      next[field.name] = { serverHasValue, draft: '', dirty: false, clearRequested: false } satisfies SecretFieldState;
    }
  }
  return { values: next };
}

function isDirty(state: FieldState, initial: FieldState, fields: PluginField[]): boolean {
  for (const field of fields) {
    if (field.kind === 'secret') {
      const cur = state.values[field.name] as SecretFieldState;
      if (cur.dirty || cur.clearRequested) return true;
    } else if (field.kind === 'string-array') {
      const cur = normalizeStringArrayText(state.values[field.name] as string);
      const init = normalizeStringArrayText(initial.values[field.name] as string);
      if (!shallowEqual(cur, init)) return true;
    } else {
      const cur = state.values[field.name];
      const init = initial.values[field.name];
      if (!shallowEqual(cur, init)) return true;
    }
  }
  return false;
}

function shallowEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }
  return false;
}
