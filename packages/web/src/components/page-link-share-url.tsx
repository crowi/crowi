'use client';

import * as m from '@paraglide/messages.js';
import { AlertCircle, Check, Copy } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { copyFailureMessage, useCopyFeedback } from '@/lib/use-copy-feedback';

/** A share URL in a read-only field with its copy button. */
export function PageLinkShareUrl({ url }: { url: string }) {
  const { copied, failed, copy } = useCopyFeedback();
  const label = copied ? m['page.share.copied']() : (copyFailureMessage(failed) ?? m['page.share.copy']());

  return (
    <div className="flex w-full items-center gap-2">
      <Input
        value={url}
        readOnly
        aria-label={m['page.share.url_label']()}
        className="font-mono text-xs h-8 bg-muted/40"
        onFocus={(e) => e.currentTarget.select()}
      />
      <Button type="button" variant="outline" size="icon-sm" onClick={() => copy(url)} aria-label={label} title={label}>
        {copied ? <Check className="h-4 w-4 text-emerald-600" /> : failed ? <AlertCircle className="h-4 w-4 text-destructive" /> : <Copy className="h-4 w-4" />}
      </Button>
    </div>
  );
}
