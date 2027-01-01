'use client';

import * as React from 'react';
import * as m from '@paraglide/messages.js';
import { XIcon } from 'lucide-react';
import { Dialog as DialogPrimitive } from 'radix-ui';

import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { useReturnFocus } from '@/components/ui/use-return-focus';
import { useClosePageContentOverlays } from '@/components/page-view/page-content-boundary';

/**
 * Which layer a dialog belongs to. `application` (the default) is every
 * dialog the application owns. `content` is only for a dialog that shows
 * page body content enlarged (table fullscreen, diagram lightbox): it sits
 * below every application dialog, and opening an application dialog closes
 * it. The layer is chosen by the React component that renders the dialog;
 * nothing from a page body can reach this prop.
 */
export type DialogLayer = 'application' | 'content';

const OVERLAY_LAYER_CLASS: Record<DialogLayer, string> = {
  application: 'z-50',
  content: 'z-[44]',
};

const CONTENT_LAYER_CLASS: Record<DialogLayer, string> = {
  application: 'z-50',
  content: 'z-[45]',
};

function Dialog({ ...props }: React.ComponentProps<typeof DialogPrimitive.Root>) {
  return <DialogPrimitive.Root data-slot="dialog" {...props} />;
}

function DialogTrigger({ ...props }: React.ComponentProps<typeof DialogPrimitive.Trigger>) {
  return <DialogPrimitive.Trigger data-slot="dialog-trigger" {...props} />;
}

function DialogPortal({ ...props }: React.ComponentProps<typeof DialogPrimitive.Portal>) {
  return <DialogPrimitive.Portal data-slot="dialog-portal" {...props} />;
}

function DialogClose({ ...props }: React.ComponentProps<typeof DialogPrimitive.Close>) {
  return <DialogPrimitive.Close data-slot="dialog-close" {...props} />;
}

function DialogOverlay({ className, layer = 'application', ...props }: React.ComponentProps<typeof DialogPrimitive.Overlay> & { layer?: DialogLayer }) {
  return (
    <DialogPrimitive.Overlay
      data-slot="dialog-overlay"
      className={cn(
        'data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 fixed inset-0 bg-black/50 dark:bg-black/70',
        className,
        OVERLAY_LAYER_CLASS[layer],
      )}
      {...props}
    />
  );
}

function DialogContent({
  className,
  children,
  showCloseButton = true,
  layer = 'application',
  onOpenAutoFocus,
  onCloseAutoFocus,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Content> & {
  showCloseButton?: boolean;
  layer?: DialogLayer;
}) {
  const closeContentOverlays = useClosePageContentOverlays();
  const { probe, handleCloseAutoFocus } = useReturnFocus(onCloseAutoFocus);
  const handleOpenAutoFocus = React.useCallback(
    (event: Event) => {
      // An application dialog opening replaces any enlarged body content;
      // a content-layer dialog never closes its siblings.
      if (layer === 'application') closeContentOverlays('application-open');
      onOpenAutoFocus?.(event);
    },
    [layer, closeContentOverlays, onOpenAutoFocus],
  );
  return (
    <DialogPortal data-slot="dialog-portal">
      <DialogOverlay layer={layer} />
      <DialogPrimitive.Content
        data-slot="dialog-content"
        className={cn(
          'bg-popover data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 fixed top-[50%] left-[50%] grid w-full max-w-[calc(100%-2rem)] max-h-[calc(100dvh-2rem)] translate-x-[-50%] translate-y-[-50%] gap-4 overflow-y-auto rounded-lg border border-border p-6 shadow-popover duration-200 outline-none sm:max-w-lg',
          className,
          CONTENT_LAYER_CLASS[layer],
        )}
        onOpenAutoFocus={handleOpenAutoFocus}
        onCloseAutoFocus={handleCloseAutoFocus}
        {...props}
      >
        {probe}
        {children}
        {showCloseButton && (
          <DialogPrimitive.Close
            data-slot="dialog-close"
            className="ring-offset-background focus:ring-ring data-[state=open]:bg-accent data-[state=open]:text-muted-foreground absolute top-4 right-4 rounded-xs opacity-70 transition-opacity hover:opacity-100 focus:ring-2 focus:ring-offset-2 focus:outline-hidden disabled:pointer-events-none [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4"
          >
            <XIcon />
            <span className="sr-only">{m['common.close']()}</span>
          </DialogPrimitive.Close>
        )}
      </DialogPrimitive.Content>
    </DialogPortal>
  );
}

function DialogHeader({ className, ...props }: React.ComponentProps<'div'>) {
  return <div data-slot="dialog-header" className={cn('flex flex-col gap-2 text-center sm:text-left', className)} {...props} />;
}

function DialogFooter({
  className,
  showCloseButton = false,
  children,
  ...props
}: React.ComponentProps<'div'> & {
  showCloseButton?: boolean;
}) {
  return (
    <div data-slot="dialog-footer" className={cn('flex flex-col-reverse gap-2 sm:flex-row sm:justify-end', className)} {...props}>
      {children}
      {showCloseButton && (
        <DialogPrimitive.Close asChild>
          <Button variant="outline">{m['common.close']()}</Button>
        </DialogPrimitive.Close>
      )}
    </div>
  );
}

function DialogTitle({ className, ...props }: React.ComponentProps<typeof DialogPrimitive.Title>) {
  return <DialogPrimitive.Title data-slot="dialog-title" className={cn('text-lg leading-none font-semibold', className)} {...props} />;
}

function DialogDescription({ className, ...props }: React.ComponentProps<typeof DialogPrimitive.Description>) {
  return <DialogPrimitive.Description data-slot="dialog-description" className={cn('text-muted-foreground text-sm', className)} {...props} />;
}

export { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogOverlay, DialogPortal, DialogTitle, DialogTrigger };
