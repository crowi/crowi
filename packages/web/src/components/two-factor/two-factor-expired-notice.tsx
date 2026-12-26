import Link from 'next/link';
import { ArrowLeft } from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import * as m from '@paraglide/messages.js';

/** Dead end of a challenge that timed out on a screen whose first step cannot be repeated. */
export function TwoFactorExpiredNotice() {
  return (
    <div className="space-y-4">
      <Alert variant="destructive">
        <AlertDescription>{m['two_factor.expired_signin_notice']()}</AlertDescription>
      </Alert>
      <Link href="/login" className="text-primary inline-flex items-center gap-1 text-sm hover:underline">
        <ArrowLeft className="h-4 w-4" />
        {m['auth.common.back_to_signin']()}
      </Link>
    </div>
  );
}
