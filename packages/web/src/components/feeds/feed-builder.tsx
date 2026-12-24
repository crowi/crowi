'use client';

import type { Feed, FeedSchemaResponse, FeedVisibility } from '@crowi/api-contract';
import { m } from '@paraglide/messages.js';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { type ReactNode, useEffect, useEffectEvent, useId, useMemo, useRef, useState } from 'react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { ErrorAlert } from '@/components/ui/error-alert';
import { FormErrorList } from '@/components/ui/form-error-list';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { NotFoundCard } from '@/components/ui/not-found-card';
import { Textarea } from '@/components/ui/textarea';
import { type NamedUsers, useKnownUsers } from '@/components/user-picker';
import {
  buildCreateFeedPayload,
  buildUpdateFeedPayload,
  type FeedFormCondition,
  type FeedFormDefinition,
  type FeedLocalizedValidation,
  hasUnavailableRoleIssue,
  hasUnsendableRole,
  isGoneUser,
  keywordFailureMessage,
  keywordStateOf,
  localizeFeedValidationErrors,
  newConditionId,
  parseFeedValidationDetails,
  serializeFeedDefinition,
  toFeedFormDefinition,
  toFeedRequestDefinition,
  validateFeedForm,
} from '@/lib/feed-definition';
import { notify } from '@/lib/notify';
import { useAuth } from '@/lib/use-auth';
import {
  FeedForbiddenError,
  FeedNotFoundError,
  FeedUnavailableError,
  FeedValidationError,
  useCreateFeed,
  useFeedPreview,
  useFeedSchema,
  useOwnFeedCount,
  useUpdateFeed,
} from '@/lib/use-feeds';
import { usePageTitle } from '@/lib/use-page-title';
import { type FeedAddConditionKind, FeedAddConditionMenu } from './feed-add-condition-menu';
import { FeedConditionRow, type FeedRoleChoices } from './feed-condition-row';
import { FeedPreview } from './feed-preview';

const PREVIEW_DEBOUNCE_MS = 1200;

export type FeedBuilderProps = { mode: 'create' } | { mode: 'edit'; feed: Feed };

type Section = 'match' | 'exclude';
type Fields = { name: string; description: string; visibility: FeedVisibility };
type SaveFailure = 'forbidden' | 'unavailable' | 'failed' | 'not_found';

const NO_ERRORS: FeedLocalizedValidation = { formErrors: [], fieldErrors: {}, rowErrors: {} };

function newCondition(kind: FeedAddConditionKind): FeedFormCondition {
  const id = newConditionId();
  const time = { id, within: { n: '', unit: 'd' as const }, after: '', before: '' };
  switch (kind) {
    case 'path':
      return { id, kind, op: 'prefix', values: [''] };
    case 'author':
      return { id, kind, users: [{ id: newConditionId(), user: null }], viewer: false, roles: [] };
    case 'lastUpdater':
      return { id, kind, users: [{ id: newConditionId(), user: null }], viewer: false };
    case 'updatedWithin':
      return { ...time, kind: 'updatedAt', start: 'within' };
    case 'createdAt':
    case 'updatedAt':
      return { ...time, kind, start: 'none' };
    case 'depth':
      return { id, kind, min: '', max: '' };
    case 'type':
      return { id, kind, in: [] };
    case 'text':
      return { id, kind, query: '' };
  }
}

const emptyForm = (): FeedFormDefinition => ({
  schemaVersion: 1,
  sort: { by: 'updatedAt', dir: 'desc' },
  match: [newCondition('path')],
  exclude: [],
  lockedDefinition: false,
});

/** Every user the server named in the definition, so the pickers can show them. */
function namedUsersOf(feed: Feed | undefined): NamedUsers {
  const named: Record<string, NamedUsers[string]> = {};
  for (const clause of [...(feed?.definition.match ?? []), ...(feed?.definition.exclude ?? [])]) {
    for (const user of ('users' in clause && clause.users) || []) {
      named[user.id] = { name: user.name, username: user.username, ...(user.deleted ? { deleted: true as const } : {}) };
    }
  }
  return named;
}

