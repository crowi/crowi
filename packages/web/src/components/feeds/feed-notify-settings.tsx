'use client';

import {
  FEED_NOTIFICATION_LIMITS,
  type Feed,
  FeedNotificationContentSchema,
  FeedNotificationPageScopeSchema,
  type FeedNotificationSettingsResponse,
  FeedNotificationTimingSchema,
} from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { getLocale } from '@paraglide/runtime.js';
import { ArrowLeft, Bell, Hash } from 'lucide-react';
import Link from 'next/link';
import { type ReactNode, useEffect, useId, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { ErrorAlert } from '@/components/ui/error-alert';
import { Input } from '@/components/ui/input';
import { NotFoundCard } from '@/components/ui/not-found-card';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { UnsavedChangesGuard } from '@/components/unsaved-changes/unsaved-changes-guard';
import {
  browserTimeZone,
  buildSlackPatch,
  type FeedNotifyForm,
  feedNotifyFormOf,
  isSlackDirty,
  sameFeedNotifyValue,
  slackChannelLabel,
  slackFailureMessage,
  testSendFailureMessage,
} from '@/lib/feed-notify';
import { notify } from '@/lib/notify';
import {
  useFeedNotificationSettings,
  useResumeFeedSlack,
  useSlackChannels,
  useTestSendFeedSlack,
  useUpdateFeedCrowiNotification,
  useUpdateFeedSlackNotification,
} from '@/lib/use-feed-notifications';
import { FeedApiError, FeedForbiddenError, FeedNotFoundError, FeedRateLimitError, FeedUnavailableError, FeedValidationError, useFeed } from '@/lib/use-feeds';
import { usePageTitle } from '@/lib/use-page-title';
import { FeedNotifyPreview } from './feed-notify-preview';
import { SlackChannelPicker } from './slack-channel-picker';

export interface FeedNotifySettingsProps {
  id: string;
}

const HEADING = 'text-[17px] font-semibold';
const CARD = 'min-w-0 divide-y rounded-lg border bg-card';

const TIMING_LABELS = {
  daily: () => m['feeds.notify.timing_daily'](),
  weekly: () => m['feeds.notify.timing_weekly'](),
  on_update: () => m['feeds.notify.timing_on_update'](),
};
const CONTENT_LABELS = {
  title_and_excerpt: () => m['feeds.notify.content_excerpt'](),
  title_only: () => m['feeds.notify.content_title'](),
};

/** `channel`: `required` when none is chosen, `not_selectable` when a save refused the chosen one. */
type FieldErrors = { channel?: 'required' | 'not_selectable'; timeOfDay?: boolean; timeZone?: boolean };

const formatInstant = (iso: string) => new Intl.DateTimeFormat(getLocale(), { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(iso));

export function FeedNotifySettings({ id }: FeedNotifySettingsProps) {
  usePageTitle(m['feeds.notify.title']());
  const feed = useFeed(id);
  const settings = useFeedNotificationSettings(id);

  if (feed.error instanceof FeedNotFoundError || settings.error instanceof FeedNotFoundError) {
    return <NotFoundCard title={m['feeds.view.not_found_title']()} body={m['feeds.view.not_found_body']()} />;
  }
  if (!feed.data || !settings.data) {
    if (feed.error || settings.error) {
      return (
        <ErrorAlert
          message={m['feeds.notify.load_error']()}
          onRetry={() => {
            void feed.refetch();
            void settings.refetch();
          }}
        />
      );
    }
    return (
      <p role="status" className="text-sm text-muted-foreground">
        {m['feeds.builder.loading']()}
      </p>
    );
  }
  return <Form key={id} feed={feed.data} settings={settings.data} />;
}

/** A labelled row of the Slack card: label beside the controls, above them on a narrow screen. */
function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid min-w-0 gap-x-2.5 gap-y-1.5 px-3.5 py-2.5 md:grid-cols-[7.5rem_minmax(0,1fr)_2rem]">
      <span className="py-2 text-sm font-medium">{label}</span>
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1.5">{children}</div>
    </div>
  );
}

function Destination({ icon: Icon, name, note, children }: { icon: typeof Bell; name: string; note: string; children: ReactNode }) {
  return (
    <div className="flex items-center gap-3 px-3.5 py-3">
      <Icon className="size-4 shrink-0" aria-hidden />
      <div className="min-w-0 flex-1">
        <p className="text-sm font-semibold">{name}</p>
        <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{note}</p>
      </div>
      {children}
    </div>
  );
}

