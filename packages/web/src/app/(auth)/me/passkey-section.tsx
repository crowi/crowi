'use client';

import type { PasskeySummary } from '@crowi/api-contract';
import { m } from '@paraglide/messages.js';
import { getLocale } from '@paraglide/runtime.js';
import { useCallback, useRef, useState, useSyncExternalStore } from 'react';
import { PASSKEYS_ANCHOR, registerPasskeysHeading } from '@/components/passkey/passkey-review-link';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { LoadingSpinner } from '@/components/ui/loading-spinner';
import { getAccessToken } from '@/lib/auth-token';
import { subscribeAuthTokenChange } from '@/lib/auth-token-store';
import { readUserId } from '@/lib/editor-reauth-account';
import { supportsPasskeys } from '@/lib/passkey-browser';
import { usePasskeyCapability, usePasskeyStatus } from '@/lib/use-passkeys';
import { PasskeyManageDialog, type PasskeyManagementTarget } from './passkey-manage-dialog';
import { PasskeyRegistrationDialog } from './passkey-registration-dialog';

const MAX_PASSKEYS = 10;

/** A write from another tab reaches `storage` only; one from this tab reaches the token store only. */
function subscribeSessionUser(onChange: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key === 'accessToken' || event.key === null) onChange();
  };
  window.addEventListener('storage', onStorage);
  const unsubscribe = subscribeAuthTokenChange(onChange);
  return () => {
    window.removeEventListener('storage', onStorage);
    unsubscribe();
  };
}

const sessionUser = () => readUserId(getAccessToken());

export function PasskeySection({ ownerId, currentEmail }: { ownerId: string; currentEmail: string }) {
  // Nothing of this account is shown, or offered, once the stored session is someone else's.
  const userId = useSyncExternalStore(subscribeSessionUser, sessionUser, () => null);
  const headingRef = useRef<HTMLDivElement | null>(null);
  const setHeading = useCallback((element: HTMLDivElement | null) => {
    headingRef.current = element;
    registerPasskeysHeading(element);
  }, []);

  return (
    <Card>
      <CardHeader>
        <CardTitle ref={setHeading} id={PASSKEYS_ANCHOR} tabIndex={-1}>
          {m['passkey.s01']()}
        </CardTitle>
        <CardDescription>{m['passkey.s02']()}</CardDescription>
      </CardHeader>
      <CardContent>
        {userId === ownerId && <PasskeyList key={ownerId} ownerId={ownerId} currentEmail={currentEmail} focusHeading={() => headingRef.current?.focus()} />}
      </CardContent>
    </Card>
  );
}

const Notice = ({ children }: { children: React.ReactNode }) => (
  <Alert>
    <AlertDescription>{children}</AlertDescription>
  </Alert>
);

const newestFirst = (a: PasskeySummary, b: PasskeySummary) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || a.id.localeCompare(b.id);

