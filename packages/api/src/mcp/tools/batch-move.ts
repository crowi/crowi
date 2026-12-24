/**
 * Moving many pages by a mapping table over MCP: preview + execute, the status of a batch, and the reverse table of a
 * finished one. Page paths are user-chosen text, so every answer that carries them puts them inside an untrusted
 * fence; operation ids, keys and how to resume stay outside it.
 */
import {
  BatchMoveEntrySchema,
  BatchMovePendingSchema,
  BatchMovePreviewSchema,
  BatchMoveResultSchema,
  BatchMoveReverseSchema,
  BatchMoveStatusSchema,
  IDEMPOTENCY_KEY_PATTERN,
} from '@crowi/api-contract';
import { z } from 'zod';

import type { ApiToolError } from '../dispatch';
import { errorResult, generateNonce, type McpToolResult, okResult, wrapUntrusted } from '../result';
import type { ToolDescriptor } from '../server';
import { GUIDELINES_DESCRIPTION_NOTE } from './guidelines';
import { requestFromIdempotencyKey } from './page';

const OperationIdField = z
  .string()
  .regex(/^[0-9a-fA-F]{24}$/)
  .describe('The operation id of a batch move you ran.');

const BatchMoveSchema = z
  .object({
    moves: z
      .array(BatchMoveEntrySchema)
      .describe(
        'The mapping table (1 to 100 entries). Each entry names exactly one of `page_id` or `from_path`, and `to_path`; `include_descendants` moves the folder, `create_redirect` leaves a redirect.',
      ),
    preview: z.boolean().optional().describe('When true, only preview the batch: nothing is changed, and the answer carries the previewToken.'),
    previewToken: z.string().optional().describe('The previewToken a preview returned. Required to execute.'),
    idempotencyKey: z
      .string()
      .regex(IDEMPOTENCY_KEY_PATTERN)
      .optional()
      .describe('Idempotency-Key of this batch. Send the same key with the same arguments to continue it. A new one is made up when omitted.'),
  })
  .strict();

const OperationSchema = z.object({ operationId: OperationIdField }).strict();

const keyOf = (args: Record<string, unknown>): string => (typeof args.idempotencyKey === 'string' ? args.idempotencyKey : '');

const fenced = (value: unknown): string => wrapUntrusted(JSON.stringify(value, null, 2), generateNonce());

const resumeGuidance = (key: string): string =>
  `To continue this same operation, call crowi_batch_move again with the same arguments and idempotencyKey "${key}".`;

const mapBatchMove = (body: unknown, args: Record<string, unknown>): McpToolResult => {
  const key = keyOf(args);
  if (args.preview === true) {
    const preview = BatchMovePreviewSchema.parse(body);
    const next = preview.canExecute
      ? `Before executing, save the moves, the previewToken and the idempotencyKey. Then call crowi_batch_move with the same moves, previewToken "${preview.previewToken}" and idempotencyKey "${key}".`
      : 'It cannot run yet: fix the conflicts and preview again.';
    return okResult(`Preview only, nothing was moved. canExecute: ${preview.canExecute}. ${next}\n${fenced(preview)}`, {
      preview,
      idempotencyKey: key,
      trust: 'untrusted',
    });
  }

  const pending = BatchMovePendingSchema.safeParse(body);
  if (pending.success) {
    const { operationId, retryAt } = pending.data;
    return okResult(
      `The batch was accepted but has NOT finished (operation ${operationId}). It is not a success. ${resumeGuidance(key)}${retryAt ? ` Wait until ${retryAt}.` : ''} Check it with crowi_batch_move_status.`,
      { outcome: 'pending', operationId, retryAt, idempotencyKey: key },
    );
  }

  const result = BatchMoveResultSchema.parse(body);
  return okResult(
    `Moved ${result.counts.moved} pages (operation ${result.operationId}, idempotencyKey "${key}"). To move them back, call crowi_batch_move_reverse with this operationId.\n${fenced(result.entries)}`,
    { ...result, idempotencyKey: key, trust: 'untrusted' },
  );
};

const REFUSED_CODES: Partial<Record<number, string>> = { 403: 'PAGE_NOT_GRANTED', 404: 'PAGE_NOT_FOUND' };

/**
 * Whether the route itself refused the batch for good: no operation of this key exists, or it ended as failed. Any
 * other 403 (a missing scope, say) is answered before the key is looked up, so an operation may still be waiting.
 */
const isFinalRefusal = (status: number, code: string): boolean =>
  status === 409 ? code !== 'AUTHORIZATION_OPERATION_IN_PROGRESS' : REFUSED_CODES[status] === code;

const guidanceAfterError = (status: number, code: string, key: string): string => {
  // The batch this key belongs to may still be unfinished, and only its own arguments continue it.
  if (code === 'IDEMPOTENCY_KEY_CONFLICT') {
    return 'This key belongs to a batch with other arguments. If that batch has not finished, continue it with this key and the moves and previewToken it was first sent with. For another batch, preview with no idempotencyKey.';
  }
  if (!isFinalRefusal(status, code)) return resumeGuidance(key);
  const reason = code === 'PREVIEW_STALE' ? 'The pages changed since the preview. ' : '';
  return `Sending the same call again gives the same answer. ${reason}Preview the moves again with preview: true and no idempotencyKey, and execute with the previewToken and idempotencyKey it returns.`;
};

