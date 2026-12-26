'use client';

import type { Feed, FeedSchemaResponse } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { getLocale } from '@paraglide/runtime.js';
import { ArrowLeft } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Fragment, type ReactNode, useEffect, useEffectEvent, useId, useMemo, useRef, useState } from 'react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { ErrorAlert } from '@/components/ui/error-alert';
import { FormErrorList } from '@/components/ui/form-error-list';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { NotFoundCard } from '@/components/ui/not-found-card';
import { Textarea } from '@/components/ui/textarea';
import { UnsavedChangesGuard } from '@/components/unsaved-changes/unsaved-changes-guard';
import { type NamedUsers, useKnownUsers } from '@/components/user-picker';
import {
  buildCreateFeedPayload,
  buildOverwriteFeedPayload,
  buildUpdateFeedPayload,
  descriptionOf,
  type FeedFormCondition,
  type FeedFormDefinition,
  type FeedFormFields,
  type FeedLocalizedValidation,
  feedFormHasRoles,
  feedFormKey,
  hasGoneUser,
  hasUnavailableRoleIssue,
  hasUnsendableAudience,
  hasUnsendableRole,
  isGoneUser,
  isUnsendableFeedRow,
  keywordFailureMessage,
  keywordStateOf,
  localizeFeedValidationErrors,
  newConditionId,
  parseFeedValidationDetails,
  selectableRole,
  serializeFeedDefinition,
  toFeedAudienceForm,
  toFeedFormDefinition,
  toFeedRequestDefinition,
  validateFeedForm,
} from '@/lib/feed-definition';
import { decideRemoteFeed } from '@/lib/feed-edit-sync';
import { notify } from '@/lib/notify';
import { useAuth } from '@/lib/use-auth';
import {
  FeedForbiddenError,
  FeedNotFoundError,
  FeedUnavailableError,
  FeedValidationError,
  FeedVersionConflictError,
  useCreateFeed,
  useFeedPreview,
  useFeedSchema,
  useOwnFeedCount,
  useUpdateFeed,
} from '@/lib/use-feeds';
import { usePageTitle } from '@/lib/use-page-title';
import { cn } from '@/lib/utils';
import { FeedAddConditionBar, type FeedAddConditionKind } from './feed-add-condition-bar';
import { FeedAiHint } from './feed-ai-hint';
import { FeedConditionRow, FeedPeopleChips, type FeedRoleChoices } from './feed-condition-row';
import { FeedConflictDialog } from './feed-conflict-dialog';
import { FeedPreview } from './feed-preview';

const PREVIEW_DEBOUNCE_MS = 1200;
const HEADING = 'text-[17px] font-semibold';

export type FeedBuilderProps = { mode: 'create' } | { mode: 'edit'; feed: Feed };

type Section = 'match' | 'exclude';
type Snapshot = Parameters<typeof buildUpdateFeedPayload>[0] & { id: string };
/** What the form was loaded from, which is what a change is measured against. */
type Baseline = { snapshot: Snapshot | null; version: number; fields: FeedFormFields; form: FeedFormDefinition };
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

function baselineOf(feed: Feed | undefined): Baseline {
  if (!feed) {
    return {
      snapshot: null,
      version: 0,
      fields: { name: '', description: '', visibility: 'private', audience: toFeedAudienceForm(undefined) },
      form: emptyForm(),
    };
  }
  const audience = toFeedAudienceForm(feed.audience);
  const snapshot: Snapshot = {
    id: feed.id,
    name: feed.name,
    description: descriptionOf(feed.description ?? ''),
    visibility: feed.visibility,
    audience,
    definition: feed.definition,
  };
  return {
    snapshot,
    version: feed.version,
    fields: { name: feed.name, description: feed.description ?? '', visibility: feed.visibility, audience },
    form: toFeedFormDefinition(feed.definition).definition,
  };
}

/** Every user the server named in the definition and the audience, so the pickers can show them. */
function namedUsersOf(feed: Feed | undefined): NamedUsers {
  const named: Record<string, NamedUsers[string]> = {};
  const clauses = [...(feed?.definition.match ?? []), ...(feed?.definition.exclude ?? [])];
  const users = [...clauses.flatMap((clause) => ('users' in clause && clause.users) || []), ...(feed?.audience?.users ?? [])];
  for (const user of users) {
    named[user.id] = { name: user.name, username: user.username, ...(user.deleted ? { deleted: true as const } : {}) };
  }
  return named;
}