export function PasskeyList({ ownerId, currentEmail, focusHeading }: { ownerId: string; currentEmail: string; focusHeading: () => void }) {
  const { capability, isPending: capabilityPending, serverAvailable, usable } = usePasskeyCapability();
  const status = usePasskeyStatus(ownerId);
  const [adding, setAdding] = useState(false);
  const [target, setTarget] = useState<PasskeyManagementTarget | null>(null);
  const [unfinished, setUnfinished] = useState(false);
  const openerRef = useRef<HTMLButtonElement | null>(null);

  const restoreFocus = () => {
    const opener = openerRef.current;
    if (opener?.isConnected && !opener.disabled) opener.focus();
    else focusHeading();
  };

  const loading = (
    <div role="status" className="space-y-2">
      <span className="sr-only">{m['passkey.s33.loading']()}</span>
      <LoadingSpinner />
    </div>
  );

  let body: React.ReactNode;
  if (capabilityPending) body = loading;
  else if (capability === null) body = <Notice>{m['passkey.s49']()}</Notice>;
  else if (!serverAvailable && !(capability.available === false && capability.reason === 'LOCAL_SIGN_IN_DISABLED')) {
    body = <Notice>{m['passkey.s10']()}</Notice>;
  } else if (!status.data) {
    body = status.isError ? <LoadFailed onReload={() => void status.refetch()} /> : loading;
  } else {
    const { passkeys, hasPassword, localSignInAllowed } = status.data;
    const failed = status.isError;
    const allowed = localSignInAllowed && !(capability.available === false && capability.reason === 'LOCAL_SIGN_IN_DISABLED');
    const full = passkeys.length >= MAX_PASSKEYS;
    const canAdd = !failed && allowed && hasPassword && usable && !full;

    let reason: string | null = null;
    if (!allowed) reason = m['passkey.s11']();
    else if (!supportsPasskeys()) reason = m['passkey.s09']();
    else if (!hasPassword) reason = m['passkey.s08']();
    else if (full) reason = m['passkey.s05']();

    body = (
      <div className="min-w-0 space-y-3 text-sm">
        {failed && <LoadFailed onReload={() => void status.refetch()} />}
        {reason && <Notice>{reason}</Notice>}
        <p className="font-medium">{passkeys.length === 0 ? m['passkey.s03']() : m['passkey.s04']({ count: passkeys.length })}</p>
        <Button
          type="button"
          className="h-auto whitespace-normal"
          disabled={!canAdd}
          onClick={(event) => {
            openerRef.current = event.currentTarget;
            setUnfinished(false);
            setAdding(true);
          }}
        >
          {m['passkey.s12']()}
        </Button>
        {passkeys.length > 0 && (
          <ul className="divide-y rounded-md border">
            {[...passkeys].sort(newestFirst).map((passkey) => (
              <PasskeyRow
                key={passkey.id}
                passkey={passkey}
                manageable={allowed && serverAvailable}
                disabled={failed}
                onManage={(kind, opener) => {
                  openerRef.current = opener;
                  setTarget({ kind, passkey });
                }}
              />
            ))}
          </ul>
        )}
      </div>
    );
  }

  return (
    <div className="min-w-0 space-y-3">
      {body}
      <div role="status" aria-live="polite" className="text-muted-foreground text-sm empty:hidden">
        {unfinished ? m['passkey.s48']() : null}
      </div>
      <PasskeyRegistrationDialog
        open={adding}
        ownerId={ownerId}
        onOpenChange={setAdding}
        onRestoreFocus={restoreFocus}
        onUnfinished={() => setUnfinished(true)}
      />
      <PasskeyManageDialog
        target={target}
        ownerId={ownerId}
        currentEmail={currentEmail}
        onOpenChange={(open) => !open && setTarget(null)}
        onRestoreFocus={restoreFocus}
      />
    </div>
  );
}

function LoadFailed({ onReload }: { onReload: () => void }) {
  return (
    <Alert variant="destructive">
      <AlertDescription>
        <p>{m['passkey.s33.failed']()}</p>
        <Button type="button" variant="outline" size="sm" onClick={onReload}>
          {m['passkey.s33.reload']()}
        </Button>
      </AlertDescription>
    </Alert>
  );
}

function PasskeyRow({
  passkey,
  manageable,
  disabled,
  onManage,
}: {
  passkey: PasskeySummary;
  manageable: boolean;
  disabled: boolean;
  onManage: (kind: PasskeyManagementTarget['kind'], opener: HTMLButtonElement) => void;
}) {
  const locale = getLocale() === 'ja' ? 'ja-JP' : 'en-US';
  const format = (iso: string) => new Date(iso).toLocaleString(locale);
  const { name } = passkey;

  return (
    <li className="flex flex-wrap items-start justify-between gap-2 p-3">
      <div className="min-w-0 flex-1 basis-48 space-y-1">
        <p className="font-medium [overflow-wrap:anywhere]">{name}</p>
        <p className="text-muted-foreground">{m['passkey.s06.added']({ date: format(passkey.createdAt) })}</p>
        <p className="text-muted-foreground">
          {passkey.lastUsedAt ? m['passkey.s06.last_used']({ date: format(passkey.lastUsedAt) }) : m['passkey.s06.never']()}
        </p>
        {!passkey.usableHere && <p className="text-muted-foreground [overflow-wrap:anywhere]">{m['passkey.s07']({ rpId: passkey.rpId })}</p>}
      </div>
      {manageable && (
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-auto whitespace-normal"
            disabled={disabled}
            aria-label={m['passkey.s18.rename_named']({ name })}
            onClick={(event) => onManage('rename', event.currentTarget)}
          >
            {m['passkey.s18.rename']()}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-auto whitespace-normal"
            disabled={disabled}
            aria-label={m['passkey.s18.remove_named']({ name })}
            onClick={(event) => onManage('remove', event.currentTarget)}
          >
            {m['passkey.s18.remove']()}
          </Button>
        </div>
      )}
    </li>
  );
}
