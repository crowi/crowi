'use client';

import type { MovePreview, MoveStrategy, PageWithRevision } from '@crowi/api-contract';
import { m } from '@paraglide/messages.js';
import { ShieldAlert } from 'lucide-react';
import { useId, useState } from 'react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Label } from '@/components/ui/label';
import {
  confirmationFieldsOf,
  HierarchyPendingError,
  HierarchyReviewRequiredError,
  reviewNeedsConfirmation,
  useRestorePreview,
  useRevertDeletedPage,
} from '@/lib/use-page-mutations';

/**
 * RFC-0026 M: the review of a path operation under page-level permissions — what it changes for the Pages the user
 * can see, the strategy a move into another permission scope needs, and the destructive confirmation a kept snapshot
 * may ask for. Rendered in the dialog's own application UI, never inside the page body, so nothing the page body
 * contains can cover or imitate it. Every sentence is a fixed translation filled with a count.
 */

const EFFECT_MESSAGES: Record<MovePreview['effects'][number]['kind'], (args: { count: number }) => string> = {
  'source-remainder': (args) => m['page.hierarchy.effect_source_remainder'](args),
  'destination-absorption': (args) => m['page.hierarchy.effect_destination_absorption'](args),
  'restore-self': (args) => m['page.hierarchy.effect_restore_self'](args),
  flatten: (args) => m['page.hierarchy.effect_flatten'](args),
};

const STRATEGY_LABELS: Record<MoveStrategy, () => string> = {
  'adopt-destination': () => m['page.hierarchy.strategy_adopt'](),
  'keep-original': () => m['page.hierarchy.strategy_keep'](),
};

export interface HierarchyReviewPanelProps {
  preview: MovePreview;
  strategy: MoveStrategy | null;
  onStrategyChange: (strategy: MoveStrategy) => void;
  destructiveAcknowledged: boolean;
  onDestructiveAcknowledgedChange: (acknowledged: boolean) => void;
  disabled?: boolean;
}

export function HierarchyReviewPanel({
  preview,
  strategy,
  onStrategyChange,
  destructiveAcknowledged,
  onDestructiveAcknowledgedChange,
  disabled = false,
}: HierarchyReviewPanelProps) {
  const groupId = useId();
  const destructiveId = useId();
  const effects = preview.effects.filter((effect) => effect.visiblePageCount > 0);
  return (
    <Alert data-testid="hierarchy-review">
      <ShieldAlert className="h-4 w-4" />
      <AlertTitle>{m['page.hierarchy.review_title']()}</AlertTitle>
      <AlertDescription className="space-y-2">
        <p>{preview.sameScope ? m['page.hierarchy.same_scope']() : m['page.hierarchy.scope_changes']({ count: preview.visiblePageCount })}</p>
        {effects.length > 0 && (
          <ul className="list-disc space-y-0.5 pl-4">
            {effects.map((effect) => (
              <li key={effect.kind}>{EFFECT_MESSAGES[effect.kind]({ count: effect.visiblePageCount })}</li>
            ))}
          </ul>
        )}
        {preview.allowedStrategies.length > 0 && (
          <fieldset className="space-y-1.5" aria-labelledby={groupId}>
            <legend id={groupId} className="font-medium text-foreground">
              {m['page.hierarchy.strategy_label']()}
            </legend>
            {preview.allowedStrategies.map((entry) => {
              const id = `${groupId}-${entry.strategy}`;
              return (
                <div key={entry.strategy} className="flex items-start gap-2">
                  <input
                    id={id}
                    type="radio"
                    name={groupId}
                    value={entry.strategy}
                    checked={strategy === entry.strategy}
                    disabled={disabled || !entry.allowed}
                    onChange={() => onStrategyChange(entry.strategy)}
                    className="mt-1 h-4 w-4"
                  />
                  <Label htmlFor={id} className="flex flex-col items-start gap-0.5 font-normal">
                    <span>{STRATEGY_LABELS[entry.strategy]()}</span>
                    {!entry.allowed && entry.reason === 'root-page-required' && (
                      <span className="text-xs text-muted-foreground">{m['page.hierarchy.strategy_keep_root_required']()}</span>
                    )}
                  </Label>
                </div>
              );
            })}
          </fieldset>
        )}
        {preview.confirmation.destructive && (
          <div className="flex items-start gap-2">
            <input
              id={destructiveId}
              type="checkbox"
              checked={destructiveAcknowledged}
              disabled={disabled}
              onChange={(event) => onDestructiveAcknowledgedChange(event.target.checked)}
              className="mt-1 h-4 w-4"
            />
            <Label htmlFor={destructiveId} className="font-normal">
              {m['page.hierarchy.destructive_label']()}
            </Label>
          </div>
        )}
      </AlertDescription>
    </Alert>
  );
}

/**
 * Whether a review lets the user confirm now: the review itself says it can execute (a move into another scope was
 * reviewed again with the chosen strategy), and a destructive acknowledgement is given when it asks for one.
 */
export function canConfirmReview(preview: MovePreview, choice: { destructiveAcknowledged: boolean }): boolean {
  if (!preview.canExecute) return false;
  if (preview.confirmation.destructive && !choice.destructiveAcknowledged) return false;
  return true;
}

export type ReviewMessage = { kind: 'error' | 'pending'; text: string };

/**
 * The restore every entry point shares (the trash listing and the trashed page itself): review first, confirm when the
 * review asks for it, then restore. A 202 is not a success — the caller keeps showing the trashed page or row, and
 * restoring again continues the same operation.
 */
export function useReviewedRestore(onRestored: (page: PageWithRevision) => void) {
  const previewMutation = useRestorePreview();
  const revertMutation = useRevertDeletedPage();
  const [review, setReview] = useState<MovePreview | null>(null);
  const [destructiveAcknowledged, setDestructiveAcknowledged] = useState(false);
  const [message, setMessage] = useState<ReviewMessage | null>(null);

  const reset = () => {
    setReview(null);
    setDestructiveAcknowledged(false);
    setMessage(null);
    previewMutation.reset();
    revertMutation.reset();
  };

  const run = async (pageId: string) => {
    setMessage(null);
    try {
      let reviewed = review;
      if (!reviewed) {
        reviewed = await previewMutation.mutateAsync({ page_id: pageId });
        if (reviewNeedsConfirmation(reviewed)) {
          setReview(reviewed);
          return;
        }
      } else if (!canConfirmReview(reviewed, { destructiveAcknowledged })) {
        return;
      }
      const restored = await revertMutation.mutateAsync({ page_id: pageId, ...confirmationFieldsOf(reviewed, { destructiveAcknowledged }) });
      setReview(null);
      onRestored(restored);
    } catch (err) {
      if (err instanceof HierarchyPendingError) {
        setMessage({ kind: 'pending', text: err.message });
        return;
      }
      if (err instanceof HierarchyReviewRequiredError) {
        setReview(null);
        setDestructiveAcknowledged(false);
        setMessage({ kind: 'error', text: m['page.hierarchy.stale']() });
        return;
      }
      setMessage({ kind: 'error', text: err instanceof Error ? err.message : m['errors.revert_failed']() });
    }
  };

  return {
    run,
    reset,
    review,
    destructiveAcknowledged,
    setDestructiveAcknowledged,
    message,
    isPending: previewMutation.isPending || revertMutation.isPending,
  };
}
