'use client';

import type { PageAccessInheritedFrom, PageAccessPolicy } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import type * as React from 'react';
import { useState } from 'react';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { type BindingRow, withEveryoneFirst } from '@/lib/page-access-bindings';
import { levelLabel, principalLabel } from '@/lib/page-access-labels';
import { usePageAccessPolicy, usePageAccessSummary } from '@/lib/use-page-access';

/** How many bindings fit before the rest are counted instead. */
const MAX_BINDING_LINES = 4;

const sourceText = (policyState: 'explicit' | 'inherited', from: PageAccessInheritedFrom | null): string | null => {
  if (policyState === 'explicit') return m['edit.page_access.tooltip_own']();
  if (!from) return null;
  if (from.kind === 'root') return m['edit.page_access.inherited_from_root']();
  return from.path === null ? m['edit.page_access.inherited_from_hidden']() : m['edit.page_access.inherited_from_page']({ path: from.path });
};

/** Laid out like the access editor: everyone's level (at none when left out) and the link holder apart from the role and user rows. */
const bindingLines = (policy: PageAccessPolicy): { everyone: BindingRow; linkHolder: BindingRow | undefined; rows: BindingRow[] } => {
  const [everyone, ...rest] = withEveryoneFirst(policy.bindings, policy.everyoneRoleId, 'none');
  const isLinkHolder = (row: BindingRow) => row.principalType === 'linkClaimant';
  return { everyone, linkHolder: rest.find(isLinkHolder), rows: rest.filter((row) => !isLinkHolder(row)) };
};

/** An icon-only access entry names itself on hover right away; the native `title` waits too long to be noticed. */
export function AccessEntryTooltip({ children }: { children: React.ReactNode }) {
  return (
    <Tooltip delayDuration={0}>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent>{m['edit.page_access.title']()}</TooltipContent>
    </Tooltip>
  );
}

/**
 * The access entry of a saved Page: on hover or focus it shows the caller's level, where the access comes from and who
 * holds which level. Nothing is read until the tooltip first opens; the reads go through the shared queries, which
 * the panel also fills.
 */
export function PageAccessTooltip({ pageId, children }: { pageId: string; children: React.ReactNode }) {
  const [requested, setRequested] = useState(false);
  return (
    <Tooltip delayDuration={0} onOpenChange={(open) => open && setRequested(true)}>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent className="max-w-xs text-left" data-testid="page-access-tooltip">
        <p className="font-medium">{m['edit.page_access.title']()}</p>
        {requested && <PageAccessDigest pageId={pageId} />}
      </TooltipContent>
    </Tooltip>
  );
}

function PageAccessDigest({ pageId }: { pageId: string }) {
  const summary = usePageAccessSummary(pageId, { enabled: true });
  const policy = usePageAccessPolicy(pageId, { enabled: true });

  if (summary.isPending) return <p>{m['edit.page_access.loading']()}</p>;
  if (summary.isError || summary.data.authorityMode !== 'model') return null;

  const { effectiveLevel, policyState, inheritedFrom } = summary.data;
  const source = sourceText(policyState, inheritedFrom);
  const names = policy.data;
  const lines = names ? bindingLines(names) : null;
  const shown = lines ? lines.rows.slice(0, MAX_BINDING_LINES) : [];
  const more = lines ? lines.rows.length - shown.length : 0;

  return (
    <>
      <p className="truncate">{m['edit.page_access.tooltip_level']({ level: levelLabel(effectiveLevel) })}</p>
      {source && <p className="truncate">{source}</p>}
      {policy.isPending && <p>{m['edit.page_access.loading']()}</p>}
      {names && lines && (
        <>
          <p className="mt-1 truncate" data-testid="page-access-tooltip-everyone">
            {m['edit.page_access.tooltip_binding']({
              principal: m['edit.page_access.everyone_level_label'](),
              level: levelLabel(lines.everyone.level),
            })}
          </p>
          {shown.length > 0 && (
            <>
              <p className="mt-1 font-medium">{m['edit.page_access.individual_heading']()}</p>
              <ul>
                {shown.map((row) => (
                  <li key={`${row.principalType}:${row.principalId}`} className="truncate">
                    {m['edit.page_access.tooltip_binding']({ principal: principalLabel(row, names), level: levelLabel(row.level) })}
                  </li>
                ))}
                {more > 0 && <li>{m['edit.page_access.tooltip_more']({ count: more })}</li>}
              </ul>
            </>
          )}
          {lines.linkHolder && (
            <p className="mt-1 truncate">
              {m['edit.page_access.tooltip_binding']({ principal: principalLabel(lines.linkHolder, names), level: levelLabel(lines.linkHolder.level) })}
            </p>
          )}
        </>
      )}
    </>
  );
}
