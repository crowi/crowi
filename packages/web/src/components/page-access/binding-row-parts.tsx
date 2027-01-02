'use client';

import * as m from '@paraglide/messages.js';
import { X } from 'lucide-react';
import { type ReactNode, useId } from 'react';
import { Button } from '@/components/ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { withCurrent } from '@/lib/page-access-bindings';
import { levelLabel, principalTypeLabel } from '@/lib/page-access-labels';
import { cn } from '@/lib/utils';

/**
 * The parts a binding row is built from, shared by the editor of a Page's policy and the editor of the wiki-wide
 * default: every control and static cell is as tall as the others, so the rows line up whatever they hold.
 */

export type Option = { value: string; label: string; disabled?: boolean };

export const principalTypeOptions = (types: readonly string[]): Option[] => types.map((type) => ({ value: type, label: principalTypeLabel(type) }));

/** The levels on offer, plus the stored one when it is not among them. */
export const levelOptions = (levels: readonly string[], current = ''): Option[] =>
  withCurrent(levels, current).map((level) => ({ value: level, label: levelLabel(level) }));

/** A select as tall as the inputs beside it, filling its cell unless a class says otherwise. */
export function OptionSelect({
  label,
  value,
  options,
  onChange,
  disabled = false,
  placeholder,
  className,
  aria,
}: {
  label: string;
  value: string;
  options: readonly Option[];
  onChange: (value: string) => void;
  disabled?: boolean;
  placeholder?: string;
  className?: string;
  /** Ties the control to an error message shown elsewhere. */
  aria?: { 'aria-invalid'?: true; 'aria-describedby'?: string };
}) {
  return (
    <Select value={value} onValueChange={onChange} disabled={disabled}>
      <SelectTrigger aria-label={label} {...aria} className={cn('w-full min-w-0 disabled:opacity-70', className)}>
        <SelectValue placeholder={placeholder} />
      </SelectTrigger>
      <SelectContent>
        {options.map((option) => (
          <SelectItem key={option.value} value={option.value} disabled={option.disabled}>
            {option.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/**
 * A Role chosen by name. A Role already bound on another row is listed but cannot be chosen again. The current value
 * when it is not among `roles` stays the choice under `unlistedLabel`; without a label it is left out, and the
 * placeholder shows instead.
 */
export function RoleSelect({
  roles,
  value,
  unlistedLabel,
  takenIds,
  onChange,
  placeholder = m['edit.page_access.role_placeholder'](),
  disabled = false,
}: {
  roles: readonly { id: string; name: string }[];
  value: string;
  unlistedLabel: string | null;
  takenIds: ReadonlySet<string>;
  onChange: (roleId: string) => void;
  placeholder?: string;
  disabled?: boolean;
}) {
  const options: Option[] = roles.map((role) => ({ value: role.id, label: role.name, disabled: role.id !== value && takenIds.has(role.id) }));
  if (value !== '' && unlistedLabel !== null && !roles.some((role) => role.id === value)) options.push({ value, label: unlistedLabel });
  return (
    <OptionSelect
      label={m['edit.page_access.principal_id']()}
      value={value}
      placeholder={placeholder}
      disabled={disabled}
      options={options}
      onChange={onChange}
    />
  );
}

/** A cell that shows a target which cannot be changed here, as tall as the controls beside it. */
export function FixedCell({ children, muted = false }: { children: ReactNode; muted?: boolean }) {
  return (
    <span
      className={cn('border-input bg-muted/40 flex h-9 min-w-0 items-center rounded-md border px-3 text-sm', muted && 'text-muted-foreground')}
      data-testid="page-access-fixed-target"
    >
      <span className="truncate">{children}</span>
    </span>
  );
}

/** The button that takes a row out of the list. */
export function RemoveRowButton({ onClick }: { onClick: () => void }) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      aria-label={m['edit.page_access.remove_row']()}
      title={m['edit.page_access.remove_row']()}
      className="text-muted-foreground hover:text-foreground"
      onClick={onClick}
    >
      <X />
    </Button>
  );
}

/** Holds the remove column's width on a row that cannot be removed, so every row lines up. */
export function RemoveColumnSpacer() {
  return <span className="size-9" aria-hidden />;
}

/** A small text link under the button it backs out of. */
export function DiscardLink({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" className="text-muted-foreground hover:text-foreground cursor-pointer text-xs underline-offset-4 hover:underline" onClick={onClick}>
      {children}
    </button>
  );
}

/**
 * The level everyone holds, set apart from the per-Role and per-user rows: it reaches every user of the wiki, so it is
 * chosen from buttons that are all in view rather than tucked into a row's select.
 */
export function EveryoneLevelField({
  levels,
  value,
  onChange,
  description,
  error,
}: {
  levels: readonly string[];
  value: string;
  onChange: (level: string) => void;
  description: string;
  error?: ReactNode;
}) {
  const name = useId();
  const descriptionId = `${name}-description`;
  return (
    <fieldset className="space-y-2" aria-describedby={descriptionId} data-testid="everyone-level">
      <legend className="text-sm font-medium">{m['edit.page_access.everyone_level_label']()}</legend>
      <p id={descriptionId} className="text-muted-foreground text-xs">
        {description}
      </p>
      <div className="bg-muted/50 inline-flex max-w-full flex-wrap gap-0.5 rounded-md border p-0.5">
        {withCurrent(levels, value).map((level) => (
          <label key={level} className="relative">
            <input type="radio" name={name} value={level} checked={value === level} onChange={() => onChange(level)} className="peer sr-only" />
            <span className="text-muted-foreground hover:text-foreground peer-checked:bg-background peer-checked:text-foreground peer-focus-visible:ring-ring block cursor-pointer rounded px-3 py-1.5 text-sm peer-checked:font-medium peer-checked:shadow-sm peer-focus-visible:ring-2">
              {levelLabel(level)}
            </span>
          </label>
        ))}
      </div>
      {error}
    </fieldset>
  );
}
