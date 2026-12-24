'use client';

import { AutocompleteRequestSchema, FeedPathOpSchema, type FeedSchemaResponse, SearchPageTypeSchema } from '@crowi/api-contract';
import { m } from '@paraglide/messages.js';
import { X } from 'lucide-react';
import { type FocusEvent, type Ref, useEffect, useId, useRef, useState } from 'react';
import { OptionSelect } from '@/components/page-access/binding-row-parts';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { type ResolvedUser, UserPicker } from '@/components/user-picker';
import {
  displayRoleName,
  type FeedFormCondition,
  type FeedFormUserSlot,
  type FeedRoleCatalogInput,
  fromLocalDateTimeInput,
  isGoneUser,
  newConditionId,
  rolesAvailable,
  selectableRole,
  toLocalDateTimeInput,
} from '@/lib/feed-definition';
import { FIELD_LABELS, PATH_MODE_LABELS, TYPE_LABELS, UNIT_LABELS } from '@/lib/feed-labels';
import { useDebouncedValue } from '@/lib/use-debounced-value';
import { usePagePathCandidates } from '@/lib/use-page-path-candidates';
import { memberDirectorySource, type PickerUser } from '@/lib/user-picker-sources';

const SUGGESTION_DEBOUNCE_MS = 300;
const SUGGESTION_LIMIT = 25;
// A path condition may be longer than the lookup accepts.
const SUGGESTION_QUERY_MAX = AutocompleteRequestSchema.shape.q.maxLength ?? 0;

type Limits = FeedSchemaResponse['limits'];
type RowOf<K extends FeedFormCondition['kind']> = Extract<FeedFormCondition, { kind: K }>;

/** The roles an author condition can name, and how fetching them is going. */
export type FeedRoleChoices = {
  catalog: FeedRoleCatalogInput;
  pending: boolean;
  failed: boolean;
  retry: () => void;
};

/** What a control needs to be tied to the row's error message. */
type ErrorAria = { 'aria-invalid'?: true; 'aria-describedby'?: string };

export interface FeedConditionRowProps {
  row: FeedFormCondition;
  limits: Limits;
  withinUnits: FeedSchemaResponse['withinUnits'];
  resolve: (id: string) => ResolvedUser;
  remember: (user: PickerUser) => void;
  roleChoices: FeedRoleChoices;
  /** Why the keyword cannot be evaluated, which disables its input. */
  keywordUnavailableReason?: string;
  error?: string;
  onChange: (row: FeedFormCondition) => void;
  onRemove: () => void;
  /** The focus left the row, so what was typed into it can be judged. */
  onLeave?: () => void;
  ref?: Ref<HTMLFieldSetElement>;
}

/**
 * Removing a value, a person or a role unmounts the button that had the focus. It goes to the previous remove button, or
 * to the add control, or, when that is disabled, to whatever can still take it in the list or the row.
 */
function useFocusAfterRemove() {
  const listRef = useRef<HTMLDivElement>(null);
  const removedAt = useRef<number | null>(null);

  useEffect(() => {
    const index = removedAt.current;
    if (index === null) return;
    removedAt.current = null;
    const list = listRef.current;
    const removes = list?.querySelectorAll<HTMLElement>('[data-remove-value]');
    const target =
      removes?.[index - 1] ??
      list?.querySelector<HTMLElement>('[data-add-value]:not(:disabled), [data-add-role] [role="combobox"]:not(:disabled)') ??
      removes?.[0] ??
      list?.closest('fieldset')?.querySelector<HTMLElement>('[data-remove-condition]');
    target?.focus();
  });

  return {
    listRef,
    removing: (index: number) => {
      removedAt.current = index;
    },
  };
}

