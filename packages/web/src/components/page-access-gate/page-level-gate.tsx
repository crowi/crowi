'use client';

import { m } from '@paraglide/messages.js';
import type { ComponentProps, ReactNode } from 'react';
import { DropdownMenuItem } from '@/components/ui/dropdown-menu';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { levelLabel } from '@/lib/page-access-labels';
import { type PagePermissionLevel, usePageLevelGate } from '@/lib/use-page-level-gate';
import { cn } from '@/lib/utils';

/**
 * A dropdown item that stays listed but greyed out when the viewer lacks `required`, naming the level it needs in a
 * tooltip — so the viewer learns why instead of opening a dialog that ends in a 403. It is not Radix-`disabled`: that
 * drops pointer events, and the tooltip needs the hover.
 */
export function PageLevelGatedMenuItem({
  pageId,
  required,
  icon,
  label,
  onSelect,
  className,
  ...itemProps
}: { pageId: string; required: PagePermissionLevel; icon: ReactNode; label: string } & Omit<ComponentProps<typeof DropdownMenuItem>, 'children' | 'disabled'>) {
  const denied = usePageLevelGate(pageId).denies(required);
  const item = (
    <DropdownMenuItem
      {...itemProps}
      aria-disabled={denied || undefined}
      onSelect={denied ? (event) => event.preventDefault() : onSelect}
      className={cn(className, denied && 'cursor-not-allowed opacity-50 focus:bg-transparent')}
    >
      {icon}
      {label}
    </DropdownMenuItem>
  );
  if (!denied) return item;
  return (
    <Tooltip>
      <TooltipTrigger asChild>{item}</TooltipTrigger>
      <TooltipContent side="left">{m['page.action_requires_level']({ level: levelLabel(required) })}</TooltipContent>
    </Tooltip>
  );
}
