'use client';

import type { AdminUserListItem, ResetTwoFactorResponse } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { Loader2 } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { userLabel } from '@/components/admin/user-action-dialogs';
import { RecentSignIn } from '@/components/recent-sign-in';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { FormErrorList } from '@/components/ui/form-error-list';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { type ResetTwoFactorOutcome, useResetAdminUserTwoFactor } from '@/lib/use-admin-users';
import { useAuth } from '@/lib/use-auth';
import { useAuthProviders } from '@/lib/use-auth-providers';
import { useTokenUserId } from '@/lib/use-token-user-id';

interface TwoFactorResetDialogProps {
  user: AdminUserListItem | null;
  onOpenChange: (open: boolean) => void;
}

/** Confirm, sign in again if the server asks, and report: the three steps of one dialog. */
export function TwoFactorResetDialog({ user, onOpenChange }: TwoFactorResetDialogProps) {
  // While a request is out, neither Escape nor a click outside may close the dialog and lose its answer.
  const [locked, setLocked] = useState(false);
  const keep = (event: Event) => {
    if (locked) event.preventDefault();
  };

  return (
    <Dialog open={user !== null} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto" showCloseButton={!locked} onEscapeKeyDown={keep} onInteractOutside={keep}>
        {user && <ResetFlow key={user._id} user={user} setLocked={setLocked} onClose={() => onOpenChange(false)} />}
      </DialogContent>
    </Dialog>
  );
}

type Step = { kind: 'confirm'; error?: string } | { kind: 'sending' } | { kind: 'recent' } | { kind: 'result'; outcome: ResultOutcome };
type ResultOutcome = Exclude<ResetTwoFactorOutcome, { kind: 'recent-auth-required' } | { kind: 'refused' }>;