export function FeedPathValueInput({
  value,
  onChange,
  removable,
  onRemove,
  maxLength,
  aria,
}: {
  value: string;
  onChange: (value: string) => void;
  removable: boolean;
  onRemove: () => void;
  maxLength: number;
  aria: ErrorAria;
}) {
  const id = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [focused, setFocused] = useState(false);
  // The query the list was closed on, by picking from it or by Escape.
  const [picked, setPicked] = useState<string | null>(null);
  const query = useDebouncedValue(value, SUGGESTION_DEBOUNCE_MS);
  const enabled = focused && query.startsWith('/') && query !== picked && query.length <= Math.min(maxLength, SUGGESTION_QUERY_MAX);
  const { data } = usePagePathCandidates(query, { enabled });
  const suggestions = enabled && data ? [...new Set([...data.prefixes, ...data.existingPaths])].slice(0, SUGGESTION_LIMIT) : [];

  const onBlur = (event: FocusEvent<HTMLDivElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false);
  };

  return (
    <div
      className="relative min-w-0"
      onFocus={(event) => {
        if (event.target === inputRef.current) setFocused(true);
      }}
      onBlur={onBlur}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && enabled) setPicked(query);
      }}
    >
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2">
        <Label htmlFor={id} className="sr-only">
          {m['feeds.builder.path_value']()}
        </Label>
        <Input
          ref={inputRef}
          id={id}
          type="text"
          autoComplete="off"
          spellCheck={false}
          className="min-w-0 [overflow-wrap:anywhere]"
          value={value}
          onChange={(event) => onChange(event.target.value)}
          {...aria}
        />
        {removable ? (
          <Button type="button" variant="ghost" size="icon-sm" aria-label={m['feeds.builder.path_remove']()} data-remove-value onClick={onRemove}>
            <X />
          </Button>
        ) : (
          <span />
        )}
      </div>
      {enabled && data && (
        // Laid over what follows, so that closing it does not move the control being clicked. Not every browser
        // focuses a clicked button, hence the cancelled mousedown: the input keeps the focus and the list stays.
        <div
          role="group"
          aria-label={m['feeds.builder.path_suggestions']()}
          className="absolute inset-x-0 top-full z-20 mt-1 flex max-h-60 min-w-0 flex-wrap gap-1 overflow-y-auto rounded-md border bg-popover p-2 text-popover-foreground shadow-md"
          onMouseDown={(event) => event.preventDefault()}
        >
          {suggestions.length === 0 ? (
            <p className="text-xs text-muted-foreground">{m['feeds.builder.path_no_suggestions']()}</p>
          ) : (
            suggestions.map((suggestion) => (
              <Button
                key={suggestion}
                type="button"
                variant="secondary"
                size="sm"
                className="h-auto max-w-full whitespace-normal text-left [overflow-wrap:anywhere]"
                onClick={() => {
                  setPicked(suggestion);
                  onChange(suggestion);
                  inputRef.current?.focus();
                }}
              >
                {suggestion}
              </Button>
            ))
          )}
        </div>
      )}
    </div>
  );
}

function PathFields({ row, limits, aria, onChange }: { row: RowOf<'path'>; limits: Limits; aria: ErrorAria; onChange: (row: FeedFormCondition) => void }) {
  // Value rows have no identity of their own, so they are keyed by one that stays with them as siblings are removed.
  const [keys, setKeys] = useState(() => row.values.map(() => newConditionId()));
  const setValues = (values: string[]) => onChange({ ...row, values });
  const { listRef, removing } = useFocusAfterRemove();

  return (
    <div ref={listRef} className="min-w-0 space-y-2">
      <OptionSelect
        label={m['feeds.builder.path_mode']()}
        value={row.op}
        options={FeedPathOpSchema.options.map((op) => ({ value: op, label: PATH_MODE_LABELS[op]() }))}
        onChange={(op) => onChange({ ...row, op: FeedPathOpSchema.parse(op) })}
      />
      {row.values.map((value, index) => (
        <FeedPathValueInput
          key={keys[index]}
          value={value}
          maxLength={limits.maxPathValueLength}
          aria={aria}
          removable={row.values.length > 1}
          onChange={(next) => setValues(row.values.map((v, i) => (i === index ? next : v)))}
          onRemove={() => {
            removing(index);
            setKeys(keys.filter((_, i) => i !== index));
            setValues(row.values.filter((_, i) => i !== index));
          }}
        />
      ))}
      <Button
        type="button"
        variant="ghost"
        size="sm"
        data-add-value
        disabled={row.values.length >= limits.maxValuesPerCondition}
        onClick={() => {
          setKeys([...keys, newConditionId()]);
          setValues([...row.values, '']);
        }}
      >
        {m['feeds.builder.path_add']()}
      </Button>
      <p className="text-xs text-muted-foreground">{m['feeds.builder.path_help']()}</p>
    </div>
  );
}

