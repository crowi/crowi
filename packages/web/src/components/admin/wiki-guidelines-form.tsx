'use client';

import { useState } from 'react';
import { AlertCircle, CheckCircle2, Loader2 } from 'lucide-react';
import { WIKI_GUIDELINES_MAX_LENGTH } from '@crowi/api-contract';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { useUpdateWikiGuidelines, useWikiGuidelines } from '@/lib/use-wiki-guidelines';
import { m } from '@paraglide/messages.js';

export function WikiGuidelinesForm() {
  const { data, isLoading, isError, refetch } = useWikiGuidelines();
  const update = useUpdateWikiGuidelines();

  // `null` means "untouched": the textarea shows the server value, so a refetch or a save re-baselines the form without an effect.
  const [draft, setDraft] = useState<string | null>(null);
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const [resetOpen, setResetOpen] = useState(false);

  if (isLoading) {
    return (
      <div className="flex items-center gap-2 text-muted-foreground text-sm">
        <Loader2 className="h-4 w-4 animate-spin" />
        {m['admin.common.loading']()}
      </div>
    );
  }

  if (isError || !data) {
    return (
      <Alert className="border-destructive/50">
        <AlertCircle className="h-4 w-4 text-destructive" />
        <AlertTitle>{m['admin.wiki_guidelines.load_failed']()}</AlertTitle>
        <AlertDescription className="flex items-center gap-3">
          <span>{m['admin.common.failed_to_load_body']()}</span>
          <Button size="sm" variant="outline" onClick={() => refetch()}>
            {m['admin.common.retry']()}
          </Button>
        </AlertDescription>
      </Alert>
    );
  }

  const value = draft ?? data.guidelines;
  const length = value.length;
  const tooLong = length > WIKI_GUIDELINES_MAX_LENGTH;
  const isDirty = value !== data.guidelines;

  const save = async (guidelines: string) => {
    try {
      await update.mutateAsync({ guidelines });
      setDraft(null);
      setSavedAt(Date.now());
    } catch {
      // Surfaced through `update.error` below.
    }
  };

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        if (isDirty && !tooLong) void save(value);
      }}
      className="space-y-6"
      noValidate
    >
      <Card>
        <CardHeader>
          <CardTitle>{m['admin.wiki_guidelines.field_label']()}</CardTitle>
          <CardDescription>{m['admin.wiki_guidelines.visibility_notice']()}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="space-y-1.5">
            <Label htmlFor="wiki-guidelines">{m['admin.wiki_guidelines.field_label']()}</Label>
            <Textarea
              id="wiki-guidelines"
              className="font-mono text-sm"
              rows={20}
              value={value}
              onChange={(e) => {
                setDraft(e.target.value);
                setSavedAt(null);
              }}
              aria-invalid={tooLong}
            />
            <div className="flex items-center justify-between text-xs">
              <span className="text-muted-foreground">
                {m['admin.wiki_guidelines.source_label']()}:{' '}
                {data.source === 'custom' ? m['admin.wiki_guidelines.source_custom']() : m['admin.wiki_guidelines.source_default']()}
              </span>
              <span className={tooLong ? 'text-destructive' : 'text-muted-foreground'} data-testid="wiki-guidelines-count">
                {m['admin.wiki_guidelines.char_count']({ count: length, max: WIKI_GUIDELINES_MAX_LENGTH })}
              </span>
            </div>
            {tooLong && (
              <p className="text-xs text-destructive" role="alert">
                {m['admin.wiki_guidelines.too_long']()}
              </p>
            )}
          </div>
        </CardContent>
      </Card>

      <div className="flex items-center gap-3">
        <Button type="submit" disabled={!isDirty || tooLong || update.isPending}>
          {update.isPending ? (
            <>
              <Loader2 className="h-4 w-4 mr-1 animate-spin" />
              {m['admin.common.submit_pending']()}
            </>
          ) : (
            m['admin.wiki_guidelines.save']()
          )}
        </Button>
        <Button type="button" variant="outline" disabled={update.isPending} onClick={() => setResetOpen(true)}>
          {m['admin.wiki_guidelines.reset']()}
        </Button>
        {savedAt !== null && !update.isPending && !isDirty && (
          <span className="inline-flex items-center gap-1 text-sm text-emerald-700 dark:text-emerald-300">
            <CheckCircle2 className="h-4 w-4" />
            {m['admin.wiki_guidelines.saved']()}
          </span>
        )}
        {update.isError && (
          <span className="text-sm text-destructive" role="alert">
            {update.error instanceof Error && update.error.message ? update.error.message : m['admin.wiki_guidelines.save_failed']()}
          </span>
        )}
      </div>

      <AlertDialog open={resetOpen} onOpenChange={setResetOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{m['admin.wiki_guidelines.reset_confirm_title']()}</AlertDialogTitle>
            <AlertDialogDescription>{m['admin.wiki_guidelines.reset_confirm_body']()}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{m['admin.wiki_guidelines.reset_confirm_cancel']()}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setResetOpen(false);
                void save('');
              }}
            >
              {m['admin.wiki_guidelines.reset_confirm_action']()}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </form>
  );
}