/** A failed execute keeps the key it sent, so the same call can be sent again unless that cannot help. */
const mapBatchMoveError = (err: ApiToolError, args: Record<string, unknown>): McpToolResult => {
  const result = errorResult(err);
  if (args.preview === true) return result;
  const key = keyOf(args);
  const { code } = (result.structuredContent as { error: { code: string } }).error;
  const guidance = guidanceAfterError(err.status, code, key);
  return {
    ...result,
    content: [{ type: 'text', text: `${result.content[0].text}\nIdempotency-Key sent: "${key}". ${guidance}` }],
    structuredContent: { ...result.structuredContent, idempotencyKey: key },
  };
};

const mapBatchMoveStatus = (body: unknown): McpToolResult => {
  const status = BatchMoveStatusSchema.parse(body);
  const { operationId, state, counts, resumable, undoable, blocked } = status;
  const reverse = undoable ? ' Its moved pages can be returned with crowi_batch_move_reverse.' : '';
  let guidance: string;
  if (state !== 'pending') {
    guidance = state === 'succeeded' ? `It finished.${reverse}` : `It stopped and was closed before it finished.${reverse}`;
  } else if (resumable) {
    guidance =
      'It has not finished. This tool does not resume it: call crowi_batch_move again with the same arguments and the same idempotencyKey you executed it with.';
  } else {
    guidance = 'It cannot be resumed by sending the request again. Ask an administrator to repair it.';
  }
  return okResult(
    `Operation ${operationId}: ${state}${blocked ? ` (${blocked.code})` : ''}. Moved ${counts.moved} of ${counts.pages} pages. ${guidance}`,
    status,
  );
};

const mapBatchMoveReverse = (body: unknown): McpToolResult => {
  const reverse = BatchMoveReverseSchema.parse(body);
  const { operationId, state, moves, remaining, entries, notice } = reverse;
  const lines = [
    `Reverse table of operation ${operationId} (${state}): ${moves.length} row(s). Nothing was moved.`,
    "Pass `moves` to crowi_batch_move with preview: true, and show the user each entry's comesAlong, renamedInside, notReturned and whether it was left-out.",
    'If the page counts of that preview differ from pageCount, fetch this table again.',
  ];
  for (const entry of entries) {
    if (entry.pageCount > 500) lines.push(`Entry ${entry.index}: at least ${entry.pageCount} pages; its list may be cut off.`);
  }
  if (remaining > 0) {
    lines.push(`${remaining} more row(s) remain: after this table has been executed, call crowi_batch_move_reverse again with the same operationId.`);
  }
  lines.push(notice);
  return okResult(`${lines.join('\n')}\n${fenced({ moves, entries })}`, { ...reverse, trust: 'untrusted' });
};

export const batchMoveTools: ToolDescriptor[] = [
  {
    name: 'crowi_batch_move',
    description: `Move many pages at once by a mapping table. ${GUIDELINES_DESCRIPTION_NOTE} Call with preview: true first, then save the moves, previewToken and idempotencyKey it returns before executing with that previewToken and that explicit idempotencyKey: if the answer is lost, only the same arguments and key can continue the operation. Only moves that change nobody's access are accepted. A pending answer is not a success: call again with the same arguments and idempotencyKey.`,
    method: 'POST',
    path: '/pages/batch-moves',
    schema: BatchMoveSchema,
    kind: 'body',
    scope: 'pages:write',
    resultMapper: mapBatchMove,
    errorMapper: mapBatchMoveError,
    mapUnexpectedError: true,
    requestFrom: requestFromIdempotencyKey,
    routeFrom: (args) => (args.preview === true ? { method: 'POST', path: '/pages/batch-moves/preview', body: ['moves'] } : undefined),
    idempotencyKey: 'optional',
  },
  {
    name: 'crowi_batch_move_status',
    description:
      'Where a batch move you ran stands. It never resumes anything: a pending batch continues only when crowi_batch_move is called again with the same arguments and idempotencyKey.',
    method: 'GET',
    path: '/pages/batch-moves/{operationId}',
    schema: OperationSchema,
    kind: 'query',
    scope: 'pages:write',
    resultMapper: mapBatchMoveStatus,
  },
  {
    name: 'crowi_batch_move_reverse',
    description:
      'The mapping table that moves a finished batch you ran back where it came from. Read-only. Pass `moves` to crowi_batch_move with preview: true, show the user comesAlong, renamedInside, notReturned and the left-out entries, and fetch the table again when the preview page counts differ from pageCount. When `remaining` is 1 or more, execute this table first and then call this tool again with the same operationId.',
    method: 'GET',
    path: '/pages/batch-moves/{operationId}/reverse',
    schema: OperationSchema,
    kind: 'query',
    scope: 'pages:write',
    resultMapper: mapBatchMoveReverse,
  },
];
