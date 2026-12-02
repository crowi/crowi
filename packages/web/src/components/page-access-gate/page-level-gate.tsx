'use client';

import { m } from '@paraglide/messages.js';
import type { ComponentProps, ReactNode } from 'react';
import { DropdownMenuItem } from '@/components/ui/dropdown-menu';
import { levelLabel } from '@/lib/page-access-labels';
import { type PagePermissionLevel, usePageLevelGate } from '@/lib/use-page-level-gate';

/**
 * A dropdown item that stays listed but greyed out, with the level it needs, when the viewer lacks `required` — so the
 * viewer learns why instead of opening a dialog that ends in a 403.
 */
export function PageLevelGatedMenuItem({
  pageId,
  required,
  icon,
  label,
  ...itemProps
}: { pageId: string; required: PagePermissionLevel; icon: ReactNode; label: string } & Omit<ComponentProps<typeof DropdownMenuItem>, 'children' | 'disabled'>) {
  const denied = usePageLevelGate(pageId).denies(required);
  return (
    <DropdownMenuItem {...itemProps} disabled={denied}>
      {icon}
      {denied ? (
        <span className="flex flex-col">
          <span>{label}</span>
          <span className="text-xs text-muted-foreground">{m['page.action_requires_level']({ level: levelLabel(required) })}</span>
        </span>
      ) : (
        label
      )}
    </DropdownMenuItem>
  );
}