function ResetFlow({ user, setLocked, onClose }: { user: AdminUserListItem; setLocked: (locked: boolean) => void; onClose: () => void }) {
  const reasonId = useId();
  const helpId = useId();
  const errorId = useId();
  const { user: admin } = useAuth();
  const tokenUserId = useTokenUserId();
  const [openedBy] = useState(tokenUserId);
  const { mutateAsync } = useResetAdminUserTwoFactor();
  const { data: providers } = useAuthProviders();
  const providerLabels = useMemo(() => new Map((providers ?? []).map((p) => [p.name, p.buttonLabel])), [providers]);

  const [step, setStep] = useState<Step>({ kind: 'confirm' });
  const [reason, setReason] = useState('');
  const [reasonMissing, setReasonMissing] = useState(false);
  // Each new demand to sign in starts from an empty form.
  const [signInRound, setSignInRound] = useState(0);
  const sendingRef = useRef(false);

  // The reason was written by the administrator who opened this; another account must not send it.
  const switched = tokenUserId !== null && tokenUserId !== openedBy;
  useEffect(() => {
    if (switched) onClose();
  }, [switched, onClose]);

  const name = userLabel(user);
  const listProviders = (slugs: string[]) => slugs.map((slug) => providerLabels.get(slug) ?? slug).join(', ');

  const send = async () => {
    const trimmed = reason.trim();
    if (!trimmed) {
      setReasonMissing(true);
      return;
    }
    if (sendingRef.current || switched) return;
    sendingRef.current = true;
    setReasonMissing(false);
    setStep({ kind: 'sending' });
    setLocked(true);
    const outcome = await mutateAsync({ id: user._id, reason: trimmed });
    sendingRef.current = false;
    setLocked(false);
    if (outcome.kind === 'recent-auth-required') {
      setSignInRound((round) => round + 1);
      setStep({ kind: 'recent' });
    } else if (outcome.kind === 'refused') {
      setStep({ kind: 'confirm', error: outcome.message });
    } else {
      setStep({ kind: 'result', outcome });
    }
  };

  const sending = step.kind === 'sending';

  return (
    <>
      <DialogHeader>
        <DialogTitle>{m['admin.users.two_factor.title']()}</DialogTitle>
        {(step.kind === 'confirm' || sending) && (
          <DialogDescription className="[overflow-wrap:anywhere]">{m['admin.users.two_factor.removes']({ name })}</DialogDescription>
        )}
        {step.kind === 'recent' && (
          <DialogDescription className="[overflow-wrap:anywhere]">{m['admin.users.two_factor.sign_in_again']({ email: admin?.email ?? '' })}</DialogDescription>
        )}
        {step.kind === 'result' && (
          <DialogDescription asChild>
            <div role="status" className="space-y-2 [overflow-wrap:anywhere]">
              <ResultMessages outcome={step.outcome} name={name} listProviders={listProviders} />
            </div>
          </DialogDescription>
        )}
      </DialogHeader>

      {(step.kind === 'confirm' || sending) && (
        <form
          className="min-w-0 space-y-4"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            void send();
          }}
        >
          <div className="text-muted-foreground space-y-2 text-sm [overflow-wrap:anywhere]">
            <p>{m['admin.users.two_factor.keeps']()}</p>
            {user.linkedProviders.length > 0 && <p>{m['admin.users.two_factor.linked']({ providers: listProviders(user.linkedProviders) })}</p>}
            <p>{m['admin.users.two_factor.confirm_identity']()}</p>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={reasonId}>{m['admin.users.two_factor.reason_label']()}</Label>
            <Textarea
              id={reasonId}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              maxLength={500}
              disabled={sending}
              aria-invalid={reasonMissing}
              aria-describedby={reasonMissing ? `${helpId} ${errorId}` : helpId}
              className="[overflow-wrap:anywhere]"
            />
            <p id={helpId} className="text-muted-foreground text-xs">
              {m['admin.users.two_factor.reason_help']()}
            </p>
            {reasonMissing && (
              <p id={errorId} className="text-destructive text-xs" role="alert">
                {m['admin.users.two_factor.reason_required']()}
              </p>
            )}
          </div>
          {step.kind === 'confirm' && step.error && <FormErrorList errors={[step.error]} />}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose} disabled={sending}>
              {m['admin.users.action.confirm_cancel']()}
            </Button>
            <Button type="submit" variant="destructive" disabled={sending}>
              {sending && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
              {m['admin.users.two_factor.submit']()}
            </Button>
          </DialogFooter>
        </form>
      )}

      {step.kind === 'recent' && openedBy && (
        <div className="min-w-0 space-y-4">
          <p className="text-muted-foreground text-sm">{m['admin.users.two_factor.cannot_sign_in']()}</p>
          <RecentSignIn
            key={signInRound}
            ownerId={openedBy}
            currentEmail={admin?.email ?? ''}
            onSignedIn={() => void send()}
            onCancel={() => setStep({ kind: 'confirm' })}
          />
        </div>
      )}

      {step.kind === 'result' && (
        <DialogFooter>
          <Button type="button" autoFocus onClick={onClose}>
            {m['admin.users.action.reset_password_close']()}
          </Button>
        </DialogFooter>
      )}
    </>
  );
}

function ResultMessages({ outcome, name, listProviders }: { outcome: ResultOutcome; name: string; listProviders: (slugs: string[]) => string }) {
  switch (outcome.kind) {
    case 'self':
      return <p>{m['admin.users.two_factor.self']()}</p>;
    case 'not-found':
      return <p>{m['admin.users.action.user_not_found']()}</p>;
    case 'unknown':
      return <p>{m['admin.users.two_factor.unknown']()}</p>;
    case 'done':
      return <RemovalMessages result={outcome.result} name={name} listProviders={listProviders} />;
  }
}

function RemovalMessages({ result, name, listProviders }: { result: ResetTwoFactorResponse; name: string; listProviders: (slugs: string[]) => string }) {
  if (!result.removed) return <p>{m['admin.users.two_factor.nothing']({ name })}</p>;
  return (
    <>
      <p>{m['admin.users.two_factor.done']({ name })}</p>
      <p>{result.mail === 'sent' ? m['admin.users.two_factor.mail_sent']() : m['admin.users.two_factor.mail_failed']()}</p>
      {!result.auditRecorded && <p>{m['admin.users.two_factor.audit_failed']()}</p>}
      {result.linkedProviders === null && <p>{m['admin.users.two_factor.linked_unknown']()}</p>}
      {result.linkedProviders && result.linkedProviders.length > 0 && (
        <p>{m['admin.users.two_factor.linked']({ providers: listProviders(result.linkedProviders) })}</p>
      )}
    </>
  );
}
