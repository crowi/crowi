'use client';

import type { MovePreview, MoveStrategy, PageWithRevision } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { ShieldAlert } from 'lucide-react';
import { useId, useState } from 'react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Label } from '@/components/ui/label';
import { pageDirname } from '@/lib/page-path';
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
 * contains can cover or imitate it. Every sentence is a fixed translation filled with a count and the operation's own paths.
 */

const STRATEGY_LABELS: Record<MoveStrategy, () => string> = {
  'adopt-destination': () => m['page.hierarchy.strategy_adopt'](),
  'keep-original': () => m['page.hierarchy.strategy_keep'](),
};

/**
 * The operation a review is for, as the dialog knows it. The preview carries counts only; the paths named in the
 * review are the moved Page's own path and its parents, which the caller already sees.
 */
export type ReviewOperation =
  | { kind: 'move'; fromPath: string; toPath: string; subtree: boolean }
  | { kind: 'trash'; path: string }
  | { kind: 'restore'; trashPath: string };

const visibleCount = (preview: MovePreview, kind: MovePreview['effects'][number]['kind']): number =>
  preview.effects.find((effect) => effect.kind === kind)?.visiblePageCount ?? 0;

/**
 * The sentences of a review: first what happens to the Page's own access, then each group of other Pages whose
 * access changes, with the place whose access they follow afterwards.
 *
 * The parent a Page falls back to is the nearest policy above it, which may sit further up than its immediate
 * parent folder, so the copy says "the same access as <parent>" rather than "<parent>'s access".
 */
export function reviewSentences(preview: MovePreview, strategy: MoveStrategy | null, operation: ReviewOperation): { lead: string; effects: string[] } {
  const remainder = visibleCount(preview, 'source-remainder');
  const absorption = visibleCount(preview, 'destination-absorption');
  const flatten = visibleCount(preview, 'flatten');
  // For a single Page the root is the only mover, and it is always readable: one anchor means the root has its own policy.
  const rootIsAnchor = preview.visibleAnchorCount > 0;

  if (operation.kind === 'trash') {
    const effects: string[] = [];
    if (remainder > 0) effects.push(m['page.hierarchy.effect_trash_remainder']({ count: remainder, parent: pageDirname(operation.path) }));
    return { lead: m['page.hierarchy.lead_trash'](), effects };
  }

  if (operation.kind === 'restore') {
    const path = operation.trashPath.replace(/^\/trash(?=\/|$)/, '') || '/';
    const lead = rootIsAnchor ? m['page.hierarchy.lead_restore_own']({ path }) : m['page.hierarchy.lead_restore_inherit']({ path, parent: pageDirname(path) });
    const effects: string[] = [];
    if (absorption > 0) effects.push(m['page.hierarchy.effect_destination_absorption']({ count: absorption, path }));
    return { lead, effects };
  }

  const { fromPath, toPath, subtree } = operation;
  const destinationParent = pageDirname(toPath);
  const effects: string[] = [];
  const pushRemainder = () => {
    if (remainder > 0) effects.push(m['page.hierarchy.effect_source_remainder']({ count: remainder, path: fromPath, parent: pageDirname(fromPath) }));
  };
  const pushAbsorption = () => {
    if (absorption > 0) effects.push(m['page.hierarchy.effect_destination_absorption']({ count: absorption, path: toPath }));
  };

  if (preview.sameScope) {
    // Within one scope only an anchor root changes anyone's access, so a review shown here is about its own policy.
    pushRemainder();
    pushAbsorption();
    return { lead: m['page.hierarchy.lead_carry_over']({ path: toPath }), effects };
  }

  if (!preview.canExecute || strategy === null) {
    return { lead: m['page.hierarchy.lead_choose']({ path: toPath }), effects };
  }

  const moved = Math.max(preview.visiblePageCount - remainder - absorption, 0);
  if (strategy === 'adopt-destination') {
    const lead = subtree
      ? m['page.hierarchy.lead_adopt_many']({ count: moved, parent: destinationParent })
      : m['page.hierarchy.lead_adopt']({ parent: destinationParent });
    if (flatten > 0) effects.push(subtree ? m['page.hierarchy.effect_flatten']({ count: flatten }) : m['page.hierarchy.effect_flatten_self']());
    pushRemainder();
    return { lead, effects };
  }

  const lead = subtree
    ? m['page.hierarchy.lead_keep_many']({ count: moved })
    : rootIsAnchor
      ? m['page.hierarchy.lead_carry_over']({ path: toPath })
      : m['page.hierarchy.lead_keep_inherited']({ path: toPath });
  if (flatten > 0) effects.push(m['page.hierarchy.effect_flatten']({ count: flatten }));
  pushRemainder();
  pushAbsorption();
  return { lead, effects };
}

export interface HierarchyReviewPanelProps {
  preview: MovePreview;
  operation: ReviewOperation;
  strategy: MoveStrategy | null;
  onStrategyChange: (strategy: MoveStrategy) => void;
  destructiveAcknowledged: boolean;
  onDestructiveAcknowledgedChange: (acknowledged: boolean) => void;
  disabled?: boolean;
}

export function HierarchyReviewPanel({
  preview,
  operation,
  strategy,
  onStrategyChange,
  destructiveAcknowledged,
  onDestructiveAcknowledgedChange,
  disabled = false,
}: HierarchyReviewPanelProps) {
  const groupId = useId();
  const destructiveId = useId();
  const { lead, effects } = reviewSentences(preview, strategy, operation);
  return (
    <Alert data-testid="hierarchy-review">
      <ShieldAlert className="h-4 w-4" />
      <AlertTitle>{m['page.hierarchy.review_title']()}</AlertTitle>
      <AlertDescription className="space-y-2">
        <p>{lead}</p>
        {effects.length > 0 && (
          <ul className="list-disc space-y-0.5 pl-4">
            {effects.map((sentence) => (
              <li key={sentence}>{sentence}</li>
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
                    className="-mt-px h-4 w-4 shrink-0"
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
              className="-mt-px h-4 w-4 shrink-0"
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
