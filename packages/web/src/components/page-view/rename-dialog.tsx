'use client';

import {
  MOVE_TOO_MANY_PAGES_MESSAGE,
  type MovePagePreviewRequest,
  type MovePreview,
  type MoveStrategy,
  type PageAccessOperationProgress,
  type PageWithRevision,
} from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { useQueryClient } from '@tanstack/react-query';
import { AlertCircle, ArrowRight, ExternalLink, Loader2 } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { type RefObject, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { ErrorAlert } from '@/components/ui/error-alert';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { notify } from '@/lib/notify';
import { followMoveHere, forgetRunningPageAccessOperation, rememberRunningPageAccessOperation } from '@/lib/page-access-running-operations';
import { pagePathToHref } from '@/lib/page-path';
import { pageAccessKeys } from '@/lib/page-query-keys';
import { useAuth } from '@/lib/use-auth';
import { invalidateAfterPageAccessChange, isEndedPageAccessProgress, usePageAccessOperationProgress } from '@/lib/use-page-access';
import { usePageList } from '@/lib/use-page-list';
import {
  confirmationFieldsOf,
  HierarchyPendingError,
  HierarchyReviewRequiredError,
  MoveUnconfirmedError,
  PageRevisionConflictError,
  type RenameTreeConflict,
  RenameTreeConflictError,
  type RenamePageVariables,
  type RenameSubtreeVariables,
  reviewNeedsConfirmation,
  useMovePreview,
  useRenamePage,
  useRenameSubtree,
} from '@/lib/use-page-mutations';
import { cn } from '@/lib/utils';
import { canConfirmReview, HierarchyReviewPanel } from './hierarchy-review-panel';
import { moveProgressText } from './page-move-progress';

/**
 * Two modes:
 *   - `page`: rename a real page (optionally with its subtree).
 *   - `folderPath`: rename a portal-less folder (a list path with descendants
 *     but no page document of its own) — always a subtree move by path, since
 *     there is no page_id/revision to key on.
 */
type RenameDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
} & ({ page: PageWithRevision; folderPath?: never } | { folderPath: string; page?: never });

type Feedback =
  | { kind: 'conflict' | 'error' | 'pending'; message: string }
  | { kind: 'tree_conflict'; message: string; conflicts: RenameTreeConflict[]; partial: boolean };

/** One move as it is sent, kept so that the same body can be sent again once it has ended. */
type MoveAttempt = { kind: 'folder'; data: RenameSubtreeVariables } | { kind: 'page'; data: RenamePageVariables };

const DESCENDANT_PREVIEW_LIMIT = 5;

/** The wait before a finished move is sent again for its result, after an answer that did not arrive. */
export const RESEND_DELAY_MS = 3000;
/** Resends without an answer after which the progress alone is taken as the end. */
const RESEND_LIMIT = 3;

function treeConflictDescription({ message, partial, conflicts }: Extract<Feedback, { kind: 'tree_conflict' }>): string {
  if (partial) return m['page.rename.conflict_tree_partial']();
  if (conflicts.some((conflict) => conflict.reasons.includes('DESTINATION_SCOPE_DIFFERS'))) return m['page.rename.conflict_tree_scope_differs']();
  if (conflicts.some((conflict) => conflict.reasons.includes('PAGE_NOT_GRANTED'))) return m['page.rename.conflict_tree_not_granted']();
  if (message === MOVE_TOO_MANY_PAGES_MESSAGE) return m['page.rename.conflict_tree_limit']();
  // Nothing says what went wrong, or how far the move got.
  if (conflicts.length === 0) return m['page.rename.conflict_tree_partial']();
  return m['page.rename.conflict_tree_description']();
}

type PathValidation = { ok: true } | { ok: false; reason: 'invalid_path' | 'root_target' };

function validateNewPath(path: string): PathValidation {
  if (!path || !path.startsWith('/')) return { ok: false, reason: 'invalid_path' };
  // A new path that normalises to just '/' is meaningless (cannot rename to
  // the root portal). Reject before submit and before the preview rewrites
  // descendant paths with an empty base.
  if (path.replace(/\/+$/, '') === '') return { ok: false, reason: 'root_target' };
  return { ok: true };
}