export function FeedPeopleFields({
  row,
  limits,
  aria,
  resolve,
  remember,
  onChange,
}: {
  row: RowOf<'author' | 'lastUpdater'>;
  limits: Limits;
  aria: ErrorAria;
  resolve: (id: string) => ResolvedUser;
  remember: (user: PickerUser) => void;
  onChange: (row: FeedFormCondition) => void;
}) {
  const viewerHelpId = useId();
  const { listRef, removing } = useFocusAfterRemove();
  const taken = new Set(row.users.flatMap((slot) => (slot.user ? [slot.user.id] : [])));
  const setSlots = (users: FeedFormUserSlot[]) => onChange({ ...row, users });
  const pick = (slotId: string, user: PickerUser | null) => {
    if (user) remember(user);
    setSlots(
      row.users.map((slot) =>
        slot.id === slotId
          ? { ...slot, user: user ? { id: user._id, username: user.username, name: user.name, ...(user.deleted ? { deleted: true as const } : {}) } : null }
          : slot,
      ),
    );
  };

  return (
    <div ref={listRef} className="min-w-0 space-y-2">
      <p className="text-xs text-muted-foreground">{m['feeds.builder.people_or']()}</p>
      <label className="flex items-start gap-2 text-sm">
        <input
          type="checkbox"
          className="mt-0.5 size-4 shrink-0"
          checked={row.viewer}
          onChange={(event) => onChange({ ...row, viewer: event.target.checked })}
          {...aria}
          aria-describedby={[viewerHelpId, aria['aria-describedby']].filter(Boolean).join(' ')}
        />
        <span className="min-w-0">{m['feeds.builder.viewer']()}</span>
      </label>
      <p id={viewerHelpId} className="text-xs text-muted-foreground">
        {m['feeds.builder.viewer_help']()}
      </p>
      {row.users.map((slot, index) => {
        const gone = slot.user !== null && isGoneUser(slot.user);
        return (
          <div key={slot.id} className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-2">
            {gone ? (
              <div className="min-w-0 space-y-2">
                <span className="inline-flex rounded-full bg-muted px-2 py-0.5 text-xs font-medium">{m['feeds.builder.deleted_user_chip']()}</span>
                <UserPicker
                  source={memberDirectorySource}
                  value=""
                  resolve={resolve}
                  takenIds={taken}
                  ariaLabel={m['feeds.builder.people_add']()}
                  onChange={(user) => user && pick(slot.id, user)}
                />
              </div>
            ) : (
              <UserPicker
                source={memberDirectorySource}
                value={slot.user?.id ?? ''}
                resolve={resolve}
                takenIds={taken}
                ariaLabel={m['feeds.builder.people_add']()}
                onChange={(user) => pick(slot.id, user)}
              />
            )}
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={m['feeds.builder.remove_user']()}
              data-remove-value
              onClick={() => {
                removing(index);
                setSlots(row.users.filter((other) => other.id !== slot.id));
              }}
            >
              <X />
            </Button>
          </div>
        );
      })}
      <Button
        type="button"
        variant="ghost"
        size="sm"
        data-add-value
        disabled={row.users.length >= limits.maxValuesPerCondition}
        onClick={() => setSlots([...row.users, { id: newConditionId(), user: null }])}
      >
        {m['feeds.builder.people_add']()}
      </Button>
    </div>
  );
}

