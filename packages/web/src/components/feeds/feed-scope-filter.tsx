'use client';

import * as m from '@paraglide/messages.js';
import { OptionSelect } from '@/components/page-access/binding-row-parts';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import type { FeedScope } from '@/lib/feed-definition';

const SCOPES: readonly FeedScope[] = ['all', 'mine', 'shared'];

const SCOPE_LABELS: Record<FeedScope, () => string> = {
  all: m['feeds.list.scope.all'],
  mine: m['feeds.list.scope.mine'],
  shared: m['feeds.list.scope.shared'],
};

export function parseFeedScope(value: string | null | undefined): FeedScope {
  return SCOPES.find((scope) => scope === value) ?? 'all';
}

/** `all` is the default, so it stays out of the URL. */
export function buildFeedsUrl(scope: FeedScope): string {
  return scope === 'all' ? '/_feeds' : `/_feeds?scope=${scope}`;
}

interface FeedScopeFilterProps {
  value: FeedScope;
  onChange: (scope: FeedScope) => void;
}

/** Tabs from `sm` up; a select below, where the three tabs would not fit on a 320px screen. */
export function FeedScopeFilter({ value, onChange }: FeedScopeFilterProps) {
  const label = m['feeds.list.filter_label']();
  return (
    <div role="group" aria-label={label}>
      <Tabs value={value} onValueChange={(next) => onChange(parseFeedScope(next))} className="hidden sm:flex">
        <TabsList>
          {SCOPES.map((scope) => (
            <TabsTrigger key={scope} value={scope}>
              {SCOPE_LABELS[scope]()}
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>
      <div className="sm:hidden">
        <OptionSelect
          label={label}
          value={value}
          options={SCOPES.map((scope) => ({ value: scope, label: SCOPE_LABELS[scope]() }))}
          onChange={(next) => onChange(parseFeedScope(next))}
        />
      </div>
    </div>
  );
}
