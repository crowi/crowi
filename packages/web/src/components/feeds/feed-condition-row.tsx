'use client';

import { AutocompleteRequestSchema, FeedPathOpSchema, type FeedSchemaResponse, SearchPageTypeSchema } from '@crowi/api-contract';
import { m } from '@paraglide/messages.js';
import { Plus, Trash2, X } from 'lucide-react';
import { type FocusEvent, type ReactNode, type Ref, useEffect, useId, useRef, useState } from 'react';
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
import { FIELD_ICONS, FIELD_LABELS, PATH_MODE_LABELS, TYPE_LABELS, UNIT_LABELS } from '@/lib/feed-labels';
import { useDebouncedValue } from '@/lib/use-debounced-value';
import { usePagePathCandidates } from '@/lib/use-page-path-candidates';
import { memberDirectorySource, type PickerUser } from '@/lib/user-picker-sources';
import { cn } from '@/lib/utils';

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
  /** Id of the message saying why this row keeps the conditions from being saved; the row is outlined when given. */
  blockedDescribedBy?: string;
  ref?: Ref<HTMLDivElement>;
}

const SLOT = '\u0000';

/** A sentence around a control. The message holds the place of the control, so each language can put it where it belongs. */
function Sentence({ message, children }: { message: (inputs: { input: string }) => string; children: ReactNode }) {
  const [lead, tail] = message({ input: SLOT }).split(SLOT);
  return (
    <>
      {lead?.trim() && <span>{lead}</span>}
      {children}
      {tail?.trim() && <span>{tail}</span>}
    </>
  );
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
      list?.closest('[data-condition-row]')?.querySelector<HTMLElement>('[data-remove-condition]');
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
      className="relative min-w-0 grow basis-64"
      onFocus={(event) => {
        if (event.target === inputRef.current) setFocused(true);
      }}
      onBlur={onBlur}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && enabled) setPicked(query);
      }}
    >
      <div className="flex min-w-0 items-center gap-1">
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
        {removable && (
          <Button type="button" variant="ghost" size="icon-sm" aria-label={m['feeds.builder.path_remove']()} data-remove-value onClick={onRemove}>
            <X />
          </Button>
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
    <div ref={listRef} className="flex min-w-0 flex-wrap items-center gap-2">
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
        <Plus aria-hidden />
        {m['feeds.builder.path_add']()}
      </Button>
      <OptionSelect
        label={m['feeds.builder.path_mode']()}
        value={row.op}
        options={FeedPathOpSchema.options.map((op) => ({ value: op, label: PATH_MODE_LABELS[op]() }))}
        onChange={(op) => onChange({ ...row, op: FeedPathOpSchema.parse(op) })}
        className="w-auto max-w-full"
      />
      <p className="w-full text-xs text-muted-foreground">{m['feeds.builder.path_help']()}</p>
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
  children,
}: {
  /** The roles of an author row, which belong to the same sentence as the people. */
  children?: ReactNode;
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
    <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
      <div ref={listRef} className="contents">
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
        {row.users.map((slot, index) => {
          const gone = slot.user !== null && isGoneUser(slot.user);
          return (
            <div key={slot.id} className="flex min-w-0 max-w-full items-start gap-1 *:first:w-56 *:first:min-w-0">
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
          <Plus aria-hidden />
          {m['feeds.builder.people_add']()}
        </Button>
      </div>
      {children}
      <p className="text-sm">{m['feeds.builder.people_any']()}</p>
      <p id={viewerHelpId} className="w-full text-xs text-muted-foreground">
        {m['feeds.builder.viewer_help']()}
      </p>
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
    <div ref={listRef} role="group" aria-label={m['feeds.roles.label']()} className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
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
  const containerRef = useRef<HTMLDivElement>(null);
  const switched = useRef(false);
  const period = row.start === 'within';
  // The end of a period is rarely set, so it is listed only for a condition that has one. Emptying it must not unmount the field being typed in.
  const [endTouched, setEndTouched] = useState(false);
  const endShown = endTouched || row.before !== '';

  useEffect(() => {
    if (!switched.current) return;
    switched.current = false;
    containerRef.current?.querySelector('input')?.focus();
  }, [period]);

  const switchTo = (start: RowOf<'createdAt' | 'updatedAt'>['start']) => {
    switched.current = true;
    setEndTouched(false);
    onChange({ ...row, start });
  };
  const before = (
    <DateTimeField
      label={m['feeds.builder.time_before']()}
      iso={row.before}
      aria={aria}
      onChange={(before) => {
        setEndTouched(true);
        onChange({ ...row, before });
      }}
    />
  );

  return (
    <div ref={containerRef} className="min-w-0 space-y-2">
      {period ? (
        <>
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-2 text-sm">
            <Sentence message={row.kind === 'createdAt' ? m['feeds.builder.time_period_created'] : m['feeds.builder.time_period_updated']}>
              <Label htmlFor={numberId} className="sr-only">
                {m['feeds.builder.time_number']()}
              </Label>
              <Input
                id={numberId}
                type="text"
                inputMode="numeric"
                className="w-20"
                value={row.within.n}
                onChange={(event) => onChange({ ...row, within: { ...row.within, n: event.target.value } })}
                {...aria}
              />
              <OptionSelect
                label={m['feeds.builder.time_unit']()}
                value={row.within.unit}
                options={withinUnits.map((unit) => ({ value: unit, label: UNIT_LABELS[unit]() }))}
                onChange={(unit) => onChange({ ...row, within: { ...row.within, unit: unit as RowOf<'createdAt' | 'updatedAt'>['within']['unit'] } })}
                className="w-auto"
              />
            </Sentence>
            <Button type="button" variant="ghost" size="sm" onClick={() => switchTo(row.after !== '' ? 'after' : 'none')}>
              {m['feeds.builder.time_datetime_mode']()}
            </Button>
          </div>
          {endShown && before}
        </>
      ) : (
        <div className="flex min-w-0 flex-wrap items-end gap-2">
          <DateTimeField
            label={m['feeds.builder.time_start_after']()}
            iso={row.after}
            aria={aria}
            onChange={(after) => onChange({ ...row, after, start: after === '' ? 'none' : 'after' })}
          />
          {before}
          <Button type="button" variant="ghost" size="sm" onClick={() => switchTo('within')}>
            {m['feeds.builder.time_period_mode']()}
          </Button>
        </div>
      )}
      {(!period || endShown) && <p className="text-xs text-muted-foreground">{m['feeds.builder.time_help']()}</p>}
      {row.kind === 'createdAt' && <p className="text-xs text-muted-foreground">{m['feeds.builder.created_help']()}</p>}
    </div>
  );
}

export function FeedDepthFields({ row, aria, onChange }: { row: RowOf<'depth'>; aria: ErrorAria; onChange: (row: FeedFormCondition) => void }) {
  const minId = useId();
  const maxId = useId();
  const field = (id: string, label: string, value: string, set: (value: string) => void) => (
    <>
      <Label htmlFor={id} className="sr-only">
        {label}
      </Label>
      <Input id={id} type="text" inputMode="numeric" className="w-20" value={value} onChange={(event) => set(event.target.value)} {...aria} />
    </>
  );
  return (
    <div className="min-w-0 space-y-2">
      <div className="flex min-w-0 flex-wrap items-center gap-2 text-sm">
        <Sentence message={m['feeds.builder.depth_from']}>{field(minId, m['feeds.builder.depth_min'](), row.min, (min) => onChange({ ...row, min }))}</Sentence>
        <Sentence message={m['feeds.builder.depth_to']}>{field(maxId, m['feeds.builder.depth_max'](), row.max, (max) => onChange({ ...row, max }))}</Sentence>
      </div>
      <p className="text-xs text-muted-foreground">{m['feeds.builder.depth_help']()}</p>
    </div>
  );
}

export function FeedTypeFields({ row, aria, onChange }: { row: RowOf<'type'>; aria: ErrorAria; onChange: (row: FeedFormCondition) => void }) {
  return (
    <div className="flex min-w-0 flex-wrap gap-x-4 gap-y-2">
      {SearchPageTypeSchema.options.map((type) => (
        <label key={type} className="flex min-w-0 items-start gap-2 text-sm">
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
      <p className="w-full text-xs text-muted-foreground">{m['feeds.builder.type_help']()}</p>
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
      <div className="flex min-w-0 flex-wrap items-center gap-2 text-sm">
        <Sentence message={m['feeds.builder.keyword_contains']}>
          <Label htmlFor={id} className="sr-only">
            {m['feeds.builder.keyword_label']()}
          </Label>
          <Input
            id={id}
            type="text"
            autoComplete="off"
            className="min-w-0 flex-1 basis-48"
            maxLength={limits.maxTextQueryLength}
            disabled={unavailableReason !== undefined}
            value={row.query}
            onChange={(event) => onChange({ ...row, query: event.target.value })}
            {...aria}
            aria-describedby={[helpId, reason ? reasonId : '', aria['aria-describedby']].filter(Boolean).join(' ')}
          />
        </Sentence>
      </div>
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

function RemoveConditionButton({ name, describedBy, onRemove }: { name: string; describedBy?: string; onRemove: () => void }) {
  const label = m['feeds.builder.remove_condition_named']({ name });
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      className="col-start-2 row-start-1 md:col-start-3"
      aria-label={label}
      aria-describedby={describedBy}
      title={label}
      data-remove-condition
      onClick={onRemove}
    >
      <Trash2 aria-hidden />
    </Button>
  );
}

/** One condition as one line: its name, the sentence with its controls, and the button that removes it. */
function ConditionLine({
  kind,
  blockedDescribedBy,
  onRemove,
  onBlur,
  children,
  ref,
}: {
  kind: FeedFormCondition['kind'];
  blockedDescribedBy?: string;
  onRemove: () => void;
  onBlur?: (event: FocusEvent<HTMLDivElement>) => void;
  children: ReactNode;
  ref?: Ref<HTMLDivElement>;
}) {
  const labelId = useId();
  const Icon = FIELD_ICONS[kind];
  const name = FIELD_LABELS[kind]();
  return (
    <div
      ref={ref}
      role="group"
      aria-labelledby={labelId}
      aria-describedby={blockedDescribedBy}
      data-condition-row
      data-condition-blocked={blockedDescribedBy ? true : undefined}
      className={cn(
        'grid min-w-0 grid-cols-[minmax(0,1fr)_2rem] gap-x-3 gap-y-2 p-3 md:grid-cols-[7.5rem_minmax(0,1fr)_2rem]',
        blockedDescribedBy && 'ring-1 ring-destructive ring-inset',
      )}
      onBlur={onBlur}
    >
      <div className="col-start-1 row-start-1 flex min-w-0 items-center gap-2 self-start text-sm font-medium md:min-h-9">
        <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        <span id={labelId} className="min-w-0 [overflow-wrap:anywhere]">
          {name}
        </span>
      </div>
      <div className="col-span-2 row-start-2 min-w-0 space-y-2 md:col-span-1 md:min-h-9 md:col-start-2 md:row-start-1">{children}</div>
      <RemoveConditionButton name={name} describedBy={blockedDescribedBy} onRemove={onRemove} />
    </div>
  );
}

/** A clause this screen cannot show: kept as the server sent it, and only removable as a whole. */
export function FeedLockedRow({ onRemove, blockedDescribedBy, ref }: { onRemove: () => void; blockedDescribedBy?: string; ref?: Ref<HTMLDivElement> }) {
  return (
    <ConditionLine ref={ref} kind="locked" blockedDescribedBy={blockedDescribedBy} onRemove={onRemove}>
      <p className="text-sm [overflow-wrap:anywhere]">{m['feeds.builder.locked_condition']()}</p>
    </ConditionLine>
  );
}

/** Focus moving into a select's or picker's floating list is still inside the row. */
const staysInRow = (event: FocusEvent<HTMLDivElement>) => {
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
  blockedDescribedBy,
  ref,
}: FeedConditionRowProps) {
  const errorId = useId();
  if (row.kind === 'locked') return <FeedLockedRow ref={ref} blockedDescribedBy={blockedDescribedBy} onRemove={onRemove} />;
  const aria: ErrorAria = error ? { 'aria-invalid': true, 'aria-describedby': errorId } : {};
  const invalidRole = row.kind === 'author' && (error === m['feeds.validation.role_unavailable']() || error === m['feeds.view.degraded_role_legacy']());

  return (
    <ConditionLine
      ref={ref}
      kind={row.kind}
      blockedDescribedBy={blockedDescribedBy}
      onRemove={onRemove}
      onBlur={(event) => {
        if (!staysInRow(event)) onLeave?.();
      }}
    >
      {row.kind === 'path' && <PathFields row={row} limits={limits} aria={aria} onChange={onChange} />}
      {(row.kind === 'author' || row.kind === 'lastUpdater') && (
        <FeedPeopleFields row={row} limits={limits} aria={invalidRole ? {} : aria} resolve={resolve} remember={remember} onChange={onChange}>
          {row.kind === 'author' && (
            <FeedRoleFields row={row} limits={limits} choices={roleChoices} aria={aria} invalidRole={invalidRole} onChange={onChange} />
          )}
        </FeedPeopleFields>
      )}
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
    </ConditionLine>
  );
}