export function FeedRoleFields({
  row,
  limits,
  choices,
  aria,
  invalidRole,
  onChange,
}: {
  row: RowOf<'author'>;
  limits: Limits;
  choices: FeedRoleChoices;
  aria: ErrorAria;
  /** The row's error is about its roles, not its people. */
  invalidRole: boolean;
  onChange: (row: FeedFormCondition) => void;
}) {
  const { catalog, pending, failed, retry } = choices;
  const { listRef, removing } = useFocusAfterRemove();
  const available = rolesAvailable(catalog);
  const selected = new Set(row.roles.flatMap((ref) => ('id' in ref ? [ref.id] : [])));
  const options = available
    ? (catalog?.roles ?? []).filter((role) => !selected.has(role.id)).map((role) => ({ value: role.id, label: displayRoleName(role.name) }))
    : [];
  const full = row.roles.length >= limits.maxValuesPerCondition;
  const disabled = pending || failed || full || options.length === 0;
  // A disabled select takes no focus, so a role error then leads to the chip that has to be removed.
  const unselectable = row.roles.findIndex((ref) => !selectableRole(catalog, ref));
  const chipToFix = invalidRole && disabled ? Math.max(unselectable, 0) : -1;

  return (
    <div ref={listRef} role="group" aria-label={m['feeds.roles.label']()} className="min-w-0 space-y-2">
      {row.roles.length > 0 && (
        <ul className="flex min-w-0 flex-wrap gap-1">
          {row.roles.map((ref, index) => {
            const current = selectableRole(catalog, ref);
            // Without a list to check against, the name the feed was read with is all there is to show.
            const stored = catalog === undefined && 'name' in ref ? ref.name : undefined;
            const name = current?.name ?? stored;
            const label = name === undefined ? m['feeds.roles.hidden']() : displayRoleName(name);
            return (
              <li
                // A stored condition may repeat a role, so the id alone is not a key.
                key={`${index}-${'id' in ref ? ref.id : 'hidden'}`}
                className="inline-flex max-w-full items-center gap-1 rounded-full bg-muted py-0.5 pl-3 text-sm"
              >
                <span className="min-w-0 [overflow-wrap:anywhere]">{label}</span>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={m['feeds.roles.remove']({ name: label })}
                  data-remove-value
                  {...(index === chipToFix ? { 'data-error-focus': true, 'aria-describedby': aria['aria-describedby'] } : {})}
                  onClick={() => {
                    removing(index);
                    onChange({ ...row, roles: row.roles.filter((_, i) => i !== index) });
                  }}
                >
                  <X />
                </Button>
              </li>
            );
          })}
        </ul>
      )}
      <div data-add-role>
        <OptionSelect
          label={m['feeds.roles.add']()}
          placeholder={m['feeds.roles.add']()}
          value=""
          options={options}
          disabled={disabled}
          aria={chipToFix === -1 ? aria : { 'aria-describedby': aria['aria-describedby'] }}
          onChange={(id) => {
            const role = catalog?.roles.find((candidate) => candidate.id === id);
            if (role && !selected.has(id)) onChange({ ...row, roles: [...row.roles, { id: role.id, name: role.name }] });
          }}
        />
      </div>
      {failed && (
        <div className="flex flex-wrap items-center gap-2">
          <p role="status" className="text-sm text-destructive">
            {m['feeds.roles.load_error']()}
          </p>
          <Button type="button" variant="outline" size="sm" disabled={pending} onClick={retry}>
            {m['common.retry']()}
          </Button>
        </div>
      )}
      {!failed && catalog && !available && <p className="text-xs text-muted-foreground">{m['feeds.roles.unavailable']()}</p>}
      {!failed && available && catalog?.roles.length === 0 && <p className="text-xs text-muted-foreground">{m['feeds.roles.empty']()}</p>}
    </div>
  );
}

function DateTimeField({ label, iso, aria, onChange }: { label: string; iso: string; aria: ErrorAria; onChange: (iso: string) => void }) {
  const id = useId();
  return (
    <div className="min-w-0 space-y-1">
      <Label htmlFor={id}>{label}</Label>
      <Input
        id={id}
        type="datetime-local"
        step={1}
        className="min-w-0"
        value={toLocalDateTimeInput(iso)}
        onChange={(event) => onChange(fromLocalDateTimeInput(event.target.value))}
        {...aria}
      />
    </div>
  );
}

