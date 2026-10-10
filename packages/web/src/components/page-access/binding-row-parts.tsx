'use client';

import { m } from '@paraglide/messages.js';
import { X } from 'lucide-react';
import type { ReactNode } from 'react';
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
}: {
  label: string;
  value: string;
  options: readonly Option[];
  onChange: (value: string) => void;
  disabled?: boolean;
  placeholder?: string;
  className?: string;
}) {
  return (
    <Select value={value} onValueChange={onChange} disabled={disabled}>
      <SelectTrigger aria-label={label} className={cn('w-full min-w-0 disabled:opacity-70', className)}>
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