function Choice<T extends string>({
  label,
  value,
  options,
  text,
  disabled,
  onChange,
}: {
  label: string;
  value: T;
  options: readonly T[];
  text: (value: T) => string;
  disabled: boolean;
  onChange: (value: T) => void;
}) {
  return (
    <Select value={value} disabled={disabled} onValueChange={(next) => onChange(next as T)}>
      <SelectTrigger aria-label={label} className="max-w-full min-w-0">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {options.map((option) => (
          <SelectItem key={option} value={option}>
            {text(option)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/** Seconds left until a test may be sent again, counted from the clock rather than from ticks. */
function useCooldown() {
  const [until, setUntil] = useState(0);
  const [now, setNow] = useState(0);
  useEffect(() => {
    if (until <= now) return;
    const timer = setTimeout(() => setNow(Date.now()), 500);
    return () => clearTimeout(timer);
  }, [until, now]);
  const start = (seconds: number) => {
    const startedAt = Date.now();
    setNow(startedAt);
    setUntil(startedAt + seconds * 1000);
  };
  return { seconds: Math.max(0, Math.ceil((until - now) / 1000)), start };
}

function Form({ feed, settings }: { feed: Feed; settings: FeedNotificationSettingsResponse }) {
  const id = useId();
  const noteId = `${id}note`;
  const errorId = (field: keyof FieldErrors) => `${id}${field}error`;
  /** The ids of the refusals shown for these fields, for the control they belong to. */
  const errorIds = (...fields: (keyof FieldErrors)[]) => fields.filter((field) => fieldErrors[field]).map(errorId);
  const { canEdit, slackState } = settings;
  const initial = feedNotifyFormOf(settings);
  // Only what differs from the stored settings, so a re-read of them shows through everywhere else.
  const [edits, setEdits] = useState<Partial<FeedNotifyForm>>({});
  const form = { ...initial, ...edits };
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [isSaving, setSaving] = useState(false);
  const saving = useRef(false);
  const cooldown = useCooldown();

  const updateSlack = useUpdateFeedSlackNotification(feed.id);
  const updateCrowi = useUpdateFeedCrowiNotification(feed.id);
  const resume = useResumeFeedSlack(feed.id);
  const testSend = useTestSendFeedSlack(feed.id);
  const channelList = useSlackChannels(feed.id, { canEdit, available: settings.slack.available });

  const listed = settings.slack.available && channelList.data?.available ? channelList.data.channels : null;
  const privateChannels = listed ? (channelList.data?.privateChannels ?? null) : null;
  const listFailed = canEdit && (!settings.slack.available || channelList.isError || channelList.data?.available === false);
  const outside = listed?.find((channel) => channel.id === form.channel?.id && !channel.isMember);
  const channelNote = listFailed
    ? m['feeds.notify.channel_unavailable']()
    : outside
      ? m['feeds.notify.channel_not_member']({ channel: slackChannelLabel(outside.name) })
      : canEdit && form.channel?.isPrivate
        ? m['feeds.notify.channel_private_note']()
        : listed && channelList.data?.truncated
          ? m['feeds.notify.channel_truncated']()
          : null;

  const slackDirty = canEdit && isSlackDirty(initial, form);
  const dirty = slackDirty || form.crowiEnabled !== initial.crowiEnabled;

  const change = <K extends keyof FeedNotifyForm>(key: K, value: FeedNotifyForm[K]) => {
    setEdits((previous) => {
      const next = { ...previous, [key]: value };
      if (sameFeedNotifyValue(key, value, initial[key])) delete next[key];
      return next;
    });
    setFieldErrors((previous) => ({ ...previous, [key]: undefined }));
  };
  /** Forgets the edits that were just saved, keeping any made while they were on their way. */
  const settle = (sent: Partial<FeedNotifyForm>) =>
    setEdits((previous) => {
      const next = { ...previous };
      for (const key of Object.keys(sent) as (keyof FeedNotifyForm)[]) {
        const value = next[key];
        if (value !== undefined && sameFeedNotifyValue(key, value, sent[key] as FeedNotifyForm[typeof key])) delete next[key];
      }
      return next;
    });

  const save = async () => {
    if (saving.current) return;
    saving.current = true;
    setSaving(true);
    setFieldErrors({});
    let failed = false;
    try {
      if (form.crowiEnabled !== initial.crowiEnabled) {
        try {
          await updateCrowi.mutateAsync(form.crowiEnabled);
          settle({ crowiEnabled: form.crowiEnabled });
        } catch {
          failed = true;
          notify.error(m['feeds.notify.save_crowi_error']());
        }
      }
      const patch = canEdit ? buildSlackPatch(initial, form, { enabling: form.enabled && !initial.enabled, browserZone: browserTimeZone() }) : null;
      if (patch) {
        try {
          await updateSlack.mutateAsync(patch);
          const { crowiEnabled: _crowi, ...slack } = form;
          settle(slack);
        } catch (error) {
          failed = true;
          const fields: FieldErrors = {};
          if (error instanceof FeedValidationError) {
            if (error.fieldErrors?.channel) fields.channel = form.channel ? 'not_selectable' : 'required';
            for (const key of ['timeOfDay', 'timeZone'] as const) if (error.fieldErrors?.[key]) fields[key] = true;
          }
          setFieldErrors(fields);
          if (error instanceof FeedForbiddenError) notify.error(m['feeds.notify.save_forbidden']());
          else if (Object.keys(fields).length === 0) notify.error(m['feeds.notify.save_slack_error']());
        }
      }
      if (!failed) notify.info(m['feeds.notify.saved']());
    } finally {
      saving.current = false;
      setSaving(false);
    }
  };

  const sendTest = async () => {
    try {
      await testSend.mutateAsync();
      cooldown.start(FEED_NOTIFICATION_LIMITS.testSendCooldownSeconds);
      notify.info(m['feeds.notify.test_sent']());
    } catch (error) {
      if (error instanceof FeedRateLimitError) {
        cooldown.start(error.retryAfterSeconds ?? FEED_NOTIFICATION_LIMITS.testSendCooldownSeconds);
      } else if (error instanceof FeedValidationError && error.fieldErrors?.channel) {
        setFieldErrors((previous) => ({ ...previous, channel: 'required' }));
      } else if (error instanceof FeedUnavailableError) {
        notify.error(m['feeds.notify.test_unavailable']());
      } else {
        notify.error(error instanceof FeedApiError && error.status === 502 ? testSendFailureMessage(error.reason) : m['feeds.notify.test_failed']());
      }
    }
  };

  const testBlockedReason = !canEdit
    ? null
    : !initial.channel
      ? m['feeds.notify.test_needs_channel']()
      : slackDirty
        ? m['feeds.notify.test_needs_save']()
        : cooldown.seconds > 0
          ? m['feeds.notify.test_wait']({ seconds: cooldown.seconds })
          : null;
  const testDisabled = !canEdit || testBlockedReason !== null || testSend.isPending || isSaving;

  const slackDisabled = !canEdit;
  const ownerName = settings.owner.name;
  const timeErrorIds = errorIds('timeOfDay', 'timeZone');
  const fieldError = (field: keyof FieldErrors, message: () => string) =>
    fieldErrors[field] && (
      <p id={errorId(field)} role="alert" className="w-full text-sm text-destructive">
        {message()}
      </p>
    );

  return (
    <div className="min-w-0 space-y-6">
      <div className="space-y-3">
        <Link href={`/_feeds/${feed.id}`} className="inline-flex max-w-full items-start gap-1 text-sm text-muted-foreground hover:text-foreground">
          <ArrowLeft className="mt-0.5 size-4 shrink-0" aria-hidden />
          <span className="min-w-0 [overflow-wrap:anywhere]">{feed.name}</span>
        </Link>
        <h1 className="text-2xl font-semibold">{m['feeds.notify.title']()}</h1>
      </div>

      <section className="min-w-0 space-y-2.5">
        <h2 className={HEADING}>{m['feeds.notify.self_heading']()}</h2>
        <div className={CARD}>
          <Destination icon={Bell} name={m['feeds.notify.crowi']()} note={m['feeds.notify.crowi_note']()}>
            <Switch aria-label={m['feeds.notify.crowi']()} checked={form.crowiEnabled} onCheckedChange={(checked) => change('crowiEnabled', checked)} />
          </Destination>
        </div>
      </section>

      <section className="min-w-0 space-y-2.5">
        <h2 className={HEADING}>{m['feeds.notify.team_heading']()}</h2>

        {slackState?.paused && (
          <div className="space-y-1.5 rounded-md border border-destructive/50 px-3 py-2 text-sm">
            <p className="font-semibold">{m['feeds.notify.paused']({ time: slackState.pausedAt ? formatInstant(slackState.pausedAt) : '' })}</p>
            {slackState.lastFailureAt && (
              <p>
                {m['feeds.notify.last_failure']({ time: formatInstant(slackState.lastFailureAt), reason: slackFailureMessage(slackState.lastFailureCode) })}
              </p>
            )}
            <p className="text-muted-foreground">{m['feeds.notify.paused_off_hint']()}</p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={resume.isPending}
              onClick={() => resume.mutate(undefined, { onError: () => notify.error(m['feeds.notify.resume_error']()) })}
            >
              {m['feeds.notify.resume']()}
            </Button>
          </div>
        )}
        {slackState && !slackState.paused && (slackState.lastFailureAt || slackState.lastFailureCode) && (
          <div className="rounded-md border px-3 py-2 text-sm">
            <p>
              {m['feeds.notify.last_failure']({
                time: slackState.lastFailureAt ? formatInstant(slackState.lastFailureAt) : '',
                reason: slackFailureMessage(slackState.lastFailureCode),
              })}
            </p>
            <p className="text-muted-foreground">{m['feeds.notify.retry_next']()}</p>
          </div>
        )}
        {slackState?.lastSentAt && (
          <p className="text-xs text-muted-foreground">{m['feeds.notify.last_sent']({ time: formatInstant(slackState.lastSentAt) })}</p>
        )}

        <div className="min-w-0 rounded-lg border bg-card">
          <Destination icon={Hash} name="Slack" note={m['feeds.notify.owner_only']({ name: ownerName })}>
            <Switch
              aria-label={m['feeds.notify.slack_switch']()}
              checked={form.enabled}
              disabled={slackDisabled}
              onCheckedChange={(checked) => change('enabled', checked)}
            />
          </Destination>
          <div className="divide-y">
            <Field label={m['feeds.notify.channel']()}>
              <SlackChannelPicker
                channels={listed ?? []}
                privateChannels={privateChannels}
                value={form.channel}
                onChange={(channel) => change('channel', channel)}
                disabled={slackDisabled || !listed}
                describedBy={[noteId, ...errorIds('channel')].join(' ')}
                invalid={fieldErrors.channel !== undefined}
              />
              <p id={noteId} role="status" className="w-full text-sm empty:hidden">
                {channelNote}
              </p>
              {fieldError('channel', () =>
                fieldErrors.channel === 'not_selectable' ? m['feeds.notify.channel_not_selectable']() : m['feeds.notify.channel_required'](),
              )}
            </Field>
            <Field label={m['feeds.notify.timing']()}>
              <Choice
                label={m['feeds.notify.timing']()}
                value={form.timing}
                options={FeedNotificationTimingSchema.options}
                text={(value) => TIMING_LABELS[value]()}
                disabled={slackDisabled}
                onChange={(value) => change('timing', value)}
              />
              <Input
                type="time"
                className="w-auto"
                aria-label={m['feeds.notify.time']()}
                aria-invalid={timeErrorIds.length > 0 || undefined}
                aria-describedby={timeErrorIds.join(' ') || undefined}
                value={form.timeOfDay}
                disabled={slackDisabled || form.timing === 'on_update'}
                // A half-typed time reads as empty, which is not a value to store.
                onChange={(event) => event.target.value && change('timeOfDay', event.target.value)}
              />
              <span className="text-xs text-muted-foreground">{form.timeZone}</span>
              <p className="w-full text-xs text-muted-foreground">{m['feeds.notify.timing_hint']()}</p>
              {fieldError('timeOfDay', () => m['feeds.notify.time_invalid']())}
              {fieldError('timeZone', () => m['feeds.notify.time_zone_invalid']())}
            </Field>
            <Field label={m['feeds.notify.content']()}>
              <Choice
                label={m['feeds.notify.content']()}
                value={form.content}
                options={FeedNotificationContentSchema.options}
                text={(value) => CONTENT_LABELS[value]()}
                disabled={slackDisabled}
                onChange={(value) => change('content', value)}
              />
            </Field>
            <Field label={m['feeds.notify.page_scope']()}>
              <Choice
                label={m['feeds.notify.page_scope']()}
                value={form.pageScope}
                options={FeedNotificationPageScopeSchema.options}
                text={(value) => (value === 'everyone' ? m['feeds.notify.scope_everyone']() : m['feeds.notify.scope_owner']({ name: ownerName }))}
                disabled={slackDisabled}
                onChange={(value) => change('pageScope', value)}
              />
            </Field>
          </div>
        </div>
        {form.pageScope === 'owner_readable' && (
          <p
            role="note"
            className="rounded bg-muted px-3 py-2 text-sm"
            // The mock's warning colour, set inline so that no class is added to the stylesheet.
            style={{ borderLeft: '3px solid var(--crowi-alert-warning-foreground)' }}
          >
            {m['feeds.notify.scope_warning']()}
          </p>
        )}
      </section>

      <section className="min-w-0 space-y-2.5">
        <h2 className={HEADING}>{m['feeds.notify.preview_heading']()}</h2>
        <FeedNotifyPreview feedName={feed.name} messageLocale={settings.messageLocale} content={form.content} />
      </section>

      <div className="sticky bottom-0 border-t bg-background py-3">
        <div className="flex flex-wrap items-center justify-end gap-2">
          <p id={`${id}test`} className="mr-auto text-sm text-muted-foreground empty:hidden">
            {testBlockedReason}
          </p>
          <Button type="button" variant="outline" disabled={testDisabled} aria-describedby={`${id}test`} onClick={() => void sendTest()}>
            {m['feeds.notify.test']()}
          </Button>
          <Button type="button" disabled={isSaving} onClick={() => void save()}>
            {isSaving ? m['feeds.builder.saving']() : m['feeds.builder.save']()}
          </Button>
        </div>
      </div>
      <UnsavedChangesGuard dirty={dirty} onSave={() => void save()} isSaving={isSaving} />
    </div>
  );
}