/**
 * Outer wrapper: keeps the dialog mounted at all times but unmounts the form
 * when closed. This guarantees that internal form state is fresh on every open
 * (so we don't need a useEffect to reset it).
 */
export function RenameDialog(props: RenameDialogProps) {
  const { open, onOpenChange } = props;
  // The new-path input is reached through this ref, never a document id: a
  // page body heading may carry any id, and focus must land on this field.
  const newPathInputRef = useRef<HTMLInputElement | null>(null);
  // Select only the last path segment (the page name) on open, so the user can
  // retype the leaf without disturbing the parent path — like renaming a file in
  // an editor. Two Radix behaviours select the whole field instead:
  //   1. FocusScope's own pass on mount, which `event.preventDefault()` suppresses.
  //   2. Its focus trap, whenever focus leaves the dialog and is pulled back. The
  //      closing menu that launched this dialog causes that: it takes the focus
  //      when the pointer leaves its item, and hands it to its trigger ~150ms
  //      later. The trap calls focus() and then select() in one go, so a microtask
  //      queued on `focus` runs after both and before any user input.
  // What the field had selected when it lost the focus is put back, rather than the
  // leaf: a select-all in between is the user's (Ctrl/Cmd+A, a test runner's fill),
  // and narrowing it puts whatever is typed next after the parent path
  // (`/a/b//a/b-new`). For the same reason nothing here may wait for a frame.
  const focusAndSelectLeaf = (event: Event) => {
    event.preventDefault();
    const el = newPathInputRef.current;
    if (!el) return;
    const base = props.page ? props.page.path : props.folderPath;
    const stripped = base.replace(/\/+$/, ''); // folder paths carry a trailing slash
    el.focus();
    el.setSelectionRange(stripped.lastIndexOf('/') + 1, stripped.length);

    const dialog = event.currentTarget;
    let selectionAtBlur: Parameters<HTMLInputElement['setSelectionRange']> | null = null;
    const listeners = new AbortController();
    el.addEventListener(
      'blur',
      ({ relatedTarget }) => {
        // The user moving to another field of the dialog is not the trap's business.
        const staysInDialog = dialog instanceof Node && relatedTarget instanceof Node && dialog.contains(relatedTarget);
        selectionAtBlur = staysInDialog ? null : [el.selectionStart, el.selectionEnd, el.selectionDirection ?? undefined];
      },
      { signal: listeners.signal },
    );
    el.addEventListener(
      'focus',
      () => {
        const selection = selectionAtBlur;
        if (selection) queueMicrotask(() => el.setSelectionRange(...selection));
      },
      { signal: listeners.signal },
    );
    // Past the menu's exit, focus returning to the field is the user's own doing.
    window.setTimeout(() => listeners.abort(), 500);
  };
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {/* Wider than the default dialog so long subtree-move paths fit. */}
      <DialogContent className="sm:max-w-2xl" onOpenAutoFocus={focusAndSelectLeaf}>
        {open &&
          (props.page ? (
            <RenameDialogForm
              basePath={props.page.path}
              pageId={props.page._id}
              revisionId={props.page.revision?._id}
              onOpenChange={onOpenChange}
              newPathInputRef={newPathInputRef}
            />
          ) : (
            <RenameDialogForm basePath={props.folderPath} isFolder onOpenChange={onOpenChange} newPathInputRef={newPathInputRef} />
          ))}
      </DialogContent>
    </Dialog>
  );
}

interface RenameDialogFormProps {
  /** The page's path, or the folder path being renamed. */
  basePath: string;
  /** Set in page mode — the page being renamed. */
  pageId?: string;
  /** Set in page mode — for optimistic-lock on the root revision. */
  revisionId?: string;
  /** True when renaming a portal-less folder (always a subtree move by path). */
  isFolder?: boolean;
  onOpenChange: (open: boolean) => void;
  /** Owned by `RenameDialog`, which focuses and selects the leaf on open. */
  newPathInputRef: RefObject<HTMLInputElement | null>;
}

