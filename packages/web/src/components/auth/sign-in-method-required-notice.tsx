import Link from 'next/link';
import { ArrowRight } from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Card, CardContent } from '@/components/ui/card';
import * as m from '@paraglide/messages.js';

/** The operation went through, but no session was issued: the account signs in with an external account or a passkey. */
export function SignInMethodRequiredNotice() {
  return (
    <Card className="shadow-2xl">
      <CardContent className="space-y-4 pt-6">
        <Alert>
          <AlertDescription>{m['auth.sign_in_method_required.body']()}</AlertDescription>
        </Alert>
        <Link href="/login" className="text-primary inline-flex items-center gap-1 text-sm hover:underline">
          {m['auth.sign_in_method_required.link']()}
          <ArrowRight className="h-4 w-4" />
        </Link>
      </CardContent>
    </Card>
  );
}
