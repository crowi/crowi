'use client';

import type { TwoFactorBackupCodesResponse, TwoFactorMethod } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { useEffect, useId, useState } from 'react';
import { Button } from '@/components/ui/button';
import { DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { FormErrorList } from '@/components/ui/form-error-list';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { clearTokens } from '@/lib/auth-token';
import { halfWidthInput } from '@/lib/half-width-input';
import { useConfirmProviderLink, useDisableTwoFactor, useRegenerateBackupCodes } from '@/lib/use-two-factor';
import { BackupCodesStep, TwoFactorDialogShell } from './two-factor-dialog-shell';

type Mode =
  | { mode: 'regenerate' }
  /** While two-factor is required, turning it off only serves to set it up again with another authenticator. */
  | { mode: 'disable'; required?: boolean }
  /** `continuePath` is where a sign-in method setup goes on to once the provider is linked. */
  | { mode: 'link'; provider: string; providerLabel: string; continuePath?: string };

type Props = Mode & {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onRestoreFocus: () => void;
};

export function TwoFactorFactorDialog({ open, onOpenChange, onRestoreFocus, ...target }: Props) {
  return (
    <TwoFactorDialogShell open={open} onOpenChange={onOpenChange} onRestoreFocus={onRestoreFocus}>
      {(setLocked) => <FactorFlow target={target} open={open} setLocked={setLocked} onClose={() => onOpenChange(false)} />}
    </TwoFactorDialogShell>
  );
}

function FactorFlow({ target, open, setLocked, onClose }: { target: Mode; open: boolean; setLocked: (locked: boolean) => void; onClose: () => void }) {
  const [password, setPassword] = useState('');
  const [method, setMethod] = useState<TwoFactorMethod>('totp');
  const [code, setCode] = useState('');
  const [regenerated, setRegenerated] = useState<Pick<TwoFactorBackupCodesResponse, 'backupCodes' | 'backupCodesGeneratedAt'> | null>(null);
  const regenerate = useRegenerateBackupCodes();
  const disable = useDisableTwoFactor();
  const link = useConfirmProviderLink(target.mode === 'link' ? target.provider : '', target.mode === 'link' ? target.continuePath : undefined);
  const { mode } = target;

  const { cancel: cancelRegenerate } = regenerate;
  const { cancel: cancelDisable } = disable;
  const { cancel: cancelLink } = link;
  useEffect(() => {
    if (open) return;
    cancelRegenerate();
    cancelDisable();
    cancelLink();
  }, [open, cancelRegenerate, cancelDisable, cancelLink]);

  if (regenerated) {
    return (
      <BackupCodesStep
        codes={regenerated.backupCodes}
        generatedAt={regenerated.backupCodesGeneratedAt}
        setLocked={setLocked}
        onClose={onClose}
        onDone={onClose}
      />
    );
  }

  const isDisable = mode === 'disable';
  const replace = target.mode === 'disable' && target.required === true;
  const action = { disable, regenerate, link }[mode];
  const text =
    target.mode === 'link'
      ? {
          title: m['me.two_factor.link_heading']({ provider: target.providerLabel }),
          body: m['me.two_factor.link_body']({ provider: target.providerLabel }),
          confirm: m['me.two_factor.link_confirm'](),
        }
      : replace
        ? { title: m['me.two_factor.reset_app'](), body: m['me.two_factor.reset_app_body'](), confirm: m['me.two_factor.reset_app_confirm']() }
        : target.mode === 'disable'
          ? { title: m['me.two_factor.disable_heading'](), body: m['me.two_factor.disable_body'](), confirm: m['me.two_factor.disable_confirm']() }
          : { title: m['me.two_factor.regenerate'](), body: m['me.two_factor.regenerate_help'](), confirm: m['me.two_factor.regenerate_confirm']() };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const input = { password, method, code };
    if (mode === 'link') {
      const started = await link.run(input);
      // A full navigation: the browser leaves for the provider with the flow cookie the response set.
      if (!started) return;
      // The page can come back from the back/forward cache with this dialog open.
      setPassword('');
      setCode('');
      window.location.assign(started.authorizationUrl);
      return;
    }
    if (isDisable) {
      if (!(await disable.run(replace ? { ...input, replace } : input))) return;
      clearTokens();
      // A full navigation: the signed-out redirect of the `(auth)` layout would replace `notice`.
      window.location.assign(`/login?notice=${replace ? 'two_factor_reset' : 'two_factor_disabled'}`);
      return;
    }
    const result = await regenerate.run(input);
    if (!result) return;
    setPassword('');
    setCode('');
    setRegenerated({ backupCodes: result.backupCodes, backupCodesGeneratedAt: result.backupCodesGeneratedAt });
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>{text.title}</DialogTitle>
        <DialogDescription>{text.body}</DialogDescription>
      </DialogHeader>
      <FormErrorList errors={action.error ? [action.error.message] : []} />
      <form onSubmit={handleSubmit} className="space-y-4">
        <PasswordFactorFields password={password} onPasswordChange={setPassword} factor={{ method, code, onMethodChange: setMethod, onCodeChange: setCode }} />
        <Button type="submit" variant={isDisable ? 'destructive' : 'default'} className="w-full" disabled={action.pending}>
          {text.confirm}
        </Button>
      </form>
    </>
  );
}

