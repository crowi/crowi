'use client';

import { SEARCH_MISS_RETENTION_DAYS_DEFAULT, SEARCH_MISS_RETENTION_DAYS_MAX, SEARCH_MISS_RETENTION_DAYS_MIN } from '@crowi/api-contract';
import { AlertCircle, CheckCircle2, Loader2 } from 'lucide-react';
import { useState } from 'react';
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
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { formatDateTime } from '@/lib/date-utils';
import {
  useAdminSearchMissQueries,
  useAdminSearchMissSettings,
  useDeleteAdminSearchMissQueries,
  useUpdateAdminSearchMissSettings,
} from '@/lib/use-admin-search-misses';
import * as m from '@paraglide/messages.js';

const QUERY_LIMIT = 100;

function Loading() {
  return (
    <div className="flex items-center gap-2 text-muted-foreground text-sm">
      <Loader2 className="h-4 w-4 animate-spin" />
      {m['admin.common.loading']()}
    </div>
  );
}

function LoadFailed({ title, onRetry }: { title: string; onRetry: () => void }) {
  return (
    <Alert className="border-destructive/50">
      <AlertCircle className="h-4 w-4 text-destructive" />
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription className="flex flex-wrap items-center gap-3">
        <span>{m['admin.common.failed_to_load_body']()}</span>
        <Button size="sm" variant="outline" onClick={onRetry}>
          {m['admin.common.retry']()}
        </Button>
      </AlertDescription>
    </Alert>
  );
}