function RenameDialogForm({ basePath, pageId, revisionId, isFolder = false, onOpenChange, newPathInputRef }: RenameDialogFormProps) {
  const currentPathId = useId();
  const newPathId = useId();
  const includeDescendantsId = useId();
  const router = useRouter();
  const renameMutation = useRenamePage();
  const renameSubtreeMutation = useRenameSubtree();
  const previewMutation = useMovePreview();

  const [newPath, setNewPathState] = useState(basePath);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  // Folder mode is always a subtree move; page mode is opt-in via the switch.
  const [includeDescendantsState, setIncludeDescendantsState] = useState(false);
  const includeDescendants = isFolder || includeDescendantsState;
  // RFC-0026 M: the review of a move under page-level permissions, and what the user chose in it. Any change to the
  // move itself drops the review: its token binds exactly the move that was reviewed.
  const [review, setReview] = useState<MovePreview | null>(null);
  const [strategy, setStrategy] = useState<MoveStrategy | null>(null);
  const [destructiveAcknowledged, setDestructiveAcknowledged] = useState(false);
  const dropReview = () => {
    setReview(null);
    setStrategy(null);
    setDestructiveAcknowledged(false);
  };
  // A move that got no answer, to be sent again as it was: reviewing it anew would read a destination it may have made.
  const [unconfirmed, setUnconfirmed] = useState<MoveAttempt | null>(null);
  const setNewPath = (value: string) => {
    setNewPathState(value);
    setUnconfirmed(null);
    dropReview();
  };
  const setIncludeDescendants = (value: boolean) => {
    setIncludeDescendantsState(value);
    setUnconfirmed(null);
    dropReview();
  };

  const isSubmitting = renameMutation.isPending || renameSubtreeMutation.isPending || previewMutation.isPending;

  // A move the server answered before it had ended: followed by its progress, then sent once more for its result.
  const queryClient = useQueryClient();
  const actorId = useAuth().user?.id ?? null;
  const [following, setFollowing] = useState<{ operationId: string; attempt: MoveAttempt } | null>(null);
  const { data: progress } = usePageAccessOperationProgress(following?.operationId ?? null);
  const isMoving = isSubmitting || following !== null;
  const mountedRef = useRef(true);
  const resendingRef = useRef(false);
  const releaseRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      // Closed while following: the page's banner takes the move over. A resend in flight still reports it itself.
      if (!resendingRef.current) releaseRef.current?.();
    };
  }, []);

  const follow = (attempt: MoveAttempt, operationId: string) => {
    resendingRef.current = false;
    void queryClient.resetQueries({ queryKey: pageAccessKeys.operation(operationId), exact: true });
    if (mountedRef.current) {
      releaseRef.current ??= followMoveHere(operationId);
      setFollowing({ operationId, attempt });
    } else {
      releaseRef.current?.();
    }
    if (actorId) {
      rememberRunningPageAccessOperation({
        kind: 'move',
        actorId,
        pageId: pageId ?? '',
        pagePath: basePath,
        toPath: attempt.data.new_path,
        ...(attempt.kind === 'folder' || attempt.data.include_descendants ? { subtree: true as const } : {}),
        operationId,
      });
    }
  };

  const stopFollowing = () => {
    resendingRef.current = false;
    if (following) forgetRunningPageAccessOperation(following.operationId);
    releaseRef.current?.();
    releaseRef.current = null;
    setFollowing(null);
  };
  const isUnchanged = newPath === basePath;
  const validation = validateNewPath(newPath);
  const isInvalid = !validation.ok;
  const invalidMessage = !validation.ok
    ? validation.reason === 'root_target'
      ? m['page.rename.invalid_root_target']()
      : m['page.rename.invalid_path']()
    : null;

  // Descendants of this page — the subtree a `renameTree` would move along
  // with it. Fetched only while the dialog is open (this form is unmounted
  // when closed). Used to surface the subtree-move affordance.
  //
  // Renaming the root portal '/' is not a meaningful operation and the
  // listing endpoint's path='/' branch would return a slice of unrelated
  // site-wide pages — short-circuit by disabling the query.
  const isRoot = basePath === '/';
  const descendantRoot = basePath.endsWith('/') ? basePath : `${basePath}/`;
  // `limit: 0` fetches the whole subtree (Mongoose treats `.limit(0)` as no
  // limit) so the count is exact and the user can expand to verify every page
  // that would move — the server-side renameTree scans the same full subtree.
  const {
    data: descendantData,
    error: descendantError,
    refetch: refetchDescendants,
  } = usePageList({ path: descendantRoot, limit: 0, offset: 0, include_deleted: false }, { enabled: !isRoot });
  // When a portal page '/foo/bar/' is being renamed, findListByStartWith
  // also returns the un-slashed leaf '/foo/bar' (see Page.findListByStartWith
  // — it appends `path.substr(0, path.length-1)` to the path conditions).
  // That leaf is a separate page, not a descendant of the portal, so drop
  // both the page itself and its un-slashed twin.
  const pageSelfPaths = useMemo(() => {
    const stripped = basePath.replace(/\/+$/, '');
    return new Set([basePath, stripped]);
  }, [basePath]);
  const descendants = useMemo(() => (descendantData?.pages ?? []).filter((p) => !pageSelfPaths.has(p.path)), [descendantData, pageSelfPaths]);
  const descendantCount = descendants.length;

  // The full list of how every subtree path would be rewritten under the new
  // path. Collapsed to the first DESCENDANT_PREVIEW_LIMIT rows by default; the
  // "+N more" toggle reveals the rest in a scrollable list.
  const [showAllDescendants, setShowAllDescendants] = useState(false);
  const rewrites = useMemo(() => {
    const oldBase = basePath.replace(/\/+$/, '');
    const newBase = newPath.replace(/\/+$/, '');
    return descendants.map((d) => ({
      from: d.path,
      to: `${newBase}${d.path.slice(oldBase.length)}`,
    }));
  }, [descendants, basePath, newPath]);
  const preview = showAllDescendants ? rewrites : rewrites.slice(0, DESCENDANT_PREVIEW_LIMIT);
  const moreCount = rewrites.length - DESCENDANT_PREVIEW_LIMIT;
  // How many pages a subtree move will touch — descendants in folder mode, or
  // the root + descendants in page mode. Surfaced in the submit button while
  // the (potentially slow) move runs.
  const moveCount = isFolder ? descendantCount : descendantCount + 1;

  // A folder move needs at least one visible page under it — the folder path
  // itself has no page, so an empty subtree means there is nothing to move.
  // Without the list the subtree is unknown, so a move could silently leave
  // descendants behind — block it rather than treat the failure as "empty".
  const canSubmit = !isMoving && !isUnchanged && !isInvalid && !descendantError && (!isFolder || descendantCount > 0 || unconfirmed !== null);

  // The redirect is always requested (legacy behaviour), and the preview is sent the same value the execute is.
  const previewRequest = (chosen: MoveStrategy | null): MovePagePreviewRequest =>
    isFolder
      ? { old_path: basePath, new_path: newPath, create_redirect: true, ...(chosen ? { strategy: chosen } : {}) }
      : {
          page_id: pageId as string,
          new_path: newPath,
          include_descendants: includeDescendants,
          create_redirect: true,
          ...(chosen ? { strategy: chosen } : {}),
        };

  const chooseStrategy = async (chosen: MoveStrategy) => {
    setStrategy(chosen);
    // The unanswered move carries the other choice: sending it again would not be what is on screen.
    setUnconfirmed(null);
    setDestructiveAcknowledged(false);
    try {
      setReview(await previewMutation.mutateAsync(previewRequest(chosen)));
    } catch (err) {
      setFeedback({ kind: 'error', message: err instanceof Error ? err.message : m['page.rename.failed']() });
    }
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!canSubmit) return;

    setFeedback(null);

    if (unconfirmed) return execute(unconfirmed);

    try {
      // First the review. A move that changes nothing a user has to decide goes straight on; one that does (a scope
      // change, a strategy, a destructive confirmation) stops here until the user confirms.
      let reviewed = review;
      if (!reviewed) {
        reviewed = await previewMutation.mutateAsync(previewRequest(strategy));
        if (reviewNeedsConfirmation(reviewed)) {
          setReview(reviewed);
          return;
        }
      } else if (!canConfirmReview(reviewed, { destructiveAcknowledged })) {
        return;
      }
      const confirmation = confirmationFieldsOf(reviewed, { strategy, destructiveAcknowledged });

      await execute(
        isFolder
          ? { kind: 'folder', data: { old_path: basePath, new_path: newPath, create_redirect: true, ...confirmation } }
          : {
              kind: 'page',
              data: {
                page_id: pageId as string,
                new_path: newPath,
                revision_id: revisionId,
                // Match legacy behaviour: always create a redirect page from the old path.
                create_redirect: true,
                include_descendants: includeDescendants,
                ...confirmation,
              },
            },
      );
    } catch (err) {
      showFailure(err);
    }
  };

  const failureOf = (err: unknown): Feedback => {
    // Accepted but not finished, with nothing to follow it by. Submitting again continues it.
    if (err instanceof HierarchyPendingError || err instanceof MoveUnconfirmedError) return { kind: 'pending', message: err.message };
    if (err instanceof HierarchyReviewRequiredError) return { kind: 'error', message: m['page.hierarchy.stale']() };
    if (err instanceof PageRevisionConflictError) return { kind: 'conflict', message: err.message };
    if (err instanceof RenameTreeConflictError) return { kind: 'tree_conflict', message: err.message, conflicts: err.conflicts, partial: err.partial };
    return { kind: 'error', message: err instanceof Error ? err.message : m['page.rename.failed']() };
  };

  const showFailure = (err: unknown) => {
    const failure = failureOf(err);
    // Closed while it was on its way: the dialog is the only other place that would have said it.
    if (!mountedRef.current) {
      notify.error(failure.message);
      return;
    }
    if (err instanceof HierarchyReviewRequiredError) dropReview();
    setFeedback(failure);
  };

  /** The dialog's part in a move is over: the record stays, and the page's banner reports the end. */
  const leaveToBanner = () => {
    resendingRef.current = false;
    releaseRef.current?.();
    releaseRef.current = null;
  };

  /** The progress said the move applied, but its result never arrived. */
  const finishWithoutResult = (attempt: MoveAttempt) => {
    stopFollowing();
    onOpenChange(false);
    invalidateAfterPageAccessChange(queryClient);
    notify.info(m['page.hierarchy.move_done']());
    router.replace(pagePathToHref(attempt.data.new_path));
  };

  /**
   * Send a move and act on its answer. `ended` is what the progress said, when this sends a finished move again for
   * its result; `tries` counts the sends that got no answer.
   */
  const execute = async (attempt: MoveAttempt, ended?: PageAccessOperationProgress['state'], tries = 0): Promise<void> => {
    let done: (screen: { navigate: boolean }) => void;
    try {
      if (attempt.kind === 'folder') {
        const count = await renameSubtreeMutation.mutateAsync(attempt.data);
        done = ({ navigate }) => {
          notify.info(m['page.rename.success_tree']({ count }));
          // The folder has no page of its own — navigate to the new folder's
          // list view (new_path is a folder path).
          if (navigate) router.replace(pagePathToHref(attempt.data.new_path));
        };
      } else {
        const result = await renameMutation.mutateAsync(attempt.data);
        done = ({ navigate }) => {
          // Surface the moved count for a subtree move so the user sees the
          // bulk effect; a single rename navigates silently as before.
          if (attempt.data.include_descendants) {
            notify.info(m['page.rename.success_tree']({ count: result.renamedCount }));
          }
          if (navigate) router.replace(pagePathToHref(result.page.path));
        };
      }
    } catch (err) {
      if (err instanceof HierarchyPendingError && err.operationId) {
        setUnconfirmed(null);
        follow(attempt, err.operationId);
        return;
      }
      if (ended !== undefined) {
        // Closed meanwhile: whatever this answer says, the banner says it from the progress.
        if (!mountedRef.current) return leaveToBanner();
        // A 202 that names no operation (its body was lost) says as little about the end as no answer.
        if (err instanceof MoveUnconfirmedError || err instanceof HierarchyPendingError) {
          const applied = ended !== 'failed';
          if (tries + 1 >= RESEND_LIMIT) {
            if (applied) return finishWithoutResult(attempt);
            stopFollowing();
            setFeedback({ kind: 'error', message: m['page.hierarchy.move_failed']() });
            return;
          }
          await new Promise((resolve) => window.setTimeout(resolve, RESEND_DELAY_MS));
          if (!mountedRef.current) return leaveToBanner();
          return execute(attempt, ended, tries + 1);
        }
      }
      stopFollowing();
      setUnconfirmed(err instanceof MoveUnconfirmedError ? attempt : null);
      showFailure(err);
      return;
    }
    // Closed while the result was on its way: the screen stays where the user went. A finished move's banner reports
    // it; a first send has no banner, so only its notice is shown.
    if (!mountedRef.current) {
      if (ended !== undefined) return leaveToBanner();
      return done({ navigate: false });
    }
    stopFollowing();
    setUnconfirmed(null);
    onOpenChange(false);
    done({ navigate: true });
  };

  const onProgressRef = useRef<() => void>(() => undefined);
  useEffect(() => {
    onProgressRef.current = () => {
      if (!following || resendingRef.current || progress === undefined) return;
      if (progress === null) {
        stopFollowing();
        setFeedback({ kind: 'pending', message: m['page.hierarchy.pending']() });
        return;
      }
      if (!isEndedPageAccessProgress(progress)) return;
      resendingRef.current = true;
      void execute(following.attempt, progress.state);
    };
  });
  useEffect(() => {
    onProgressRef.current();
  }, [following, progress]);

  // The from→to preview list, shared by the page (switch-on) and folder modes.
  const previewBlock =
    preview.length > 0 && !isInvalid ? (
      <div className="space-y-1.5">
        <p className="text-xs font-medium text-muted-foreground">{m['page.rename.descendants_preview_title']()}</p>
        <ul className={cn('space-y-1.5', showAllDescendants && 'max-h-56 overflow-y-auto pr-1')}>
          {preview.map((item) => (
            <li key={item.from} className="min-w-0 font-mono text-xs">
              {/* The page still lives at its old path until the move runs, so
                  link `from` (not `to`) and open it in a new tab for inspection
                  without leaving the dialog. */}
              <a
                href={pagePathToHref(item.from)}
                target="_blank"
                rel="noopener noreferrer"
                title={m['page.rename.descendants_open_aria']({ path: item.from })}
                className="flex items-center gap-1 text-muted-foreground hover:text-foreground"
              >
                <span className="min-w-0 wrap-anywhere line-through">{item.from}</span>
                <ExternalLink className="h-3 w-3 shrink-0" aria-hidden />
              </a>
              <span className="flex items-center gap-1.5 text-foreground">
                <ArrowRight className="h-3 w-3 shrink-0 text-muted-foreground" />
                <span className="min-w-0 wrap-anywhere">{item.to}</span>
              </span>
            </li>
          ))}
        </ul>
        {moreCount > 0 && (
          <button
            type="button"
            onClick={() => setShowAllDescendants((v) => !v)}
            className="text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
          >
            {showAllDescendants ? m['page.rename.descendants_collapse']() : m['page.rename.descendants_more']({ count: moreCount })}
          </button>
        )}
      </div>
    ) : null;

  return (
    <form onSubmit={handleSubmit} className="min-w-0 space-y-4">
      <DialogHeader>
        <DialogTitle className="pr-6 leading-snug">{isFolder ? m['page.rename.folder_title']() : m['page.rename.title']()}</DialogTitle>
        <DialogDescription>{isFolder ? m['page.rename.folder_description']() : m['page.rename.description']()}</DialogDescription>
      </DialogHeader>

      {descendantError && <ErrorAlert message={m['page_list.failed_to_load']()} onRetry={() => void refetchDescendants()} />}

      {following && (
        <Alert role="status" data-testid="rename-move-progress">
          <AlertCircle className="h-4 w-4" />
          <AlertDescription className="wrap-anywhere">{moveProgressText(progress)}</AlertDescription>
        </Alert>
      )}

      {feedback && feedback.kind === 'pending' && (
        <Alert>
          <AlertCircle className="h-4 w-4" />
          <AlertDescription>{feedback.message}</AlertDescription>
        </Alert>
      )}

      {feedback && feedback.kind !== 'tree_conflict' && feedback.kind !== 'pending' && (
        <Alert variant="destructive">
          <AlertCircle className="h-4 w-4" />
          <AlertTitle>{feedback.kind === 'conflict' ? m['page.rename.conflict_title']() : m['page.rename.error_title']()}</AlertTitle>
          <AlertDescription>{feedback.message}</AlertDescription>
        </Alert>
      )}

      {feedback && feedback.kind === 'tree_conflict' && (
        <Alert variant="destructive">
          <AlertCircle className="h-4 w-4" />
          <AlertTitle>{m['page.rename.conflict_tree_title']()}</AlertTitle>
          <AlertDescription className="space-y-2">
            <p>{treeConflictDescription(feedback)}</p>
            {feedback.conflicts.length > 0 && (
              <ul className="space-y-0.5 font-mono text-xs">
                {feedback.conflicts.map((conflict) => (
                  <li key={conflict.path} className="wrap-anywhere">
                    {conflict.path}
                  </li>
                ))}
              </ul>
            )}
          </AlertDescription>
        </Alert>
      )}

      <div className="space-y-2">
        <Label htmlFor={currentPathId}>{m['page.rename.current_path']()}</Label>
        <Input id={currentPathId} value={basePath} readOnly className="font-mono text-sm bg-muted" />
      </div>

      <div className="space-y-2">
        <Label htmlFor={newPathId}>{m['page.rename.new_path']()}</Label>
        <Input
          ref={newPathInputRef}
          id={newPathId}
          value={newPath}
          onChange={(event) => setNewPath(event.target.value)}
          disabled={isMoving}
          placeholder={m['page.rename.placeholder']()}
          className="font-mono text-sm"
          aria-invalid={isInvalid && newPath.length > 0 ? true : undefined}
        />
        {isInvalid && invalidMessage && newPath.length > 0 && <p className="text-xs text-destructive">{invalidMessage}</p>}
      </div>

      {/* Folder mode: always a subtree move (the folder has no page of its
          own), so there is no toggle — just the count + preview. */}
      {isFolder && !descendantError && (
        <div className="space-y-3 rounded-lg border bg-muted/30 p-3">
          <p className="text-xs text-muted-foreground">
            {descendantCount > 0 ? m['page.rename.folder_note']({ count: descendantCount }) : m['page.rename.folder_empty']()}
          </p>
          {previewBlock}
        </div>
      )}

      {/* Page mode: optional subtree move via a switch — only when the page
          has descendants. Toggling it on moves the page together with its
          whole grant-visible subtree. */}
      {!isFolder && descendantCount > 0 && (
        <div className="space-y-3 rounded-lg border bg-muted/30 p-3">
          <div className="flex items-start justify-between gap-3">
            <div className="space-y-0.5">
              <Label htmlFor={includeDescendantsId} className="text-sm font-medium">
                {m['page.rename.include_descendants']()}
              </Label>
              <p className="text-xs text-muted-foreground">{m['page.rename.descendants_count']({ count: descendantCount })}</p>
            </div>
            <Switch
              id={includeDescendantsId}
              checked={includeDescendants}
              onCheckedChange={setIncludeDescendants}
              disabled={isMoving}
              aria-label={m['page.rename.include_descendants']()}
            />
          </div>

          {includeDescendants && (
            <>
              <p className="text-xs text-muted-foreground">{m['page.rename.descendants_note']()}</p>
              {previewBlock}
            </>
          )}
        </div>
      )}

      {review && (
        <HierarchyReviewPanel
          preview={review}
          operation={{ kind: 'move', fromPath: basePath, toPath: newPath, subtree: includeDescendants }}
          strategy={strategy}
          onStrategyChange={chooseStrategy}
          destructiveAcknowledged={destructiveAcknowledged}
          onDestructiveAcknowledgedChange={setDestructiveAcknowledged}
          disabled={isMoving}
        />
      )}

      <DialogFooter>
        <DialogClose asChild>
          <Button type="button" variant="outline" disabled={isSubmitting && !following}>
            {m['page.rename.cancel']()}
          </Button>
        </DialogClose>
        <Button type="submit" disabled={!canSubmit || (review !== null && !canConfirmReview(review, { destructiveAcknowledged }))}>
          {isSubmitting && <Loader2 className="h-4 w-4 mr-1 animate-spin" />}
          {review
            ? m['page.hierarchy.confirm']()
            : isSubmitting && includeDescendants
              ? m['page.rename.submitting_tree']({ count: moveCount })
              : m['page.rename.submit']()}
        </Button>
      </DialogFooter>
    </form>
  );
}