/** The password, plus the second factor when the account has one. */
export function PasswordFactorFields({
  password,
  onPasswordChange,
  factor,
  disabled,
}: {
  password: string;
  onPasswordChange: (value: string) => void;
  factor?: {
    method: TwoFactorMethod;
    code: string;
    onMethodChange: (method: TwoFactorMethod) => void;
    onCodeChange: (value: string) => void;
  };
  disabled?: boolean;
}) {
  const id = useId();
  const isTotp = factor?.method === 'totp';

  return (
    <>
      <div className="space-y-2">
        <Label htmlFor={`${id}-password`}>{m['me.two_factor.password_label']()}</Label>
        <p id={`${id}-password-help`} className="text-muted-foreground text-xs">
          {m['me.two_factor.password_help']()}
        </p>
        <Input
          id={`${id}-password`}
          type="password"
          autoComplete="current-password"
          aria-describedby={`${id}-password-help`}
          maxLength={256}
          value={password}
          onChange={(e) => onPasswordChange(e.target.value)}
          disabled={disabled}
          required
          autoFocus
        />
      </div>
      {factor && (
        <div className="space-y-2">
          <Label htmlFor={`${id}-code`}>{isTotp ? m['me.two_factor.factor_code_label']() : m['me.two_factor.factor_backup_label']()}</Label>
          <p id={`${id}-code-help`} className="text-muted-foreground text-xs">
            {isTotp ? m['me.two_factor.factor_code_help']() : m['me.two_factor.factor_backup_help']()}
          </p>
          <Input
            id={`${id}-code`}
            type="text"
            inputMode={isTotp ? 'numeric' : 'text'}
            autoComplete={isTotp ? 'one-time-code' : 'off'}
            autoCapitalize={isTotp ? undefined : 'characters'}
            spellCheck={false}
            pattern={isTotp ? '\\d{6}' : undefined}
            maxLength={isTotp ? 6 : 64}
            aria-describedby={`${id}-code-help`}
            value={factor.code}
            {...halfWidthInput(factor.onCodeChange)}
            disabled={disabled}
            required
          />
          <Button
            type="button"
            variant="link"
            className="h-auto whitespace-normal p-0"
            disabled={disabled}
            onClick={() => {
              factor.onMethodChange(isTotp ? 'backup_code' : 'totp');
              factor.onCodeChange('');
            }}
          >
            {isTotp ? m['me.two_factor.factor_use_backup']() : m['me.two_factor.factor_use_app']()}
          </Button>
        </div>
      )}
    </>
  );
}