export function FeedTimeFields({
  row,
  withinUnits,
  aria,
  onChange,
}: {
  row: RowOf<'createdAt' | 'updatedAt'>;
  withinUnits: FeedSchemaResponse['withinUnits'];
  aria: ErrorAria;
  onChange: (row: FeedFormCondition) => void;
}) {
  const numberId = useId();

  return (
    <div className="min-w-0 space-y-2">
      <OptionSelect
        label={m['feeds.builder.time_start']()}
        value={row.start}
        options={[
          { value: 'none', label: m['feeds.builder.time_start_none']() },
          { value: 'within', label: m['feeds.builder.time_start_within']() },
          { value: 'after', label: m['feeds.builder.time_start_after']() },
        ]}
        onChange={(start) => onChange({ ...row, start: start as RowOf<'updatedAt'>['start'] })}
      />
      {row.start === 'within' && (
        <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] items-end gap-2">
          <div className="min-w-0 space-y-1">
            <Label htmlFor={numberId}>{m['feeds.builder.time_number']()}</Label>
            <Input
              id={numberId}
              type="text"
              inputMode="numeric"
              value={row.within.n}
              onChange={(event) => onChange({ ...row, within: { ...row.within, n: event.target.value } })}
              {...aria}
            />
          </div>
          <OptionSelect
            label={m['feeds.builder.time_unit']()}
            value={row.within.unit}
            options={withinUnits.map((unit) => ({ value: unit, label: UNIT_LABELS[unit]() }))}
            onChange={(unit) => onChange({ ...row, within: { ...row.within, unit: unit as RowOf<'updatedAt'>['within']['unit'] } })}
          />
        </div>
      )}
      {row.start === 'after' && (
        <DateTimeField label={m['feeds.builder.time_start_after']()} iso={row.after} aria={aria} onChange={(after) => onChange({ ...row, after })} />
      )}
      <p className="text-sm font-medium">{m['feeds.builder.time_end']()}</p>
      <DateTimeField label={m['feeds.builder.time_before']()} iso={row.before} aria={aria} onChange={(before) => onChange({ ...row, before })} />
      <p className="text-xs text-muted-foreground">{m['feeds.builder.time_help']()}</p>
      {row.kind === 'createdAt' && <p className="text-xs text-muted-foreground">{m['feeds.builder.created_help']()}</p>}
    </div>
  );
}

export function FeedDepthFields({ row, aria, onChange }: { row: RowOf<'depth'>; aria: ErrorAria; onChange: (row: FeedFormCondition) => void }) {
  const minId = useId();
  const maxId = useId();
  const field = (id: string, label: string, value: string, set: (value: string) => void) => (
    <div className="min-w-0 space-y-1">
      <Label htmlFor={id}>{label}</Label>
      <Input id={id} type="text" inputMode="numeric" value={value} onChange={(event) => set(event.target.value)} {...aria} />
    </div>
  );
  return (
    <div className="min-w-0 space-y-2">
      <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-2">
        {field(minId, m['feeds.builder.depth_min'](), row.min, (min) => onChange({ ...row, min }))}
        {field(maxId, m['feeds.builder.depth_max'](), row.max, (max) => onChange({ ...row, max }))}
      </div>
      <p className="text-xs text-muted-foreground">{m['feeds.builder.depth_help']()}</p>
    </div>
  );
}

export function FeedTypeFields({ row, aria, onChange }: { row: RowOf<'type'>; aria: ErrorAria; onChange: (row: FeedFormCondition) => void }) {
  return (
    <div className="min-w-0 space-y-2">
      {SearchPageTypeSchema.options.map((type) => (
        <label key={type} className="flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            className="mt-0.5 size-4 shrink-0"
            checked={row.in.includes(type)}
            onChange={(event) => onChange({ ...row, in: event.target.checked ? [...row.in, type] : row.in.filter((t) => t !== type) })}
            {...aria}
          />
          <span className="min-w-0">{TYPE_LABELS[type]()}</span>
        </label>
      ))}
      <p className="text-xs text-muted-foreground">{m['feeds.builder.type_help']()}</p>
    </div>
  );
}

function FeedTextFields({
  row,
  limits,
  aria,
  unavailableReason,
  error,
  onChange,
}: {
  row: RowOf<'text'>;
  limits: Limits;
  aria: ErrorAria;
  unavailableReason?: string;
  error?: string;
  onChange: (row: FeedFormCondition) => void;
}) {
  const id = useId();
  const helpId = useId();
  const reasonId = useId();
  // A refused save or preview already says why under the row.
  const reason = unavailableReason === error ? undefined : unavailableReason;
  return (
    <div className="min-w-0 space-y-1">
      <Label htmlFor={id}>{m['feeds.builder.keyword_label']()}</Label>
      <Input
        id={id}
        type="text"
        autoComplete="off"
        className="min-w-0"
        maxLength={limits.maxTextQueryLength}
        disabled={unavailableReason !== undefined}
        value={row.query}
        onChange={(event) => onChange({ ...row, query: event.target.value })}
        {...aria}
        aria-describedby={[helpId, reason ? reasonId : '', aria['aria-describedby']].filter(Boolean).join(' ')}
      />
      <p className="text-right text-xs text-muted-foreground">
        {row.query.length} / {limits.maxTextQueryLength}
      </p>
      {reason && (
        <p id={reasonId} className="text-sm text-destructive">
          {reason}
        </p>
      )}
      <p id={helpId} className="text-xs text-muted-foreground">
        {m['feeds.builder.keyword_help']()}
      </p>
    </div>
  );
}

