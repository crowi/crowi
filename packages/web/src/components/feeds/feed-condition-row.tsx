'use client';

import { AutocompleteRequestSchema, FeedPathOpSchema, type FeedSchemaResponse, type SearchPageType, SearchPageTypeSchema } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { type LucideIcon, Plus, Trash2, Users, X } from 'lucide-react';
import { type FocusEvent, type KeyboardEvent, type ReactNode, type Ref, useEffect, useId, useRef, useState } from 'react';
import { OptionSelect } from '@/components/page-access/binding-row-parts';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { UserAvatar } from '@/components/user-avatar';
import { type ResolvedUser, UserPicker, userText } from '@/components/user-picker';
import {
  displayRoleName,
  type FeedFormCondition,
  type FeedFormRole,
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
import { displayUserName } from '@/lib/page-display-user';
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
  /** The row is among the conditions that leave pages out. */
  excluding?: boolean;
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
      list?.querySelector<HTMLElement>('[data-add-value]:not(:disabled)') ??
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

/** Focuses the remove button of the last value in a condition. */
function focusLastRemove(list: HTMLElement | null) {
  const removes = list?.querySelectorAll<HTMLElement>('[data-remove-value]');
  removes?.[removes.length - 1]?.focus();
}

/** The controls of a condition are as tall as the chips and buttons on the same line. */
const CONTROL = 'h-8 px-2';
const HINT = 'w-full text-xs leading-normal text-muted-foreground';

/** A chosen value, with the button that takes it out. */
function Chip({
  label,
  icon,
  invalid,
  removeLabel,
  errorFocus,
  describedBy,
  onRemove,
  children,
}: {
  label: string;
  icon?: ReactNode;
  invalid?: boolean;
  removeLabel: string;
  errorFocus?: boolean;
  describedBy?: string;
  onRemove: () => void;
  /** Stands in for the label, for a chip whose text is itself a control. */
  children?: ReactNode;
}) {
  return (
    <span
      className={cn(
        'inline-flex h-7 min-w-0 max-w-full items-center gap-1.5 rounded-md bg-muted pr-1 pl-2 text-sm leading-tight',
        invalid && 'ring-1 ring-destructive ring-inset',
      )}
    >
      {icon}
      {children ?? (
        <span className="min-w-0 truncate" title={label}>
          {label}
        </span>
      )}
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        className="size-[22px] rounded-md text-muted-foreground"
        aria-label={removeLabel}
        data-remove-value
        {...(errorFocus ? { 'data-error-focus': true, 'aria-describedby': describedBy } : {})}
        onClick={onRemove}
      >
        <X className="size-3.5" aria-hidden />
      </Button>
    </span>
  );
}

/** The button that adds a value to a condition. */
function AddValueButton({ label, ...props }: React.ComponentProps<typeof Button> & { label: string }) {
  return (
    <Button type="button" variant="ghost" size="sm" className="max-md:h-9" data-add-value {...props}>
      <Plus aria-hidden />
      {label}
    </Button>
  );
}

export function FeedPathValueInput({
  inputKey,
  value,
  onChange,
  onFocus,
  onConfirm,
  removable,
  onRemove,
  maxLength,
  aria,
}: {
  inputKey: string;
  value: string;
  onChange: (value: string) => void;
  onFocus: () => void;
  /** Enter or a picked suggestion: the value is what was meant. */
  onConfirm: (value: string) => void;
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
        if (event.target !== inputRef.current) return;
        setFocused(true);
        onFocus();
      }}
      onBlur={onBlur}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && enabled) setPicked(query);
        // The Enter that confirms a conversion is not the one that confirms the path.
        if (event.key === 'Enter' && event.target === inputRef.current && !event.nativeEvent.isComposing && event.keyCode !== 229) {
          event.preventDefault();
          onConfirm(value);
        }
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
          className={cn(CONTROL, 'min-w-0 [overflow-wrap:anywhere]')}
          data-path-input={inputKey}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          {...aria}
        />
        {removable && (
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={m['feeds.builder.path_remove']({ path: value.trim() || m['feeds.builder.path_value']() })}
            data-remove-value
            onClick={onRemove}
          >
            <X aria-hidden />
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
                  onConfirm(suggestion);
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
  // A filled value shows as a chip, except the one being typed into.
  const [editing, setEditing] = useState<string | null>(null);
  const focusInput = useRef<string | null>(null);
  const focusChip = useRef<string | null>(null);
  const addRef = useRef<HTMLButtonElement>(null);
  const pointerDown = useRef(false);
  const collapseRef = useRef<() => void>(() => {});
  const setValues = (values: string[]) => onChange({ ...row, values });
  const { listRef, removing } = useFocusAfterRemove();

  const isBlank = (value: string) => value.trim() === '';
  const shownAsInput = (index: number) => isBlank(row.values[index]) || keys[index] === editing;
  const hasInput = row.values.some((_, index) => shownAsInput(index));
  const blankAt = row.values.findIndex(isBlank);

  /** Turns the input back into a chip and drops the blank values left beside filled ones. */
  const collapse = (values: string[] = row.values) => {
    setEditing(null);
    const allBlank = values.every(isBlank);
    const keep = values.map((value, index) => !isBlank(value) || (allBlank && index === 0));
    if (keep.every(Boolean)) return;
    setKeys(keys.filter((_, index) => keep[index]));
    setValues(values.filter((_, index) => keep[index]));
  };

  useEffect(() => {
    collapseRef.current = collapse;
  });

  useEffect(() => {
    const input = focusInput.current;
    const chip = focusChip.current;
    focusInput.current = null;
    focusChip.current = null;
    if (input !== null) listRef.current?.querySelector<HTMLInputElement>(`[data-path-input="${input}"]`)?.focus();
    if (chip !== null) listRef.current?.querySelector<HTMLButtonElement>(`[data-path-chip="${chip}"]`)?.focus();
  });

  useEffect(() => {
    const down = () => {
      pointerDown.current = true;
    };
    const up = () => {
      pointerDown.current = false;
    };
    document.addEventListener('mousedown', down, true);
    document.addEventListener('mouseup', up, true);
    document.addEventListener('dragend', up, true);
    return () => {
      document.removeEventListener('mousedown', down, true);
      document.removeEventListener('mouseup', up, true);
      document.removeEventListener('dragend', up, true);
    };
  }, []);

  const onBlur = (event: FocusEvent<HTMLDivElement>) => {
    const container = event.currentTarget;
    const next = event.relatedTarget;
    // A select's floating list is still part of the paths.
    if (next instanceof Element && (container.contains(next) || next.closest('[data-radix-popper-content-wrapper], [role="listbox"]'))) return;
    // Judged a task later: a focused chip that turns into an input blurs as it leaves, before the input takes over.
    const finish = () =>
      setTimeout(() => {
        if (!container.contains(document.activeElement)) collapseRef.current();
      }, 0);
    // Collapsing moves what follows, so while the pointer is pressed it waits for the click to land.
    if (!pointerDown.current) finish();
    else document.addEventListener('mouseup', finish, { once: true });
  };

  const edit = (key: string) => {
    focusInput.current = key;
    setEditing(key);
  };

  const add = () => {
    if (blankAt >= 0) {
      listRef.current?.querySelector<HTMLInputElement>(`[data-path-input="${keys[blankAt]}"]`)?.focus();
      return;
    }
    const key = newConditionId();
    setKeys([...keys, key]);
    setValues([...row.values, '']);
    edit(key);
  };

  const remove = (index: number) => {
    removing(index);
    const rest = row.values.filter((_, i) => i !== index);
    setKeys(rest.length === 0 ? [newConditionId()] : keys.filter((_, i) => i !== index));
    setValues(rest.length === 0 ? [''] : rest);
  };

  const confirm = (index: number, value: string) => {
    const values = row.values.map((v, i) => (i === index ? value : v));
    if (isBlank(value) && values.every(isBlank)) return;
    // Moving the focus first keeps it inside the paths, so the blur does not collapse a second time. A full condition
    // has no add button to take it, so the chip does.
    if (addRef.current?.disabled) focusChip.current = keys[index];
    else addRef.current?.focus();
    collapse(values);
  };

  return (
    <div ref={listRef} className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1.5" onBlur={onBlur}>
      {row.values.map((value, index) =>
        shownAsInput(index) ? (
          <FeedPathValueInput
            key={keys[index]}
            inputKey={keys[index]}
            value={value}
            maxLength={limits.maxPathValueLength}
            aria={aria}
            removable={row.values.length > 1}
            onFocus={() => setEditing(keys[index])}
            onChange={(next) => {
              setEditing(keys[index]);
              setValues(row.values.map((v, i) => (i === index ? next : v)));
            }}
            onConfirm={(next) => confirm(index, next)}
            onRemove={() => remove(index)}
          />
        ) : (
          <Chip key={keys[index]} label={value} removeLabel={m['feeds.builder.path_remove']({ path: value })} onRemove={() => remove(index)}>
            <button
              type="button"
              className="min-w-0 cursor-pointer truncate rounded-sm text-left outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
              title={value}
              data-path-chip={keys[index]}
              aria-label={m['feeds.builder.path_edit']({ path: value })}
              {...(!hasInput && index === 0 && aria['aria-describedby'] ? { 'data-error-focus': true, 'aria-describedby': aria['aria-describedby'] } : {})}
              onClick={() => edit(keys[index])}
            >
              {value}
            </button>
          </Chip>
        ),
      )}
      <AddValueButton
        ref={addRef}
        label={m['feeds.builder.path_add']()}
        disabled={blankAt < 0 && row.values.length >= limits.maxValuesPerCondition}
        onClick={add}
      />
      <OptionSelect
        label={m['feeds.builder.path_mode']()}
        value={row.op}
        options={FeedPathOpSchema.options.map((op) => ({ value: op, label: PATH_MODE_LABELS[op]() }))}
        onChange={(op) => onChange({ ...row, op: FeedPathOpSchema.parse(op) })}
        className="w-auto max-w-full data-[size=default]:h-8"
      />
      <p className={HINT}>{m['feeds.builder.path_help']()}</p>
    </div>
  );
}

/**
 * The people and roles chosen for something: their chips, and the panel that adds more. `roles` is absent where only
 * people can be chosen.
 */
export function FeedPeopleChips({
  users,
  roles,
  limits,
  totalLimit,
  addLabel,
  aria,
  resolve,
  remember,
  roleChoices,
  invalidRole = false,
  invalidPerson = false,
  onUsersChange,
  onRolesChange,
  lead,
  panelChoice,
  trailing,
  footer,
}: {
  users: FeedFormUserSlot[];
  roles?: FeedFormRole[];
  limits: Limits;
  /** Caps people and roles together; without it each kind has its own limit of values per condition. */
  totalLimit?: number;
  addLabel: string;
  aria: ErrorAria;
  resolve: (id: string) => ResolvedUser;
  remember: (user: PickerUser) => void;
  roleChoices: FeedRoleChoices;
  /** The error is about the roles, so a role chip takes its focus. */
  invalidRole?: boolean;
  /** The error is about the people, so a deleted person's chip takes its focus. */
  invalidPerson?: boolean;
  onUsersChange: (users: FeedFormUserSlot[]) => void;
  onRolesChange?: (roles: FeedFormRole[]) => void;
  /** A chip before all the others, for a value that is neither a person nor a role. */
  lead?: { label: string; onRemove: () => void };
  /** A choice at the top of the panel that is neither a person nor a role; picking it closes the panel. */
  panelChoice?: { label: string; help: string; onPick: () => void };
  trailing?: ReactNode;
  footer?: ReactNode;
}) {
  const panelId = useId();
  const choiceHelpId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const addRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const closed = useRef(false);
  const { listRef, removing } = useFocusAfterRemove();
  const { catalog, pending, failed, retry } = roleChoices;

  const chosen = users.filter((slot) => slot.user !== null);
  const taken = new Set(chosen.flatMap((slot) => (slot.user ? [slot.user.id] : [])));
  const chosenRoles = roles ?? [];
  const selected = new Set(chosenRoles.flatMap((ref) => ('id' in ref ? [ref.id] : [])));
  const available = rolesAvailable(catalog);
  const options = available
    ? (catalog?.roles ?? []).filter((role) => !selected.has(role.id)).map((role) => ({ value: role.id, label: displayRoleName(role.name) }))
    : [];
  const totalFull = totalLimit !== undefined && chosen.length + chosenRoles.length >= totalLimit;
  const peopleFull = totalLimit === undefined ? chosen.length >= limits.maxValuesPerCondition : totalFull;
  const rolesFull = totalLimit === undefined ? chosenRoles.length >= limits.maxValuesPerCondition : totalFull;
  const full = peopleFull && (roles === undefined || rolesFull);
  const rolesDisabled = pending || failed || rolesFull || options.length === 0;
  const unselectable = chosenRoles.findIndex((ref) => !selectableRole(catalog, ref));
  const roleToFix = invalidRole && chosenRoles.length > 0 ? Math.max(unselectable, 0) : -1;
  const personToFix = roleToFix === -1 && invalidPerson ? chosen.findIndex((slot) => slot.user !== null && isGoneUser(slot.user)) : -1;
  const errorOnAdd = aria['aria-describedby'] !== undefined && roleToFix === -1 && personToFix === -1;

  useEffect(() => {
    if (!open) {
      const picked = closed.current;
      closed.current = false;
      if (!picked) return;
      // Adding the last value that fits disables the add button, so the chip just added takes the focus.
      if (addRef.current?.disabled) {
        focusLastRemove(listRef.current);
        return;
      }
      // Focused again after the panel is gone, because an open role list traps the focus until then, and only after the
      // key that picked the role is done, or its Enter would press the add button and open the panel again.
      const timer = setTimeout(() => addRef.current?.focus());
      return () => clearTimeout(timer);
    }
    (panelRef.current?.querySelector<HTMLElement>('input[role="combobox"]') ?? panelRef.current?.querySelector<HTMLElement>('button:not(:disabled)'))?.focus();
  }, [open, listRef]);

  const close = () => {
    addRef.current?.focus();
    closed.current = true;
    setOpen(false);
  };
  const pick = (user: PickerUser) => {
    remember(user);
    const value = { id: user._id, username: user.username, name: user.name, ...(user.deleted ? { deleted: true as const } : {}) };
    const empty = users.findIndex((slot) => slot.user === null);
    close();
    onUsersChange(empty < 0 ? [...users, { id: newConditionId(), user: value }] : users.map((slot, i) => (i === empty ? { ...slot, user: value } : slot)));
  };
  const onPanelKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    // A list open inside the panel takes the Escape that closes it.
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    // The Escape that cancels a conversion is not the one that closes the panel.
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    close();
  };

  // The position of each chip among the remove buttons of this list.
  const leadChips = lead ? 1 : 0;

  return (
    <div ref={listRef} className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1.5">
      {lead && (
        <Chip
          label={lead.label}
          removeLabel={m['feeds.builder.remove_value']({ name: lead.label })}
          onRemove={() => {
            removing(0);
            lead.onRemove();
          }}
        />
      )}
      {chosenRoles.map((ref, index) => {
        const current = selectableRole(catalog, ref);
        // Without a list to check against, the name the feed was read with is all there is to show.
        const stored = catalog === undefined && 'name' in ref ? ref.name : undefined;
        const name = current?.name ?? stored;
        const label = name === undefined ? m['feeds.roles.hidden']() : displayRoleName(name);
        return (
          <Chip
            // A stored condition may repeat a role, so the id alone is not a key.
            key={`${index}-${'id' in ref ? ref.id : 'hidden'}`}
            label={name === undefined ? label : m['feeds.builder.role_chip']({ name: label })}
            removeLabel={m['feeds.roles.remove']({ name: label })}
            errorFocus={index === roleToFix}
            describedBy={aria['aria-describedby']}
            onRemove={() => {
              removing(leadChips + index);
              onRolesChange?.(chosenRoles.filter((_, i) => i !== index));
            }}
          />
        );
      })}
      {chosen.map((slot, index) => {
        if (!slot.user) return null;
        const gone = isGoneUser(slot.user);
        const resolved = resolve(slot.user.id);
        let label = userText(resolved, slot.user.id);
        if (resolved.state === 'found') label = displayUserName(resolved.user);
        if (gone) label = m['feeds.builder.deleted_user_chip']();
        return (
          <Chip
            key={slot.id}
            label={label}
            invalid={gone}
            icon={
              !gone && resolved.state === 'found' ? (
                <UserAvatar
                  size="2xs"
                  user={{ name: resolved.user.name, username: resolved.user.username, image: resolved.user.image ?? null, deleted: resolved.user.deleted }}
                />
              ) : undefined
            }
            removeLabel={m['feeds.builder.remove_value']({ name: label })}
            errorFocus={index === personToFix}
            describedBy={aria['aria-describedby']}
            onRemove={() => {
              removing(leadChips + chosenRoles.length + index);
              onUsersChange(users.filter((other) => other.id !== slot.id));
            }}
          />
        );
      })}
      <AddValueButton
        ref={addRef}
        label={addLabel}
        disabled={full}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        {...(errorOnAdd ? { 'data-error-focus': true, 'aria-describedby': aria['aria-describedby'] } : {})}
        onClick={() => setOpen((current) => !current)}
      />
      {trailing}
      {open && !full && (
        <div
          ref={panelRef}
          id={panelId}
          role="group"
          aria-label={addLabel}
          className="flex w-full min-w-0 flex-col items-start gap-2 rounded-md border bg-background p-2"
          onKeyDown={onPanelKeyDown}
        >
          {panelChoice && (
            <div className="min-w-0 space-y-1">
              <Button
                type="button"
                variant="outline"
                size="sm"
                aria-describedby={choiceHelpId}
                onClick={() => {
                  close();
                  panelChoice.onPick();
                }}
              >
                {panelChoice.label}
              </Button>
              <p id={choiceHelpId} className="text-xs leading-normal text-muted-foreground">
                {panelChoice.help}
              </p>
            </div>
          )}
          {!peopleFull && (
            <div className="w-full max-w-xs min-w-0">
              <UserPicker
                source={memberDirectorySource}
                value=""
                resolve={resolve}
                takenIds={taken}
                ariaLabel={m['feeds.builder.people_add']()}
                onChange={(user) => user && pick(user)}
              />
            </div>
          )}
          {roles !== undefined && (
            <OptionSelect
              label={m['feeds.roles.add']()}
              placeholder={m['feeds.roles.add']()}
              value=""
              options={options}
              disabled={rolesDisabled}
              className="w-full max-w-xs data-[size=default]:h-8"
              onChange={(id) => {
                const role = catalog?.roles.find((candidate) => candidate.id === id);
                if (!role || selected.has(id)) return;
                close();
                onRolesChange?.([...chosenRoles, { id: role.id, name: role.name }]);
              }}
            />
          )}
        </div>
      )}
      {roles !== undefined && failed && (
        <div className="flex w-full flex-wrap items-center gap-2">
          <p role="status" className="text-sm text-destructive">
            {m['feeds.roles.load_error']()}
          </p>
          <Button type="button" variant="outline" size="sm" disabled={pending} onClick={retry}>
            {m['common.retry']()}
          </Button>
        </div>
      )}
      {roles !== undefined && !failed && catalog && !available && <p className={HINT}>{m['feeds.roles.unavailable']()}</p>}
      {roles !== undefined && !failed && available && catalog?.roles.length === 0 && <p className={HINT}>{m['feeds.roles.empty']()}</p>}
      {footer}
    </div>
  );
}