function SettingsSection() {
  const { data, isLoading, isError, refetch } = useAdminSearchMissSettings();
  const update = useUpdateAdminSearchMissSettings();
  const remove = useDeleteAdminSearchMissQueries();

  // `null` means "untouched": the control shows the server value.
  const [enabledDraft, setEnabledDraft] = useState<boolean | null>(null);
  const [daysDraft, setDaysDraft] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);

  if (isLoading) return <Loading />;
  if (isError || !data) return <LoadFailed title={m['admin.search_misses.load_failed']()} onRetry={() => refetch()} />;

  const enabled = enabledDraft ?? data.enabled;
  const days = daysDraft ?? String(data.retentionDays);
  const daysNumber = Number(days);
  const daysValid = Number.isInteger(daysNumber) && daysNumber >= SEARCH_MISS_RETENTION_DAYS_MIN && daysNumber <= SEARCH_MISS_RETENTION_DAYS_MAX;

  // Always sends both fields, and stays available without edits so that a save whose expiry update failed can be repeated.
  const save = async () => {
    try {
      await update.mutateAsync({ enabled, retentionDays: daysNumber });
      setEnabledDraft(null);
      setDaysDraft(null);
      setSaved(true);
    } catch {
      // Surfaced through `update.error` below.
    }
  };

  return (
    <>
      <Card className="min-w-0">
        <CardHeader>
          <CardTitle>{m['admin.search_misses.settings_title']()}</CardTitle>
          <CardDescription>{m['admin.search_misses.retention_notice']({ days: SEARCH_MISS_RETENTION_DAYS_DEFAULT })}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <ul className="list-disc space-y-1 pl-5 text-sm text-muted-foreground">
            <li>{m['admin.search_misses.stored_notice']()}</li>
            <li>{m['admin.search_misses.not_stored_notice']()}</li>
            <li>{m['admin.search_misses.typing_notice']()}</li>
            <li>{m['admin.search_misses.permission_notice']()}</li>
          </ul>

          <form
            noValidate
            className="space-y-4"
            onSubmit={(event) => {
              event.preventDefault();
              if (daysValid) void save();
            }}
          >
            <div className="flex items-center gap-3">
              <Switch
                id="search-miss-enabled"
                checked={enabled}
                onCheckedChange={(next) => {
                  setEnabledDraft(next);
                  setSaved(false);
                }}
              />
              <Label htmlFor="search-miss-enabled">{m['admin.search_misses.enabled_label']()}</Label>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="search-miss-days">{m['admin.search_misses.retention_label']()}</Label>
              <Input
                id="search-miss-days"
                type="number"
                min={SEARCH_MISS_RETENTION_DAYS_MIN}
                max={SEARCH_MISS_RETENTION_DAYS_MAX}
                className="w-32"
                value={days}
                aria-invalid={!daysValid}
                onChange={(e) => {
                  setDaysDraft(e.target.value);
                  setSaved(false);
                }}
              />
              {!daysValid && (
                <p className="text-xs text-destructive" role="alert">
                  {m['admin.search_misses.retention_invalid']({ min: SEARCH_MISS_RETENTION_DAYS_MIN, max: SEARCH_MISS_RETENTION_DAYS_MAX })}
                </p>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-3">
              <Button type="submit" disabled={!daysValid || update.isPending}>
                {update.isPending ? (
                  <>
                    <Loader2 className="h-4 w-4 mr-1 animate-spin" />
                    {m['admin.common.submit_pending']()}
                  </>
                ) : (
                  m['admin.search_misses.save']()
                )}
              </Button>
              {saved && !update.isPending && (
                <span className="inline-flex items-center gap-1 text-sm text-emerald-700 dark:text-emerald-300">
                  <CheckCircle2 className="h-4 w-4" />
                  {m['admin.search_misses.saved']()}
                </span>
              )}
              {update.isError && (
                <span className="text-sm text-destructive" role="alert">
                  {m['admin.search_misses.save_failed']()}
                </span>
              )}
            </div>
          </form>
        </CardContent>
      </Card>

      <Card className="min-w-0">
        <CardHeader>
          <CardTitle>{m['admin.search_misses.records_title']()}</CardTitle>
          <CardDescription data-testid="search-miss-stored-count">{m['admin.search_misses.stored_count']({ count: data.storedCount })}</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-wrap items-center gap-3">
          <Button type="button" variant="outline" disabled={remove.isPending} onClick={() => setDeleteOpen(true)}>
            {m['admin.search_misses.delete']()}
          </Button>
          {remove.isError && (
            <span className="text-sm text-destructive" role="alert">
              {m['admin.search_misses.delete_failed']()}
            </span>
          )}
        </CardContent>
      </Card>

      <AlertDialog open={deleteOpen} onOpenChange={setDeleteOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{m['admin.search_misses.delete_confirm_title']()}</AlertDialogTitle>
            <AlertDialogDescription>{m['admin.search_misses.delete_confirm_body']()}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{m['admin.search_misses.delete_confirm_cancel']()}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setDeleteOpen(false);
                remove.mutate();
              }}
            >
              {m['admin.search_misses.delete_confirm_action']()}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

function QueriesSection() {
  const [showAll, setShowAll] = useState(false);
  const { data, isLoading, isError, refetch } = useAdminSearchMissQueries(!showAll, QUERY_LIMIT);

  return (
    <Card className="min-w-0">
      <CardHeader>
        <CardTitle>{m['admin.search_misses.queries_title']()}</CardTitle>
        <CardDescription>{showAll ? m['admin.search_misses.queries_all_lead']() : m['admin.search_misses.queries_zero_lead']()}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="flex items-center gap-3">
          <Switch id="search-miss-show-all" checked={showAll} onCheckedChange={setShowAll} />
          <Label htmlFor="search-miss-show-all">{m['admin.search_misses.show_all']()}</Label>
        </div>

        {isLoading ? (
          <Loading />
        ) : isError || !data ? (
          <LoadFailed title={m['admin.search_misses.queries_load_failed']()} onRetry={() => refetch()} />
        ) : data.data.length === 0 ? (
          <p className="text-sm text-muted-foreground">{m['admin.search_misses.empty']()}</p>
        ) : (
          <>
            <ul className="divide-y rounded-md border" data-testid="search-miss-list">
              {data.data.map((group) => (
                <li key={group.query} className="min-w-0 px-3 py-2">
                  <p className="truncate text-sm font-medium" title={group.query}>
                    {group.query}
                  </p>
                  <p className="flex flex-wrap gap-x-4 text-xs text-muted-foreground">
                    <span>{m['admin.search_misses.count']({ count: group.count })}</span>
                    <span>{m['admin.search_misses.last_at']({ time: formatDateTime(group.lastAt) })}</span>
                  </p>
                </li>
              ))}
            </ul>
            {data.meta.truncated && <p className="text-xs text-muted-foreground">{m['admin.search_misses.truncated']({ limit: QUERY_LIMIT })}</p>}
          </>
        )}
      </CardContent>
    </Card>
  );
}

export function SearchMissesForm() {
  return (
    <div className="space-y-6">
      <SettingsSection />
      <QueriesSection />
    </div>
  );
}