const rowClass = 'min-w-0 space-y-3 rounded-md border p-3';
const legendClass = 'max-w-full px-1 text-sm font-medium [overflow-wrap:anywhere]';

function RemoveConditionButton({ onRemove }: { onRemove: () => void }) {
  return (
    <Button type="button" variant="ghost" size="sm" data-remove-condition onClick={onRemove}>
      <X aria-hidden />
      {m['feeds.builder.remove_condition']()}
    </Button>
  );
}

/** A clause this screen cannot show: kept as the server sent it, and only removable as a whole. */
export function FeedLockedRow({ onRemove, ref }: { onRemove: () => void; ref?: Ref<HTMLFieldSetElement> }) {
  return (
    <fieldset ref={ref} className={rowClass}>
      <legend className={legendClass}>{m['feeds.builder.locked_condition']()}</legend>
      <RemoveConditionButton onRemove={onRemove} />
    </fieldset>
  );
}

/** Focus moving into a select's or picker's floating list is still inside the row. */
const staysInRow = (event: FocusEvent<HTMLFieldSetElement>) => {
  const next = event.relatedTarget;
  if (!(next instanceof Element)) return false;
  return event.currentTarget.contains(next) || next.closest('[data-radix-popper-content-wrapper], [role="listbox"]') !== null;
};

export function FeedConditionRow({
  row,
  limits,
  withinUnits,
  resolve,
  remember,
  roleChoices,
  keywordUnavailableReason,
  error,
  onChange,
  onRemove,
  onLeave,
  ref,
}: FeedConditionRowProps) {
  const errorId = useId();
  if (row.kind === 'locked') return <FeedLockedRow ref={ref} onRemove={onRemove} />;
  const aria: ErrorAria = error ? { 'aria-invalid': true, 'aria-describedby': errorId } : {};
  const invalidRole = row.kind === 'author' && (error === m['feeds.validation.role_unavailable']() || error === m['feeds.view.degraded_role_legacy']());

  return (
    <fieldset
      ref={ref}
      className={rowClass}
      onBlur={(event) => {
        if (!staysInRow(event)) onLeave?.();
      }}
    >
      <legend className={legendClass}>{FIELD_LABELS[row.kind]()}</legend>
      {row.kind === 'path' && <PathFields row={row} limits={limits} aria={aria} onChange={onChange} />}
      {(row.kind === 'author' || row.kind === 'lastUpdater') && (
        <FeedPeopleFields row={row} limits={limits} aria={invalidRole ? {} : aria} resolve={resolve} remember={remember} onChange={onChange} />
      )}
      {row.kind === 'author' && <FeedRoleFields row={row} limits={limits} choices={roleChoices} aria={aria} invalidRole={invalidRole} onChange={onChange} />}
      {(row.kind === 'createdAt' || row.kind === 'updatedAt') && <FeedTimeFields row={row} withinUnits={withinUnits} aria={aria} onChange={onChange} />}
      {row.kind === 'depth' && <FeedDepthFields row={row} aria={aria} onChange={onChange} />}
      {row.kind === 'type' && <FeedTypeFields row={row} aria={aria} onChange={onChange} />}
      {row.kind === 'text' && (
        <FeedTextFields row={row} limits={limits} aria={aria} unavailableReason={keywordUnavailableReason} error={error} onChange={onChange} />
      )}
      {error && (
        <p id={errorId} className="text-sm text-destructive">
          {error}
        </p>
      )}
      <RemoveConditionButton onRemove={onRemove} />
    </fieldset>
  );
}
