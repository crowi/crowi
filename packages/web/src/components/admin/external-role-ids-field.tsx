'use client';

import type { ReactNode } from 'react';
import type { ExternalRolesResponse } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { Label } from '@/components/ui/label';
import { normalizeStringArrayText } from '@/components/admin/plugin-config-form';
import { directoryReasonText, useExternalRoles } from '@/lib/use-admin-auth-providers';

interface ExternalRoleIdsFieldProps {
  /** The sign-in provider whose group roles the field holds. */
  provider: string;
  /** The raw one-ID-per-line text, which stays the form's state. */
  text: string;
  onTextChange: (text: string) => void;
  /** The plain textarea, shown whenever the roles cannot be listed. */
  fallback: ReactNode;
  disabled: boolean;
  id: string;
  label: ReactNode;
}

/** A list of external role IDs, picked by role name when the provider can list its group's roles. */
export function ExternalRoleIdsField({ provider, text, onTextChange, fallback, disabled, id, label }: ExternalRoleIdsFieldProps) {
  const { data, isError } = useExternalRoles(provider, { enabled: true });

  if (data?.status !== 'ok') {
    const note = fallbackNote(data, isError);
    return (
      <div className="space-y-1.5">
        <Label htmlFor={id}>{label}</Label>
        {fallback}
        {note && <p className="text-muted-foreground text-xs">{note}</p>}
      </div>
    );
  }

  const selected = [...new Set(normalizeStringArrayText(text))];
  const listed = new Set(data.roles.map((role) => role.id));
  const missing = selected.filter((roleId) => !listed.has(roleId));
  const toggle = (roleId: string, checked: boolean) => {
    onTextChange((checked ? [...selected, roleId] : selected.filter((other) => other !== roleId)).join('\n'));
  };
  const checkbox = (roleId: string, name: ReactNode) => (
    <label key={roleId} className="flex items-center gap-2 text-sm">
      <input type="checkbox" checked={selected.includes(roleId)} onChange={(e) => toggle(roleId, e.target.checked)} />
      {name}
    </label>
  );

  return (
    <fieldset id={id} disabled={disabled} className="space-y-1.5">
      <legend className="mb-1.5 text-sm font-medium">{label}</legend>
      <div className="max-h-64 max-w-md space-y-1.5 overflow-y-auto rounded-md border p-3">
        {data.roles.length === 0 && missing.length === 0 && <p className="text-muted-foreground text-sm">{m['admin.plugins.external_roles.empty']()}</p>}
        {data.roles.map((role) => checkbox(role.id, <span className="break-all">{role.name}</span>))}
        {missing.map((roleId) =>
          checkbox(
            roleId,
            <span className="break-all">
              <span className="font-mono">{roleId}</span>
              <span className="ml-2 text-xs text-amber-700 dark:text-amber-300">{m['admin.plugins.external_roles.missing']()}</span>
            </span>,
          ),
        )}
      </div>
    </fieldset>
  );
}

/** Why the textarea is shown instead of the names; nothing while the roles are still loading. */
function fallbackNote(data: ExternalRolesResponse | undefined, isError: boolean): string | null {
  if (data?.status === 'unavailable') return m['admin.plugins.external_roles.token_required']();
  if (data?.status === 'failed') return m['admin.plugins.external_roles.read_failed']({ reason: directoryReasonText(data.reason) });
  if (isError) return m['admin.plugins.external_roles.read_failed']({ reason: directoryReasonText('unknown') });
  return null;
}
