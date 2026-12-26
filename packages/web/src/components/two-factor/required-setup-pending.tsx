'use client';

import * as m from '@paraglide/messages.js';
import { Button } from '@/components/ui/button';
import { DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { FormErrorList } from '@/components/ui/form-error-list';
import { LoadingSpinner } from '@/components/ui/loading-spinner';

/** What a dialog that requires two-step verification shows while it cannot offer the setup form. */
export function RequiredSetupPending({ noPassword, failed, onRetry }: { noPassword?: boolean; failed: boolean; onRetry: () => void }) {
  const body = () => {
    if (noPassword) return <p className="text-sm">{m['two_factor.required_no_password']()}</p>;
    if (!failed) return <LoadingSpinner />;
    return (
      <>
        <FormErrorList errors={[m['me.two_factor.load_failed']()]} />
        <Button type="button" variant="outline" onClick={onRetry}>
          {m['common.retry']()}
        </Button>
      </>
    );
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>{m['me.two_factor.setup_heading']()}</DialogTitle>
      </DialogHeader>
      {body()}
    </>
  );
}