export function FeedPeopleFields({
  row,
  limits,
  aria,
  resolve,
  remember,
  roleChoices,
  invalidRole,
  excluding,
  onChange,
}: {
  row: RowOf<'author' | 'lastUpdater'>;
  limits: Limits;
  aria: ErrorAria;
  resolve: (id: string) => ResolvedUser;
  remember: (user: PickerUser) => void;
  roleChoices: FeedRoleChoices;
  /** The row's error is about its roles, not its people. */
  invalidRole: boolean;
  excluding?: boolean;
  onChange: (row: FeedFormCondition) => void;
}) {
  return (
    <FeedPeopleChips
      users={row.users}
      roles={row.kind === 'author' ? row.roles : undefined}
      limits={limits}
      addLabel={row.kind === 'author' ? m['feeds.builder.people_roles_add']() : m['feeds.builder.people_add']()}
      aria={aria}
      resolve={resolve}
      remember={remember}
      roleChoices={roleChoices}
      invalidRole={invalidRole}
      onUsersChange={(users) => onChange({ ...row, users })}
      onRolesChange={row.kind === 'author' ? (roles) => onChange({ ...row, roles }) : undefined}
      lead={row.viewer ? { label: m['feeds.builder.viewer'](), onRemove: () => onChange({ ...row, viewer: false }) } : undefined}
      panelChoice={
        row.viewer
          ? undefined
          : { label: m['feeds.builder.viewer'](), help: m['feeds.builder.viewer_help'](), onPick: () => onChange({ ...row, viewer: true }) }
      }
      trailing={!excluding && <span className="text-sm">{m['feeds.builder.people_any']()}</span>}
      footer={excluding && row.viewer && <p className={HINT}>{m['feeds.builder.viewer_exclude_help']()}</p>}
    />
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
        className={cn(CONTROL, 'min-w-0')}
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
                className={cn(CONTROL, 'w-16')}
                value={row.within.n}
                onChange={(event) => onChange({ ...row, within: { ...row.within, n: event.target.value } })}
                {...aria}
              />
              <OptionSelect
                label={m['feeds.builder.time_unit']()}
                value={row.within.unit}
                options={withinUnits.map((unit) => ({ value: unit, label: UNIT_LABELS[unit]() }))}
                onChange={(unit) => onChange({ ...row, within: { ...row.within, unit: unit as RowOf<'createdAt' | 'updatedAt'>['within']['unit'] } })}
                className="w-auto data-[size=default]:h-8"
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
      <Input id={id} type="text" inputMode="numeric" className={cn(CONTROL, 'w-16')} value={value} onChange={(event) => set(event.target.value)} {...aria} />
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
  const { listRef, removing } = useFocusAfterRemove();
  const addedLast = useRef<SearchPageType | null>(null);
  const rest = SearchPageTypeSchema.options.filter((type) => !row.in.includes(type));

  return (
    <div ref={listRef} className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1.5">
      {row.in.map((type, index) => (
        <Chip
          key={type}
          label={TYPE_LABELS[type]()}
          removeLabel={m['feeds.builder.remove_value']({ name: TYPE_LABELS[type]() })}
          onRemove={() => {
            removing(index);
            onChange({ ...row, in: row.in.filter((t) => t !== type) });
          }}
        />
      ))}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <AddValueButton
            label={m['feeds.builder.type_add']()}
            disabled={rest.length === 0}
            {...(aria['aria-describedby'] ? { 'data-error-focus': true, 'aria-describedby': aria['aria-describedby'] } : {})}
          />
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="start"
          onCloseAutoFocus={(event) => {
            // With every kind chosen the button is disabled, so the chip just added takes the focus.
            const added = addedLast.current;
            addedLast.current = null;
            if (added === null) return;
            event.preventDefault();
            focusLastRemove(listRef.current);
          }}
        >
          {rest.map((type) => (
            <DropdownMenuItem
              key={type}
              onSelect={() => {
                if (rest.length === 1) addedLast.current = type;
                onChange({ ...row, in: [...row.in, type] });
              }}
            >
              {TYPE_LABELS[type]()}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      <p className={HINT}>{m['feeds.builder.type_help']()}</p>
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
            className={cn(CONTROL, 'min-w-0 flex-1 basis-48')}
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
      className="col-start-2 row-start-1 size-8 max-md:size-9 md:col-start-3"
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
  icon,
  blockedDescribedBy,
  onRemove,
  onBlur,
  children,
  ref,
}: {
  kind: FeedFormCondition['kind'];
  /** Replaces the icon of the field. */
  icon?: LucideIcon;
  blockedDescribedBy?: string;
  onRemove: () => void;
  onBlur?: (event: FocusEvent<HTMLDivElement>) => void;
  children: ReactNode;
  ref?: Ref<HTMLDivElement>;
}) {
  const labelId = useId();
  const Icon = icon ?? FIELD_ICONS[kind];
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
        'grid min-w-0 grid-cols-[minmax(0,1fr)_2rem] gap-x-2.5 gap-y-2 py-2.5 pr-2 pl-3.5 md:grid-cols-[7.5rem_minmax(0,1fr)_2rem]',
        blockedDescribedBy && 'ring-1 ring-destructive ring-inset',
      )}
      onBlur={onBlur}
    >
      <div className="col-start-1 row-start-1 flex min-h-8 min-w-0 items-center gap-2 self-start text-sm font-medium">
        <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        <span id={labelId} className="min-w-0 [overflow-wrap:anywhere]">
          {name}
        </span>
      </div>
      <div className="col-span-2 row-start-2 min-h-8 min-w-0 space-y-1.5 self-center md:col-span-1 md:col-start-2 md:row-start-1">{children}</div>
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
  excluding,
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
      // Authors the feed gathers are several; the one it leaves out is drawn as one.
      icon={row.kind === 'author' && !excluding ? Users : undefined}
      blockedDescribedBy={blockedDescribedBy}
      onRemove={onRemove}
      onBlur={(event) => {
        if (!staysInRow(event)) onLeave?.();
      }}
    >
      {row.kind === 'path' && <PathFields row={row} limits={limits} aria={aria} onChange={onChange} />}
      {(row.kind === 'author' || row.kind === 'lastUpdater') && (
        <FeedPeopleFields
          row={row}
          limits={limits}
          aria={aria}
          resolve={resolve}
          remember={remember}
          roleChoices={roleChoices}
          invalidRole={invalidRole}
          excluding={excluding}
          onChange={onChange}
        />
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
