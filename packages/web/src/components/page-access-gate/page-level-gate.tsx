'use client';

import * as m from '@paraglide/messages.js';
import { type ComponentProps, type ReactNode, useId } from 'react';
import { DropdownMenuItem } from '@/components/ui/dropdown-menu';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { notify } from '@/lib/notify';
import { levelLabel } from '@/lib/page-access-labels';
import { type PagePermissionLevel, usePageLevelGate } from '@/lib/use-page-level-gate';
import { cn } from '@/lib/utils';

/**
 * A dropdown item that stays listed but greyed out when the viewer lacks `required`, naming the level it needs in a
 * tooltip, as its description, and in a notice when it is selected — so the viewer learns why instead of opening a
 * dialog that ends in a 403. It is not Radix-`disabled`: that drops pointer events, and the tooltip needs the hover.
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
  const reasonId = useId();
  const reason = m['page.action_requires_level']({ level: levelLabel(required) });
  const item = (
    <DropdownMenuItem
      {...itemProps}
      aria-disabled={denied || undefined}
      aria-describedby={denied ? reasonId : undefined}
      // A touch screen never shows the hover tooltip, so selecting the item says why instead.
      onSelect={
        denied
          ? (event) => {
              event.preventDefault();
              notify.info(reason);
            }
          : onSelect
      }
      className={cn(className, denied && 'cursor-not-allowed opacity-50 focus:bg-transparent')}
    >
      {icon}
      {label}
      {denied && (
        <span id={reasonId} hidden>
          {reason}
        </span>
      )}
    </DropdownMenuItem>
  );
  if (!denied) return item;
  return (
    <Tooltip>
      <TooltipTrigger asChild>{item}</TooltipTrigger>
      <TooltipContent side="left">{reason}</TooltipContent>
    </Tooltip>
  );
}
