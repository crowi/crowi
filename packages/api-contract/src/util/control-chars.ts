import type { z } from '@hono/zod-openapi';

/** Any C0 (including tab / LF / CR), DEL or C1 character. Not global, so `test` carries no state between calls. */
export const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/;

/** A string made only of characters that are not control characters. */
export const CONTROL_CHARACTER_FREE = /^[^\u0000-\u001f\u007f-\u009f]*$/;

export function hasControlCharacter(value: string): boolean {
  return CONTROL_CHARACTERS.test(value);
}

/**
 * Reject control characters in a string schema. Checks run in the order they are declared, so apply this before `.trim()`
 * to keep leading and trailing tabs or newlines from being silently removed.
 */
export function withoutControlCharacters<T extends z.ZodString>(schema: T): T {
  return schema.regex(CONTROL_CHARACTER_FREE, 'must not contain control characters');
}
