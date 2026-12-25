'use client';

import { useEffect, useId, useRef, useState } from 'react';
import type { TwoFactorBackupCodesResponse, TwoFactorSetupResponse } from '@crowi/api-contract';
import { TwoFactorQrCode } from '@/components/two-factor/qr-code';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { FormErrorList } from '@/components/ui/form-error-list';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { halfWidthInput } from '@/lib/half-width-input';
import { useConfirmTwoFactorSetup, useStartTwoFactorSetup } from '@/lib/use-two-factor';
import * as m from '@paraglide/messages.js';
import { BackupCodesStep, TwoFactorDialogShell } from './two-factor-dialog-shell';

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onEnabled: () => void;
  onRestoreFocus: () => void;
  /** Registered keys keep working after this is turned on, which the code step says. */
  hasPasskeys: boolean;
}

export function TwoFactorSetupDialog({ open, onOpenChange, onEnabled, onRestoreFocus, hasPasskeys }: Props) {
  return (
    <TwoFactorDialogShell open={open} onOpenChange={onOpenChange} onRestoreFocus={onRestoreFocus}>
      {(setLocked) => <SetupFlow open={open} hasPasskeys={hasPasskeys} setLocked={setLocked} onClose={() => onOpenChange(false)} onEnabled={onEnabled} />}
    </TwoFactorDialogShell>
  );
}

