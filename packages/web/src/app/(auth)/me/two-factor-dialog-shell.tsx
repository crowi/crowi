'use client';

import { type ReactNode, useEffect, useState } from 'react';
import { BackupCodesPanel } from '@/components/two-factor/backup-codes-panel';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { FormErrorList } from '@/components/ui/form-error-list';
import { useAcknowledgeBackupCodes } from '@/lib/use-two-factor';
import * as m from '@paraglide/messages.js';

/**
 * The dialog both two-factor flows run in. `children` lives inside the content, so
 * closing discards whatever secrets its state holds. While it reports `setLocked`,
 * only its own buttons close the dialog.
 */
export function TwoFactorDialogShell({
  open,
  onOpenChange,
  onRestoreFocus,
  required,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** These dialogs have no `DialogTrigger`, so the caller puts focus back itself. */
  onRestoreFocus: () => void;
  /** No way to close it: what it asks for is not optional. */
  required?: boolean;
  children: (setLocked: (locked: boolean) => void) => ReactNode;
}) {
  const [locked, setLocked] = useState(false);
  const held = locked || required === true;
  const keep = (event: Event) => {
    if (held) event.preventDefault();
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-h-[90vh] overflow-y-auto"
        showCloseButton={!held}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          onRestoreFocus();
        }}
        onEscapeKeyDown={keep}
        onInteractOutside={keep}
      >
        {children(setLocked)}
      </DialogContent>
    </Dialog>
  );
}

/** Shows a new set of codes once and records that they were saved. */
export function BackupCodesStep({
  codes,
  generatedAt,
  setLocked,
  onDone,
  onClose,
}: {
  codes: string[];
  generatedAt: string;
  setLocked: (locked: boolean) => void;
  /** `confirmed: false` means another tab has since made a new set. */
  onDone: (confirmed: boolean) => void;
  onClose: () => void;
}) {
  const acknowledge = useAcknowledgeBackupCodes();

  useEffect(() => {
    setLocked(true);
    return () => setLocked(false);
  }, [setLocked]);

  const handleAcknowledge = async () => {
    const result = await acknowledge.run({ backupCodesGeneratedAt: generatedAt });
    if (result) onDone(result.backupCodesConfirmed);
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle data-print-area>{m['me.two_factor.codes_heading']()}</DialogTitle>
      </DialogHeader>
      <FormErrorList errors={acknowledge.error ? [acknowledge.error.message] : []} />
      <BackupCodesPanel codes={codes} acknowledging={acknowledge.pending} onAcknowledge={handleAcknowledge} onClose={onClose} />
    </>
  );
}