export function FeedBuilder(props: FeedBuilderProps) {
  const schema = useFeedSchema();
  const { user } = useAuth();
  usePageTitle(props.mode === 'create' ? m['feeds.builder.new_title']() : m['feeds.builder.edit_title']());

  if (!schema.data || !user) {
    return schema.error ? (
      <ErrorAlert message={m['feeds.list.error']()} onRetry={() => void schema.refetch()} />
    ) : (
      <p role="status" className="text-sm text-muted-foreground">
        {m['feeds.builder.loading']()}
      </p>
    );
  }
  // The draft and the preview are local state, which switching accounts in another tab does not clear by itself.
  return (
    <FeedBuilderForm
      key={user.id}
      {...props}
      schema={schema.data}
      schemaPending={schema.isFetching}
      schemaFailed={schema.isError}
      refetchSchema={() => void schema.refetch()}
    />
  );
}

function FeedBuilderForm({
  schema,
  schemaPending,
  schemaFailed,
  refetchSchema,
  ...props
}: FeedBuilderProps & { schema: FeedSchemaResponse; schemaPending: boolean; schemaFailed: boolean; refetchSchema: () => void }) {
  const router = useRouter();
  const ids = {
    name: useId(),
    description: useId(),
    visibility: useId(),
    disclosure: useId(),
    nameError: useId(),
    descriptionError: useId(),
    visibilityError: useId(),
    definitionError: useId(),
  };
  const { limits, conditions, withinUnits } = schema;
  // A list that could not be read again may name roles the reader no longer has.
  const catalog = schemaFailed ? undefined : schema;
  const roleChoices: FeedRoleChoices = { catalog, pending: schemaPending, failed: schemaFailed, retry: refetchSchema };

  // Taken once: a refetch of the feed must not overwrite what is being edited.
  const [snapshot] = useState(() => {
    if (props.mode === 'create') return null;
    const { feed } = props;
    return { id: feed.id, name: feed.name, description: feed.description ?? null, visibility: feed.visibility, definition: feed.definition };
  });
  const [fields, setFields] = useState<Fields>(() => ({
    name: snapshot?.name ?? '',
    description: snapshot?.description ?? '',
    visibility: snapshot?.visibility ?? 'private',
  }));
  const [form, setForm] = useState<FeedFormDefinition>(() => (snapshot ? toFeedFormDefinition(snapshot.definition).definition : emptyForm()));
  const [named] = useState(() => namedUsersOf(props.mode === 'edit' ? props.feed : undefined));
  const { resolve, remember } = useKnownUsers(named);

  const [errors, setErrors] = useState<FeedLocalizedValidation>(NO_ERRORS);
  const [previewInvalid, setPreviewInvalid] = useState(false);
  const [saveFailure, setSaveFailure] = useState<SaveFailure | null>(null);
  const [keywordFailure, setKeywordFailure] = useState<string | null>(null);
  const [excludeOpen, setExcludeOpen] = useState(() => form.exclude.length > 0);
  const [announcement, setAnnouncement] = useState({ text: '', count: 0 });
  const [focusInvalid, setFocusInvalid] = useState(0);

  const formRef = useRef<HTMLFormElement>(null);
  const rowRefs = useRef(new Map<string, HTMLElement>());
  const addRefs = useRef<Record<Section, HTMLButtonElement | null>>({ match: null, exclude: null });
  const touched = useRef(new Set<string>());
  const addedRow = useRef<string | null>(null);
  // Applied after the removal has rendered: the add button it may target is disabled until then.
  const focusAfterRemove = useRef<{ rowId: string | null; section: Section } | null>(null);
  const debounce = useRef<ReturnType<typeof setTimeout> | null>(null);

  const own = useOwnFeedCount();
  const create = useCreateFeed();
  const update = useUpdateFeed(snapshot?.id ?? '');
  const { state: preview, request, reset } = useFeedPreview();

  const converted = useMemo(() => toFeedRequestDefinition(form, catalog), [form, catalog]);
  const locked = form.lockedDefinition;
  const keywordState = keywordStateOf(conditions);
  const hasKeyword = [...form.match, ...form.exclude].some((row) => row.kind === 'text');
  const keywordBlocked = !locked && hasKeyword && keywordState.unavailableReason !== undefined;
  const blocked = !locked && (converted.blockedByDeletedUser || converted.blockedByHiddenRole || keywordBlocked);
  // A new feed has no saved conditions to keep, so there the row errors stop the save instead.
  const detailsOnly = locked || (blocked && snapshot !== null);
  const deletedUserInRows =
    !locked &&
    [...form.match, ...form.exclude].some(
      (row) => (row.kind === 'author' || row.kind === 'lastUpdater') && row.users.some((s) => s.user && isGoneUser(s.user)),
    );
  const hiddenRoleInRows = !locked && [...form.match, ...form.exclude].some((row) => hasUnsendableRole(row, catalog));
  const lockedRowBlocks = !locked && converted.blockedInLockedRow;

  const eligible = !detailsOnly && !blocked && validateFeedForm(form, limits, conditions, catalog).valid;
  const previewDefinition = eligible ? converted.definition : null;
  const previewKey = previewDefinition ? serializeFeedDefinition(previewDefinition) : null;
  const cancelDebounce = () => {
    if (debounce.current !== null) clearTimeout(debounce.current);
    debounce.current = null;
  };

  useEffect(() => {
    reset();
    if (previewKey === null) return;
    // Rebuilt from the key, which is the definition itself, so the effect runs only when that changes.
    debounce.current = setTimeout(() => {
      void request(JSON.parse(previewKey), undefined, { auto: true });
    }, PREVIEW_DEBOUNCE_MS);
    return () => {
      if (debounce.current !== null) clearTimeout(debounce.current);
    };
  }, [previewKey, request, reset]);

  const ownCount = own.data?.count ?? (props.mode === 'create' ? limits.maxFeedsPerOwner : 0);
  const previewErrors = useMemo(
    () =>
      preview.validation ? localizeFeedValidationErrors(preview.validation, form, limits, ownCount, catalog, preview.error?.keywordUnavailableCode) : NO_ERRORS,
    [preview.validation, preview.error, form, limits, ownCount, catalog],
  );

  const onRoleRefused = useEffectEvent(() => refetchSchema());
  useEffect(() => {
    if (preview.validation && (hasUnavailableRoleIssue(preview.validation) || preview.error?.keywordUnavailableCode)) onRoleRefused();
  }, [preview.validation, preview.error]);
  const fieldErrors = { ...previewErrors.fieldErrors, ...errors.fieldErrors };
  const rowErrors = { ...previewErrors.rowErrors, ...errors.rowErrors };
  const summary = [...new Set([...Object.values(fieldErrors), ...Object.values(rowErrors), ...errors.formErrors, ...previewErrors.formErrors])].filter(
    (message): message is string => !!message,
  );

  useEffect(() => {
    if (focusInvalid === 0) return;
    const invalid = formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"], [data-error-focus]');
    (invalid ?? addRefs.current.match)?.focus();
  }, [focusInvalid]);

  useEffect(() => {
    const next = focusAfterRemove.current;
    if (!next) return;
    focusAfterRemove.current = null;
    const element = next.rowId ? rowRefs.current.get(next.rowId)?.querySelector<HTMLElement>('[data-remove-condition]') : addRefs.current[next.section];
    element?.focus();
  }, [form]);

  const clearFeedback = () => {
    setPreviewInvalid(false);
    setSaveFailure(null);
    setKeywordFailure(null);
  };

  const changeFields = (patch: Partial<Fields>) => {
    setFields((current) => ({ ...current, ...patch }));
    for (const key of Object.keys(patch)) touched.current.add(key);
    setErrors((current) => {
      const next = { ...current.fieldErrors };
      for (const key of Object.keys(patch)) delete next[key as keyof Fields];
      return { ...current, fieldErrors: next, formErrors: [] };
    });
    clearFeedback();
  };

  const clearRowErrors = (id?: string) => {
    setErrors((current) => {
      const rows = { ...current.rowErrors };
      if (id) delete rows[id];
      // A key holding `undefined` would still overwrite the preview's error when the two are merged.
      const rest = { ...current.fieldErrors };
      delete rest.definition;
      return { formErrors: [], fieldErrors: rest, rowErrors: rows };
    });
    clearFeedback();
  };

  const announce = (text: string) => setAnnouncement((current) => ({ text, count: current.count + 1 }));

  const addCondition = (section: Section, kind: FeedAddConditionKind) => {
    const row = newCondition(kind);
    setForm((current) => ({ ...current, [section]: [...current[section], row] }));
    clearRowErrors();
    announce(m['feeds.builder.condition_added']());
    addedRow.current = row.id;
  };

  const focusAddedRow = () => {
    const row = addedRow.current ? rowRefs.current.get(addedRow.current) : null;
    row?.querySelector<HTMLElement>('input:not([type="hidden"]), [role="combobox"]')?.focus();
    addedRow.current = null;
  };

  const removeCondition = (section: Section, index: number) => {
    const removed = form[section][index];
    const previous = form[section][index - 1];
    setForm((current) => ({ ...current, [section]: current[section].filter((row) => row.id !== removed.id) }));
    clearRowErrors(removed.id);
    announce(m['feeds.builder.condition_removed']());
    focusAfterRemove.current = { rowId: previous?.id ?? null, section };
  };

  const changeCondition = (section: Section, next: FeedFormCondition) => {
    touched.current.add(next.id);
    setForm((current) => ({ ...current, [section]: current[section].map((row) => (row.id === next.id ? next : row)) }));
    clearRowErrors(next.id);
  };

  const leaveField = (key: 'name' | 'description') => {
    if (!touched.current.has(key)) return;
    const result = validateFeedForm(form, limits, conditions, catalog, { detailsOnly: true, fields });
    setErrors((current) => {
      const next = { ...current.fieldErrors };
      const message = result.fieldErrors[key];
      if (message) next[key] = message;
      else delete next[key];
      return { ...current, fieldErrors: next };
    });
  };

  const leaveRow = (id: string) => {
    if (!touched.current.has(id)) return;
    const message = validateFeedForm(form, limits, conditions, catalog).rowErrors[id];
    if (message) setErrors((current) => ({ ...current, rowErrors: { ...current.rowErrors, [id]: message } }));
  };

  const showInvalid = (result: FeedLocalizedValidation) => {
    setErrors(result);
    if (form.exclude.some((row) => result.rowErrors[row.id])) setExcludeOpen(true);
    setFocusInvalid((count) => count + 1);
  };

  const requestPreview = (cursor?: string) => {
    if (!previewDefinition) return;
    cancelDebounce();
    void request(previewDefinition, cursor, { auto: false });
  };

  const onPreview = () => {
    const result = validateFeedForm(form, limits, conditions, catalog);
    if (!result.valid) {
      showInvalid(result);
      setPreviewInvalid(true);
      return;
    }
    setErrors(NO_ERRORS);
    setPreviewInvalid(false);
    requestPreview();
  };

  const payload = useMemo(
    () => (snapshot ? buildUpdateFeedPayload(snapshot, form, fields, limits, catalog, keywordBlocked) : null),
    [snapshot, form, fields, limits, catalog, keywordBlocked],
  );
  const saving = create.isPending || update.isPending;
  const saved = create.isSuccess || update.isSuccess;

  const onFailure = (error: unknown) => {
    if (error instanceof FeedValidationError) {
      const issues = parseFeedValidationDetails({ fieldErrors: error.fieldErrors ?? {}, formErrors: error.formErrors ?? [] });
      if (hasUnavailableRoleIssue(issues) || error.keywordUnavailableCode) refetchSchema();
      const result = localizeFeedValidationErrors(issues, form, limits, ownCount, catalog, error.keywordUnavailableCode);
      showInvalid(issues.length > 0 ? result : { ...result, formErrors: [m['feeds.validation.generic']()] });
    } else if (error instanceof FeedForbiddenError) setSaveFailure('forbidden');
    else if (error instanceof FeedNotFoundError) setSaveFailure('not_found');
    else if (error instanceof FeedUnavailableError) {
      setKeywordFailure(keywordFailureMessage(error.keywordUnavailableCode) ?? null);
      setSaveFailure('unavailable');
    } else setSaveFailure('failed');
  };

  const save = () => {
    if (saving || saved) return;
    const result = validateFeedForm(form, limits, conditions, catalog, { detailsOnly, fields });
    if (!result.valid) {
      showInvalid(result);
      return;
    }
    setErrors(NO_ERRORS);
    setSaveFailure(null);
    setKeywordFailure(null);
    const options = {
      onSuccess: (data: { feed: { id: string } }) => {
        notify.info(m['feeds.builder.save_success']());
        router.push(`/_feeds/${data.feed.id}`);
      },
      onError: onFailure,
    };
    if (!snapshot) create.mutate(buildCreateFeedPayload(form, fields, limits, catalog), options);
    else if (payload) update.mutate(payload, options);
  };

  if (saveFailure === 'not_found') {
    return <NotFoundCard title={m['feeds.view.not_found_title']()} body={m['feeds.view.not_found_body']()} />;
  }

  const total = form.match.length + form.exclude.length;
  let keywordAddBlocked = keywordState.unavailableReason;
  if (hasKeyword) keywordAddBlocked = m['feeds.builder.keyword_duplicate']();
  else if (schemaFailed) keywordAddBlocked ??= m['feeds.builder.keyword_unchecked']();
  const section = (name: Section, addLabel: string): ReactNode => (
    <>
      {form[name].map((row, index) => (
        <FeedConditionRow
          key={row.id}
          ref={(element) => {
            if (element) rowRefs.current.set(row.id, element);
            else rowRefs.current.delete(row.id);
          }}
          row={row}
          limits={limits}
          withinUnits={withinUnits}
          resolve={resolve}
          remember={remember}
          roleChoices={roleChoices}
          keywordUnavailableReason={keywordState.unavailableReason}
          error={rowErrors[row.id]}
          onChange={(next) => changeCondition(name, next)}
          onRemove={() => removeCondition(name, index)}
          onLeave={() => leaveRow(row.id)}
        />
      ))}
      <FeedAddConditionMenu
        conditions={conditions}
        disabled={total >= limits.maxConditions}
        label={addLabel}
        describedBy={name === 'match' && fieldErrors.definition ? ids.definitionError : undefined}
        keyword={name === 'match' ? { disabledReason: keywordAddBlocked } : undefined}
        onAdd={(kind) => addCondition(name, kind)}
        onAdded={focusAddedRow}
        triggerRef={(element) => {
          addRefs.current[name] = element;
        }}
      />
    </>
  );

  const fieldError = (id: string, message: string | undefined) =>
    message && (
      <p id={id} className="text-sm text-destructive">
        {message}
      </p>
    );

  const visibilityOptions = [
    { value: 'private' as const, label: m['feeds.builder.visibility_private'](), help: m['feeds.builder.visibility_private_help']() },
    { value: 'workspace' as const, label: m['feeds.builder.visibility_workspace'](), help: m['feeds.builder.visibility_workspace_help']() },
  ];

  return (
    // Everything that can take focus leaves room for the sticky save bar when it is scrolled into view.
    <form
      ref={formRef}
      noValidate
      onSubmit={(event) => event.preventDefault()}
      className="min-w-0 space-y-6 [&_a]:scroll-mb-28 [&_button]:scroll-mb-28 [&_input]:scroll-mb-28 [&_summary]:scroll-mb-28 [&_textarea]:scroll-mb-28 [&_[tabindex]]:scroll-mb-28"
    >
      {/* Edits made after the payload was sent would be lost when the save moves to the feed. */}
      <fieldset disabled={saving || saved} className="min-w-0 space-y-6">
        <h1 className="text-2xl font-semibold">{snapshot ? m['feeds.builder.edit_title']() : m['feeds.builder.new_title']()}</h1>

        <FormErrorList errors={summary.length > 0 ? [m['feeds.builder.validation_summary'](), ...summary] : []} />

        <section className="min-w-0 space-y-4">
          <h2 className="text-lg font-semibold">{m['feeds.builder.basic']()}</h2>
          <div className="min-w-0 space-y-1">
            <Label htmlFor={ids.name}>{m['feeds.builder.name']()}</Label>
            <Input
              id={ids.name}
              className="min-w-0 [overflow-wrap:anywhere]"
              autoComplete="off"
              placeholder={m['feeds.builder.name_placeholder']()}
              value={fields.name}
              onChange={(event) => changeFields({ name: event.target.value })}
              onBlur={() => leaveField('name')}
              aria-invalid={fieldErrors.name ? true : undefined}
              aria-describedby={fieldErrors.name ? ids.nameError : undefined}
            />
            {fieldError(ids.nameError, fieldErrors.name)}
          </div>
          <div className="min-w-0 space-y-1">
            <Label htmlFor={ids.description}>{m['feeds.builder.description']()}</Label>
            <Textarea
              id={ids.description}
              className="min-w-0 [overflow-wrap:anywhere]"
              placeholder={m['feeds.builder.description_placeholder']()}
              value={fields.description}
              onChange={(event) => changeFields({ description: event.target.value })}
              onBlur={() => leaveField('description')}
              aria-invalid={fieldErrors.description ? true : undefined}
              aria-describedby={fieldErrors.description ? ids.descriptionError : undefined}
            />
            {fieldError(ids.descriptionError, fieldErrors.description)}
          </div>
          <fieldset className="min-w-0 space-y-2">
            <legend className="text-sm font-medium">{m['feeds.builder.visibility']()}</legend>
            {visibilityOptions.map((option) => (
              <label key={option.value} className="flex items-start gap-2 text-sm">
                <input
                  type="radio"
                  name={ids.visibility}
                  className="mt-0.5 size-4 shrink-0"
                  value={option.value}
                  checked={fields.visibility === option.value}
                  onChange={() => changeFields({ visibility: option.value })}
                  aria-label={option.label}
                  aria-invalid={fieldErrors.visibility ? true : undefined}
                  aria-describedby={[
                    `${ids.visibility}-${option.value}-help`,
                    option.value === 'workspace' && fields.visibility === 'workspace' ? ids.disclosure : '',
                    fieldErrors.visibility ? ids.visibilityError : '',
                  ]
                    .filter(Boolean)
                    .join(' ')}
                />
                <span className="min-w-0">
                  <span className="block font-medium">{option.label}</span>
                  <span id={`${ids.visibility}-${option.value}-help`} className="block text-muted-foreground">
                    {option.help}
                  </span>
                </span>
              </label>
            ))}
            {fields.visibility === 'workspace' && (
              <Alert role="note" id={ids.disclosure}>
                <AlertDescription>{m['feeds.builder.disclosure']()}</AlertDescription>
              </Alert>
            )}
            {fieldError(ids.visibilityError, fieldErrors.visibility)}
          </fieldset>
        </section>

        <section className="min-w-0 space-y-4">
          <h2 className="text-lg font-semibold">{m['feeds.builder.conditions']()}</h2>
          {deletedUserInRows && (
            <Alert>
              <AlertDescription>
                <p>{m['feeds.builder.deleted_user_banner']()}</p>
                <p>{m['feeds.builder.deleted_user_details_only']()}</p>
              </AlertDescription>
            </Alert>
          )}
          {hiddenRoleInRows && (
            <Alert>
              <AlertDescription>{m['feeds.builder.role_blocked_banner']()}</AlertDescription>
            </Alert>
          )}
          {keywordBlocked && snapshot !== null && (
            <Alert>
              <AlertDescription>{m['feeds.builder.keyword_blocked_banner']()}</AlertDescription>
            </Alert>
          )}
          {lockedRowBlocks && (
            <Alert>
              <AlertDescription>{m['feeds.builder.locked_blocked_banner']()}</AlertDescription>
            </Alert>
          )}
          {fieldError(ids.definitionError, fieldErrors.definition)}

          {locked ? (
            <p className="rounded-md border p-3 text-sm">{m['feeds.builder.locked_definition']()}</p>
          ) : (
            <>
              <div className="min-w-0 space-y-3">
                <h3 className="text-sm font-medium">{m['feeds.builder.match_heading']()}</h3>
                {section('match', m['feeds.builder.add_condition']())}
              </div>
              <details className="min-w-0" open={excludeOpen} onToggle={(event) => setExcludeOpen(event.currentTarget.open)}>
                <summary className="cursor-pointer text-sm font-medium">{m['feeds.builder.exclude_toggle']()}</summary>
                <div className="min-w-0 space-y-3 pt-3">
                  <h3 className="text-sm font-medium">{m['feeds.builder.exclude_heading']()}</h3>
                  {form.exclude.length === 0 && <p className="text-sm text-muted-foreground">{m['feeds.builder.exclude_empty']()}</p>}
                  {section('exclude', m['feeds.builder.exclude_add']())}
                </div>
              </details>
            </>
          )}
          <div role="status" aria-live="polite" className="sr-only">
            <span key={announcement.count}>{announcement.text}</span>
          </div>
        </section>

        <div className="min-w-0 space-y-3">
          <Button type="button" variant="outline" disabled={detailsOnly} onClick={onPreview}>
            {m['feeds.builder.preview']()}
          </Button>
          {previewInvalid && (
            <p role="status" className="text-sm text-destructive">
              {m['feeds.builder.preview_invalid']()}
            </p>
          )}
          {hasKeyword && keywordState.lagMs > 0 && (
            <p className="text-xs text-muted-foreground">{m['feeds.view.keyword_lag']({ seconds: Math.ceil(keywordState.lagMs / 1000) })}</p>
          )}
          <FeedPreview state={preview} definitionKey={previewKey} onRequestMore={requestPreview} onRetry={() => requestPreview(preview.failedCursor)} />
        </div>
      </fieldset>

      <div className="sticky bottom-0 space-y-2 border-t bg-background py-3">
        {saveFailure === 'forbidden' && <ErrorAlert message={m['feeds.builder.forbidden']()} />}
        {saveFailure === 'unavailable' && <ErrorAlert message={keywordFailure ?? m['feeds.view.timeout']()} />}
        {saveFailure === 'failed' && <ErrorAlert message={m['feeds.builder.save_error']()} onRetry={save} />}
        <p className="text-xs text-muted-foreground">{m['feeds.builder.unsaved_note']()}</p>
        <div className="flex flex-wrap justify-end gap-2">
          <Button asChild variant="outline">
            <Link href={snapshot ? `/_feeds/${snapshot.id}` : '/_feeds'}>{m['feeds.builder.cancel']()}</Link>
          </Button>
          {/* Not a submit button: Enter in a field would press it and save half-written conditions, for everyone when the feed is shared. */}
          <Button type="button" onClick={save} disabled={saving || saved || (snapshot !== null && payload === null)}>
            {saving ? m['feeds.builder.saving']() : detailsOnly ? m['feeds.builder.save_details']() : m['feeds.builder.save']()}
          </Button>
        </div>
      </div>
    </form>
  );
}