export function SetupFlow({
  open,
  setLocked,
  onClose,
  onEnabled,
  hasPasskeys,
  onHoldChange,
  onAlreadyEnabled,
}: {
  hasPasskeys: boolean;
  open: boolean;
  setLocked: (locked: boolean) => void;
  onClose: () => void;
  onEnabled: () => void;
  /** `true` from sending the confirmation until the backup codes are done with: the screen must stay meanwhile. */
  onHoldChange?: (held: boolean) => void;
  /** The account turned out to have two-factor on already. */
  onAlreadyEnabled?: () => void;
}) {
  const id = useId();
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [enrollment, setEnrollment] = useState<(TwoFactorSetupResponse & { minutes: number }) | null>(null);
  const [enabled, setEnabled] = useState<Pick<TwoFactorBackupCodesResponse, 'backupCodes' | 'backupCodesGeneratedAt'> | null>(null);
  const start = useStartTwoFactorSetup();
  const confirm = useConfirmTwoFactorSetup();

  const [sent, setSent] = useState(false);
  const holdChange = useRef(onHoldChange);
  const alreadyEnabled = useRef(onAlreadyEnabled);
  useEffect(() => {
    holdChange.current = onHoldChange;
    alreadyEnabled.current = onAlreadyEnabled;
  });
  useEffect(() => {
    holdChange.current?.(sent);
  }, [sent]);
  const startErrorCode = start.error?.code;
  useEffect(() => {
    if (startErrorCode === 'TWO_FACTOR_ALREADY_ENABLED') alreadyEnabled.current?.();
  }, [startErrorCode]);

  // Closing may only hide the content for a while; the request must not land after it.
  const { cancel: cancelStart } = start;
  const { cancel: cancelConfirm } = confirm;
  useEffect(() => {
    if (open) return;
    cancelStart();
    cancelConfirm();
  }, [open, cancelStart, cancelConfirm]);

  const handlePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    // Leave an expired enrollment behind before asking for a new one.
    setEnrollment(null);
    confirm.reset();
    const result = await start.run({ password });
    if (!result) return;
    setPassword('');
    setCode('');
    setEnrollment({ ...result, minutes: Math.max(1, Math.round((new Date(result.expiresAt).getTime() - Date.now()) / 60_000)) });
  };

  const handleCode = async (e: React.FormEvent) => {
    e.preventDefault();
    setSent(true);
    const result = await confirm.run({ code });
    if (!result) {
      setSent(false);
      return;
    }
    setEnrollment(null);
    setEnabled({ backupCodes: result.backupCodes, backupCodesGeneratedAt: result.backupCodesGeneratedAt });
  };

  if (enabled) {
    return (
      <BackupCodesStep
        codes={enabled.backupCodes}
        generatedAt={enabled.backupCodesGeneratedAt}
        setLocked={setLocked}
        onClose={onClose}
        onDone={(confirmed) => {
          if (confirmed) onEnabled();
          onClose();
        }}
      />
    );
  }

  const errorCode = start.error?.code ?? confirm.error?.code;
  const blocked =
    errorCode === 'AUTH_REQUEST_REJECTED'
      ? [m['me.two_factor.origin_blocked_person'](), m['errors.auth_request_rejected']()]
      : errorCode === 'TWO_FACTOR_ENCRYPTION_UNAVAILABLE'
        ? [m['me.two_factor.encryption_blocked_person'](), m['me.two_factor.encryption_blocked_operator']()]
        : null;
  if (blocked) {
    return (
      <>
        <DialogHeader>
          <DialogTitle>{m['me.two_factor.setup_heading']()}</DialogTitle>
        </DialogHeader>
        <Alert variant="destructive">
          <AlertDescription>
            {blocked.map((line) => (
              <p key={line}>{line}</p>
            ))}
          </AlertDescription>
        </Alert>
      </>
    );
  }

  // An expired enrollment cannot be confirmed: start over from the password.
  const expired = confirm.error?.code === 'TWO_FACTOR_ENROLLMENT_EXPIRED';

  if (!enrollment || expired) {
    const message = start.error?.message ?? confirm.error?.message;
    return (
      <>
        <DialogHeader>
          <DialogTitle>{m['me.two_factor.setup_heading']()}</DialogTitle>
          <DialogDescription id={`${id}-help`}>{m['me.two_factor.password_help']()}</DialogDescription>
        </DialogHeader>
        <FormErrorList errors={message ? [message] : []} />
        <form onSubmit={handlePassword} className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor={`${id}-password`}>{m['me.two_factor.password_label']()}</Label>
            <Input
              id={`${id}-password`}
              type="password"
              autoComplete="current-password"
              aria-describedby={`${id}-help`}
              maxLength={256}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
              autoFocus
            />
          </div>
          <Button type="submit" className="w-full" disabled={start.pending}>
            {m['me.two_factor.enable']()}
          </Button>
        </form>
      </>
    );
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle>{m['me.two_factor.setup_heading']()}</DialogTitle>
        <DialogDescription>{m['me.two_factor.setup_lead']()}</DialogDescription>
      </DialogHeader>
      <TwoFactorQrCode value={enrollment.otpauthUri} label={m['me.two_factor.qr_label']()} />
      <div className="min-w-0 space-y-1">
        <p className="text-sm font-medium">{m['me.two_factor.manual_secret_label']()}</p>
        <p className="text-muted-foreground text-xs">{m['me.two_factor.manual_secret_help']()}</p>
        <code className="bg-muted block rounded-md p-2 text-sm break-all">{enrollment.manualEntrySecret}</code>
      </div>
      <p className="text-muted-foreground text-xs">{m['me.two_factor.setup_expires']({ minutes: enrollment.minutes })}</p>
      {hasPasskeys && (
        <Alert>
          <AlertDescription>{m['passkey.s44']()}</AlertDescription>
        </Alert>
      )}
      <FormErrorList errors={confirm.error ? [confirm.error.message] : []} />
      <form onSubmit={handleCode} className="space-y-4">
        <div className="space-y-2">
          <Label htmlFor={`${id}-code`}>{m['me.two_factor.setup_code_label']()}</Label>
          <p id={`${id}-code-help`} className="text-muted-foreground text-xs">
            {m['me.two_factor.setup_code_help']()}
          </p>
          <Input
            id={`${id}-code`}
            type="text"
            inputMode="numeric"
            autoComplete="one-time-code"
            pattern={'\\d{6}'}
            maxLength={6}
            aria-describedby={`${id}-code-help`}
            value={code}
            {...halfWidthInput(setCode)}
            required
            autoFocus
          />
        </div>
        <Button type="submit" className="w-full" disabled={confirm.pending}>
          {m['me.two_factor.setup_confirm']()}
        </Button>
      </form>
    </>
  );
}
