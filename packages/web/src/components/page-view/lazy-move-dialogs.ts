import type { ComponentProps } from 'react';
import { lazyDialog } from '@/lib/lazy-dialog';
import type { PortalizeDialog as PortalizeDialogType } from './portalize-dialog';
import type { RenameDialog as RenameDialogType } from './rename-dialog';

export const RenameDialog = lazyDialog<ComponentProps<typeof RenameDialogType>>(() => import('./rename-dialog').then((mod) => mod.RenameDialog));
export const PortalizeDialog = lazyDialog<ComponentProps<typeof PortalizeDialogType>>(() => import('./portalize-dialog').then((mod) => mod.PortalizeDialog));
