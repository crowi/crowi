'use client';

import * as m from '@paraglide/messages.js';
import { AlertCircle, Check, Copy, Sparkles } from 'lucide-react';
import Link from 'next/link';
import { Button } from '@/components/ui/button';
import { copyFailureMessage, useCopyFeedback } from '@/lib/use-copy-feedback';
import { cn } from '@/lib/utils';

/** Tells that an AI tool connected over MCP can write the feed, with a sentence to start from. */
export function FeedAiHint() {
  const { copied, failed, copy } = useCopyFeedback();
  const example = m['feeds.builder.ai_example']();
  const failure = copyFailureMessage(failed);

  return (
    <div className="flex min-w-0 items-start gap-3 rounded-lg border bg-card p-3.5 text-sm">
      <Sparkles className="mt-0.5 size-4 shrink-0 text-(--crowi-primary)" aria-hidden />
      <div className="min-w-0">
        <p className="font-semibold">{m['feeds.builder.ai_title']()}</p>
        <p className="text-muted-foreground">{m['feeds.builder.ai_body']()}</p>
        <div className="mt-2 flex min-w-0 items-start justify-between gap-2 rounded-md border bg-background px-2.5 py-2">
          <p className="min-w-0 [overflow-wrap:anywhere]">{example}</p>
          <Button type="button" variant="ghost" size="icon-sm" aria-label={m['feeds.builder.ai_copy']()} onClick={() => copy(example)}>
            {copied ? <Check aria-hidden /> : failed ? <AlertCircle className="text-destructive" aria-hidden /> : <Copy aria-hidden />}
          </Button>
        </div>
        <p role="status" className={cn('text-xs text-muted-foreground', !(failure || copied) && 'sr-only')}>
          {failure ?? (copied ? m['page.code_copied']() : '')}
        </p>
        <Link href="/me" className="mt-2 inline-block underline underline-offset-4">
          {m['feeds.builder.ai_setup_link']()}
        </Link>
      </div>
    </div>
  );
}
