'use client';

import type { TwoFactorStatusResponse } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { getLocale } from '@paraglide/runtime.js';
import { useRef, useState } from 'react';
import { PasskeyReviewLink } from '@/components/passkey/passkey-review-link';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { LoadingSpinner } from '@/components/ui/loading-spinner';
import { useHasPasskeys } from '@/lib/use-passkeys';
import { useTwoFactorStatus } from '@/lib/use-two-factor';
import { TwoFactorFactorDialog } from './two-factor-factor-dialog';
import { TwoFactorSetupDialog } from './two-factor-setup-dialog';

const LOW_BACKUP_CODES = 3;

type Dialog = 'setup' | 'regenerate' | 'disable';

export function TwoFactorSection({ ownerId }: { ownerId: string }) {
  const { data: status, isLoading } = useTwoFactorStatus();
  const hasPasskeys = useHasPasskeys(ownerId);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [justEnabled, setJustEnabled] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);

  if (isLoading) return <LoadingSpinner />;
  if (!status) {
    return (
      <Alert variant="destructive">
        <AlertDescription>{m['me.two_factor.load_failed']()}</AlertDescription>
      </Alert>
    );
  }

  const openDialog = (next: Dialog, opener: HTMLElement) => {
    openerRef.current = opener;
    setJustEnabled(false);
    setDialog(next);
  };
  const close = () => setDialog(null);
  // Turning it on removes the button that opened the dialog.
  const restoreFocus = () => (openerRef.current?.isConnected ? openerRef.current : rootRef.current)?.focus();

  return (
    <div ref={rootRef} tabIndex={-1} className="min-w-0 space-y-4">
      {justEnabled && (
        <Alert variant="success">
          <AlertDescription>
            <p>{m['me.two_factor.enabled_done']()}</p>
            {hasPasskeys && (
              <>
                <p>{m['passkey.s44']()}</p>
                <PasskeyReviewLink />
              </>
            )}
          </AlertDescription>
        </Alert>
      )}
      <TwoFactorState status={status} onOpen={openDialog} />

      {/* Outside the state branches: enabling changes the state while the codes are still on screen. */}
      <TwoFactorSetupDialog
        open={dialog === 'setup'}
        hasPasskeys={hasPasskeys}
        onOpenChange={close}
        onEnabled={() => setJustEnabled(true)}
        onRestoreFocus={restoreFocus}
      />
      <TwoFactorFactorDialog mode="regenerate" open={dialog === 'regenerate'} onOpenChange={close} onRestoreFocus={restoreFocus} />
      <TwoFactorFactorDialog mode="disable" required={status.required} open={dialog === 'disable'} onOpenChange={close} onRestoreFocus={restoreFocus} />
    </div>
  );
}

function TwoFactorState({ status, onOpen }: { status: TwoFactorStatusResponse; onOpen: (dialog: Dialog, opener: HTMLElement) => void }) {
  if (!status.enabled) {
    if (!status.hasPassword) {
      return (
        <div className="space-y-1 text-sm">
          <p className="font-medium">{m['me.two_factor.federated_heading']()}</p>
          <p className="text-muted-foreground">{m['me.two_factor.federated_body']()}</p>
        </div>
      );
    }
    if (!status.encryptionAvailable) {
      return (
        <Alert>
          <AlertDescription>
            <p>{m['me.two_factor.encryption_blocked_person']()}</p>
            <p>{m['me.two_factor.encryption_blocked_operator']()}</p>
          </AlertDescription>
        </Alert>
      );
    }
    return (
      <div className="space-y-3">
        <p className="text-sm font-medium">{m['me.two_factor.status_off']()}</p>
        <Button type="button" className="h-auto whitespace-normal" onClick={(e) => onOpen('setup', e.currentTarget)}>
          {m['me.two_factor.enable']()}
        </Button>
      </div>
    );
  }

  const date = status.enabledAt ? new Date(status.enabledAt).toLocaleDateString(getLocale() === 'ja' ? 'ja-JP' : 'en-US') : null;

  return (
    <div className="space-y-3 text-sm">
      <div>
        <p className="font-medium">{m['me.two_factor.status_on']()}</p>
        {date && <p className="text-muted-foreground">{m['me.two_factor.enabled_at']({ date })}</p>}
        <p className="text-muted-foreground">{m['me.two_factor.codes_remaining']({ count: status.backupCodesRemaining })}</p>
      </div>

      {!status.hasPassword ? (
        <Alert>
          <AlertDescription>{m['me.two_factor.operator_only']()}</AlertDescription>
        </Alert>
      ) : (
        <>
          {!status.backupCodesConfirmed && (
            <Alert variant="destructive">
              <AlertDescription>{m['me.two_factor.codes_unconfirmed']()}</AlertDescription>
            </Alert>
          )}
          {status.backupCodesRemaining <= LOW_BACKUP_CODES && (
            <Alert>
              <AlertDescription>{m['me.two_factor.codes_low']()}</AlertDescription>
            </Alert>
          )}
          {status.required && <p className="text-muted-foreground">{m['me.two_factor.required_note']()}</p>}
          <div className="flex flex-wrap gap-2">
            <Button type="button" variant="outline" className="h-auto whitespace-normal" onClick={(e) => onOpen('regenerate', e.currentTarget)}>
              {m['me.two_factor.regenerate']()}
            </Button>
            <Button type="button" variant="outline" className="h-auto max-w-full shrink whitespace-normal" onClick={(e) => onOpen('disable', e.currentTarget)}>
              {status.required ? m['me.two_factor.reset_app']() : m['me.two_factor.disable']()}
            </Button>
          </div>
        </>
      )}
    </div>
  );
}