/** The control a refused save sends the focus to. */
const invalidControl = (form: HTMLFormElement | null) => form?.querySelector<HTMLElement>('[aria-invalid="true"], [data-error-focus]');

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
    help: useId(),
    nameError: useId(),
    descriptionError: useId(),
    visibilityError: useId(),
    audienceError: useId(),
    definitionError: useId(),
    blocked: useId(),
  };
  const { limits, conditions, withinUnits } = schema;
  // A list that could not be read again may name roles the reader no longer has.
  const catalog = schemaFailed ? undefined : schema;
  const roleChoices: FeedRoleChoices = { catalog, pending: schemaPending, failed: schemaFailed, retry: refetchSchema };

  const latest = props.mode === 'edit' ? props.feed : undefined;
  // A later read of the feed does not replace what is being edited; see `adopt`.
  const [base, setBase] = useState(() => baselineOf(latest));
  const { snapshot } = base;
  const [fields, setFields] = useState<FeedFormFields>(base.fields);
  const [form, setForm] = useState<FeedFormDefinition>(base.form);
  const [named, setNamed] = useState(() => namedUsersOf(latest));
  const { resolve, remember } = useKnownUsers(named);

  const [errors, setErrors] = useState<FeedLocalizedValidation>(NO_ERRORS);
  const [saveFailure, setSaveFailure] = useState<SaveFailure | null>(null);
  const [keywordFailure, setKeywordFailure] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState({ text: '', count: 0 });
  const [focusInvalid, setFocusInvalid] = useState(0);
  // A save was asked for while the changed conditions cannot be sent.
  const [blockedSave, setBlockedSave] = useState(false);
  const [focusBlocked, setFocusBlocked] = useState(0);
  // The feed as it is now, when a save was refused for being made over an older copy.
  const [conflict, setConflict] = useState<Feed | null>(null);
  // Counts the copies taken in from elsewhere, each of which is told of once.
  const [applied, setApplied] = useState(0);

  const formRef = useRef<HTMLFormElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const saveRef = useRef<HTMLButtonElement>(null);
  const focusAfterConflict = useRef<'save' | 'name' | 'invalid'>('save');
  const rowRefs = useRef(new Map<string, HTMLElement>());
  const addRefs = useRef<Record<Section, HTMLDivElement | null>>({ match: null, exclude: null });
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
  const allRows = [...form.match, ...form.exclude];
  const hasKeyword = allRows.some((row) => row.kind === 'text');
  const keywordBlocked = !locked && hasKeyword && keywordState.unavailableReason !== undefined;
  const blocked = !locked && (converted.blockedByDeletedUser || converted.blockedByHiddenRole || keywordBlocked);
  // A new feed has no saved conditions to keep, so there the row errors stop the save instead.
  const detailsOnly = locked || (blocked && snapshot !== null);
  const deletedUserInRows = !locked && allRows.some(hasGoneUser);
  const hiddenRoleInRows = !locked && allRows.some((row) => hasUnsendableRole(row, catalog));
  const lockedRowBlocks = !locked && converted.blockedInLockedRow;

  const baseKey = useMemo(() => feedFormKey(base.fields, base.form), [base]);
  const formKey = useMemo(() => feedFormKey(fields, form), [fields, form]);
  const conditionsChanged = useMemo(() => feedFormKey(base.fields, form) !== baseKey, [base, form, baseKey]);
  const conditionsUnsendable = snapshot !== null && blocked && conditionsChanged;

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

  const firstAddButton = (section: Section) => addRefs.current[section]?.querySelector<HTMLButtonElement>('button:not(:disabled)');

  useEffect(() => {
    if (focusInvalid === 0) return;
    (invalidControl(formRef.current) ?? firstAddButton('match'))?.focus();
  }, [focusInvalid]);

  // Also an effect because a save chosen in the leave dialog runs while the dialog still traps the focus.
  useEffect(() => {
    if (focusBlocked === 0) return;
    formRef.current?.querySelector<HTMLElement>('[data-condition-blocked] [data-remove-condition]')?.focus();
  }, [focusBlocked]);

  useEffect(() => {
    const next = focusAfterRemove.current;
    if (!next) return;
    focusAfterRemove.current = null;
    const element = next.rowId ? rowRefs.current.get(next.rowId)?.querySelector<HTMLElement>('[data-remove-condition]') : firstAddButton(next.section);
    element?.focus();
  }, [form]);

  useEffect(() => {
    const row = addedRow.current ? rowRefs.current.get(addedRow.current) : null;
    row?.querySelector<HTMLElement>('input:not([type="hidden"]), [role="combobox"], [data-add-value]')?.focus();
    addedRow.current = null;
  }, [form]);

  const clearFeedback = () => {
    setSaveFailure(null);
    setKeywordFailure(null);
  };

  const changeFields = (patch: Partial<FeedFormFields>) => {
    setFields((current) => ({ ...current, ...patch }));
    for (const key of Object.keys(patch)) touched.current.add(key);
    setErrors((current) => {
      const next = { ...current.fieldErrors };
      for (const key of Object.keys(patch)) delete next[key as keyof FeedFormFields];
      // What was wrong with the audience says nothing once another visibility is chosen.
      if ('visibility' in patch) delete next.audience;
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
    setFocusInvalid((count) => count + 1);
  };

  const requestPreview = (cursor?: string) => {
    if (!previewDefinition) return;
    cancelDebounce();
    void request(previewDefinition, cursor, { auto: false });
  };

  const payload = useMemo(
    () => (snapshot ? buildUpdateFeedPayload(snapshot, form, fields, limits, catalog, keywordBlocked) : null),
    [snapshot, form, fields, limits, catalog, keywordBlocked],
  );
  const saving = create.isPending || update.isPending;
  const saved = create.isSuccess || update.isSuccess;
  const dirty = !saved && formKey !== baseKey;

  const remoteDecision = saving || saved ? 'none' : decideRemoteFeed({ remote: latest, baseVersion: base.version, dirty });

  const adopt = (source: Feed) => {
    const next = baselineOf(source);
    setBase(next);
    setFields(next.fields);
    setForm(next.form);
    setNamed((current) => ({ ...current, ...namedUsersOf(source) }));
    setErrors(NO_ERRORS);
    clearFeedback();
    setBlockedSave(false);
    announce(m['feeds.sync.applied']());
    setApplied((count) => count + 1);
  };

  // Adjusted while rendering: with no draft there is nothing to show of the old copy, not even for one frame.
  if (latest && remoteDecision === 'apply') adopt(latest);

  // The toast is an effect of its own, since `adopt` also runs while rendering.
  useEffect(() => {
    if (applied > 0) notify.info(m['feeds.sync.applied']());
  }, [applied]);

  // What was typed belonged to the copy that has been replaced.
  useEffect(() => {
    touched.current.clear();
  }, [base]);

  const loadIncoming = () => {
    if (!latest) return;
    adopt(latest);
    nameRef.current?.focus();
  };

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
    } else if (error instanceof FeedVersionConflictError && error.currentFeed) {
      focusAfterConflict.current = 'save';
      setConflict(error.currentFeed);
    } else setSaveFailure('failed');
  };

  /** `overwriteVersion` is set when the reader chose to replace the newer copy with everything the form shows. */
  const submit = (overwriteVersion?: number) => {
    if (saving || saved) return;
    // Sending the details alone here would drop the changed conditions without a word.
    if (conditionsUnsendable) {
      setErrors(validateFeedForm(form, limits, conditions, catalog, { detailsOnly: true, fields }));
      clearFeedback();
      setBlockedSave(true);
      setFocusBlocked((count) => count + 1);
      return;
    }
    const result = validateFeedForm(form, limits, conditions, catalog, { detailsOnly, fields });
    // An overwrite sends the audience whether or not it changed, and a new feed sends it as a whole.
    const sendsAudience = fields.visibility === 'restricted' && (!snapshot || overwriteVersion !== undefined || payload?.audience !== undefined);
    const audienceBlocked = sendsAudience && hasUnsendableAudience(fields.audience, catalog);
    if (!result.valid || audienceBlocked) {
      const audienceErrors = audienceBlocked ? { audience: m['feeds.builder.audience_not_saveable']() } : {};
      // The conflict dialog hands the focus back as it closes, after the errors are on screen.
      if (overwriteVersion !== undefined) focusAfterConflict.current = 'invalid';
      showInvalid({ ...result, fieldErrors: { ...result.fieldErrors, ...audienceErrors } });
      return;
    }
    setErrors(NO_ERRORS);
    clearFeedback();
    const options = {
      onSuccess: (data: { feed: { id: string } }) => {
        notify.info(m['feeds.builder.save_success']());
        router.push(`/_feeds/${data.feed.id}`);
      },
      onError: onFailure,
    };
    if (!snapshot) create.mutate(buildCreateFeedPayload(form, fields, limits, catalog), options);
    else if (overwriteVersion !== undefined) {
      update.mutate({ ...buildOverwriteFeedPayload(form, fields, limits, catalog, keywordBlocked), version: overwriteVersion }, options);
    } else if (payload) update.mutate({ ...payload, version: base.version }, options);
  };
  const save = () => submit();

  const overwrite = () => {
    if (!conflict) return;
    setConflict(null);
    submit(conflict.version);
  };

  const loadConflict = () => {
    if (!conflict) return;
    focusAfterConflict.current = 'name';
    adopt(conflict);
    setConflict(null);
  };

  if (saveFailure === 'not_found') {
    return <NotFoundCard title={m['feeds.view.not_found_title']()} body={m['feeds.view.not_found_body']()} />;
  }

  const showBlocked = blockedSave && conditionsUnsendable;
  let keywordAddBlocked = keywordState.unavailableReason;
  if (hasKeyword) keywordAddBlocked = m['feeds.builder.keyword_duplicate']();
  else if (schemaFailed) keywordAddBlocked ??= m['feeds.builder.keyword_unchecked']();
  const rows = (name: Section): ReactNode =>
    form[name].map((row, index) => (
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
        blockedDescribedBy={showBlocked && isUnsendableFeedRow(row, catalog, keywordBlocked) ? ids.blocked : undefined}
        onChange={(next) => changeCondition(name, next)}
        onRemove={() => removeCondition(name, index)}
        onLeave={() => leaveRow(row.id)}
        excluding={name === 'exclude'}
      />
    ));
  const addBar = (name: Section, label: string): ReactNode => (
    <FeedAddConditionBar
      ref={(element) => {
        addRefs.current[name] = element;
      }}
      label={label}
      conditions={conditions}
      present={form[name].map((row) => {
        if (row.kind !== 'locked') return row.kind;
        const raw = row.raw as { field?: unknown } | null;
        return typeof raw?.field === 'string' ? raw.field : '';
      })}
      limitReached={allRows.length >= limits.maxConditions}
      maxConditions={limits.maxConditions}
      describedBy={name === 'match' && fieldErrors.definition ? ids.definitionError : undefined}
      keyword={name === 'match' ? { disabledReason: keywordAddBlocked } : undefined}
      variant={name === 'match' ? 'buttons' : 'menu'}
      onAdd={(kind) => addCondition(name, kind)}
    />
  );

  const fieldError = (id: string, message: string | undefined) =>
    message && (
      <p id={id} className="text-sm text-destructive">
        {message}
      </p>
    );

  const rolesDisclosed = fields.visibility !== 'private' && feedFormHasRoles(form);
  // Japanese sentences are written without a space between them.
  const sentences = (...parts: string[]) => parts.join(getLocale() === 'ja' ? '' : ' ');
  const visibilityOptions = [
    { value: 'private' as const, label: m['feeds.builder.visibility_private']() },
    {
      value: 'restricted' as const,
      label: m['feeds.builder.visibility_restricted'](),
      help: sentences(m['feeds.builder.visibility_restricted_help'](), m['feeds.builder.disclosure_restricted']()),
    },
    {
      value: 'workspace' as const,
      label: m['feeds.builder.visibility_workspace'](),
      help: sentences(m['feeds.builder.visibility_workspace_help'](), m['feeds.builder.disclosure']()),
    },
  ];

  const audienceError = fieldErrors.audience;
  const audienceUnsendable = hasUnsendableAudience(fields.audience, catalog);
  const audienceFields = (
    <div role="group" aria-label={m['feeds.builder.visibility_restricted']()} className="min-w-0 space-y-1.5 py-1 pl-[25px]">
      {audienceUnsendable && (
        <Alert>
          <AlertDescription>{m['feeds.builder.audience_blocked_banner']()}</AlertDescription>
        </Alert>
      )}
      <FeedPeopleChips
        users={fields.audience.users}
        roles={fields.audience.roles}
        limits={limits}
        totalLimit={limits.maxAudience}
        addLabel={m['feeds.builder.people_roles_add']()}
        aria={audienceError ? { 'aria-invalid': true, 'aria-describedby': ids.audienceError } : {}}
        resolve={resolve}
        remember={remember}
        roleChoices={roleChoices}
        invalidRole={!!audienceError && fields.audience.roles.some((ref) => !selectableRole(catalog, ref))}
        invalidPerson={!!audienceError && fields.audience.users.some((slot) => slot.user !== null && isGoneUser(slot.user))}
        onUsersChange={(users) => changeFields({ audience: { ...fields.audience, users } })}
        onRolesChange={(roles) => changeFields({ audience: { ...fields.audience, roles } })}
      />
      {fieldError(ids.audienceError, audienceError)}
    </div>
  );

  const feedHref = snapshot ? `/_feeds/${snapshot.id}` : '/_feeds';

  return (
    <>
      {/* Everything that can take focus leaves room for the sticky save bar when it is scrolled into view. */}
      <form
        ref={formRef}
        noValidate
        onSubmit={(event) => event.preventDefault()}
        className="min-w-0 space-y-3 [&_a]:scroll-mb-28 [&_button]:scroll-mb-28 [&_input]:scroll-mb-28 [&_textarea]:scroll-mb-28 [&_[tabindex]]:scroll-mb-28"
      >
        <Link href={feedHref} className="inline-flex max-w-full items-start gap-1 text-sm text-muted-foreground hover:text-foreground">
          <ArrowLeft className="mt-0.5 size-4 shrink-0" aria-hidden />
          <span className="min-w-0 [overflow-wrap:anywhere]">
            {snapshot ? m['feeds.builder.back_to_feed']({ name: snapshot.name }) : m['feeds.builder.back_to_list']()}
          </span>
        </Link>

        {/* Edits made after the payload was sent would be lost when the save moves to the feed. */}
        <fieldset disabled={saving || saved} className="min-w-0 space-y-[26px]">
          <div className="space-y-4">
            <h1 className="text-2xl font-semibold">{snapshot ? m['feeds.builder.edit_title']() : m['feeds.builder.new_title']()}</h1>
            <FormErrorList errors={summary.length > 0 ? [m['feeds.builder.validation_summary'](), ...summary] : []} />
            <FeedAiHint />
          </div>

          <section className="grid min-w-0 gap-x-4 gap-y-3 md:grid-cols-2">
            <div className="min-w-0 space-y-1">
              <Label htmlFor={ids.name}>{m['feeds.builder.name']()}</Label>
              <Input
                ref={nameRef}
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
                rows={1}
                className="min-h-9 min-w-0 [overflow-wrap:anywhere]"
                placeholder={m['feeds.builder.description_placeholder']()}
                value={fields.description}
                onChange={(event) => changeFields({ description: event.target.value })}
                onBlur={() => leaveField('description')}
                aria-invalid={fieldErrors.description ? true : undefined}
                aria-describedby={fieldErrors.description ? ids.descriptionError : undefined}
              />
              {fieldError(ids.descriptionError, fieldErrors.description)}
            </div>
          </section>

          <section className="min-w-0 space-y-2.5">
            <h2 className={HEADING}>{locked ? m['feeds.builder.conditions']() : m['feeds.builder.match_heading']()}</h2>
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
              <div className="min-w-0 divide-y rounded-lg border bg-card *:first:rounded-t-[inherit] *:last:rounded-b-[inherit]">
                {rows('match')}
                {addBar('match', m['feeds.builder.add_condition']())}
              </div>
            )}
          </section>

          {!locked && (
            <section className="min-w-0 space-y-2.5">
              <h2 className={HEADING}>{m['feeds.builder.exclude_heading']()}</h2>
              <div className="min-w-0 divide-y rounded-lg border bg-card *:first:rounded-t-[inherit] *:last:rounded-b-[inherit]">
                {rows('exclude')}
                {addBar('exclude', m['feeds.builder.exclude_add']())}
              </div>
            </section>
          )}
          <div role="status" aria-live="polite" className="sr-only">
            <span key={announcement.count}>{announcement.text}</span>
          </div>

          <fieldset className="min-w-0">
            <legend className={cn(HEADING, 'mb-2.5')}>{m['feeds.builder.visibility']()}</legend>
            {visibilityOptions.map((option) => {
              const disclosesRoles = option.value === fields.visibility && rolesDisclosed;
              const helpId = `${ids.help}-${option.value}`;
              return (
                <Fragment key={option.value}>
                  <label className="flex items-start gap-[9px] py-[3px] text-sm">
                    <input
                      type="radio"
                      name={ids.visibility}
                      className="mt-0.5 size-4 shrink-0 accent-primary"
                      value={option.value}
                      checked={fields.visibility === option.value}
                      onChange={() => changeFields({ visibility: option.value })}
                      aria-label={option.label}
                      aria-invalid={fieldErrors.visibility ? true : undefined}
                      aria-describedby={
                        [option.help ? helpId : '', disclosesRoles ? ids.disclosure : '', fieldErrors.visibility ? ids.visibilityError : '']
                          .filter(Boolean)
                          .join(' ') || undefined
                      }
                    />
                    <span className="min-w-0">
                      <span className="block">{option.label}</span>
                      {option.help && (
                        <span id={helpId} className="block text-xs leading-[21px] text-muted-foreground">
                          {option.help}
                        </span>
                      )}
                      {disclosesRoles && (
                        <span role="note" id={ids.disclosure} className="mt-1 block text-xs leading-[21px] text-muted-foreground">
                          {m['feeds.builder.disclosure_roles']()}
                        </span>
                      )}
                    </span>
                  </label>
                  {option.value === 'restricted' && fields.visibility === 'restricted' && audienceFields}
                </Fragment>
              );
            })}
            {fieldError(ids.visibilityError, fieldErrors.visibility)}
          </fieldset>

          <div className="min-w-0 space-y-3">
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
          {showBlocked && (
            <p id={ids.blocked} role="alert" className="text-sm text-destructive">
              {m['feeds.builder.conditions_not_saveable']()}
            </p>
          )}
          <div className="flex flex-wrap items-center justify-end gap-2">
            <div role="status" className="mr-auto">
              {remoteDecision === 'notice' && (
                <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 text-sm">
                  <span className="min-w-0">{m['feeds.builder.updated_notice']()}</span>
                  <Button type="button" variant="outline" size="sm" className="h-auto min-h-8 max-w-full whitespace-normal" onClick={loadIncoming}>
                    {m['feeds.builder.updated_load']()}
                  </Button>
                </div>
              )}
            </div>
            <Button asChild variant="outline">
              <Link href={feedHref}>{m['feeds.builder.cancel']()}</Link>
            </Button>
            {/* Not a submit button: Enter in a field would press it and save half-written conditions, for everyone when the feed is shared. */}
            <Button ref={saveRef} type="button" onClick={save} disabled={saving || saved || (snapshot !== null && payload === null && !conditionsUnsendable)}>
              {saving ? m['feeds.builder.saving']() : detailsOnly && !conditionsUnsendable ? m['feeds.builder.save_details']() : m['feeds.builder.save']()}
            </Button>
          </div>
        </div>
      </form>
      <UnsavedChangesGuard dirty={dirty} onSave={save} isSaving={saving} />
      <FeedConflictDialog
        open={conflict !== null}
        onKeepEditing={() => setConflict(null)}
        onLoad={loadConflict}
        onOverwrite={overwrite}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (focusAfterConflict.current === 'invalid') invalidControl(formRef.current)?.focus();
          else (focusAfterConflict.current === 'name' ? nameRef : saveRef).current?.focus();
        }}
      />
    </>
  );
}
