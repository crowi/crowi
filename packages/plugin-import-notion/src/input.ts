/** Checks of the official response shapes. Every failure carries a fixed code and no input value. */
import { type ImportSourceFailureCode, ImportSourceFailureError } from '@crowi/import-contract';

import { NumberLiteral } from './types';

export const invalidResponse = (): ImportSourceFailureError => new ImportSourceFailureError('import.source.invalid_response');

/** A conversion failure with the place it happened at, so that only that place has to be replaced. */
export class LocatedSourceFailure extends ImportSourceFailureError {
  constructor(
    code: ImportSourceFailureCode,
    /** A block id, or `<page or data source id>/<property id>`, or a row id for a row title. */
    readonly location: string,
    /** The row whose value failed, when the place names a column of a table. */
    readonly row: string | null = null,
  ) {
    super(code);
  }
}

export function locateFailure(error: unknown, location: string, row: string | null = null): unknown {
  return error instanceof ImportSourceFailureError && !(error instanceof LocatedSourceFailure) ? new LocatedSourceFailure(error.code, location, row) : error;
}

export function asObject(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw invalidResponse();
  return value as Record<string, unknown>;
}

export function asArray(value: unknown): readonly unknown[] {
  if (!Array.isArray(value)) throw invalidResponse();
  return value;
}

/** An array the API may leave out. */
export const optionalArray = (value: unknown): readonly unknown[] => (value === undefined || value === null ? [] : asArray(value));

export function asString(value: unknown): string {
  if (typeof value !== 'string') throw invalidResponse();
  return value;
}

export const optionalString = (value: unknown): string | null => (value === undefined || value === null ? null : asString(value));

export function asBoolean(value: unknown): boolean {
  if (typeof value !== 'boolean') throw invalidResponse();
  return value;
}

/** A flag the API may leave out. */
export const optionalBoolean = (value: unknown): boolean => (value === undefined ? false : asBoolean(value));

/** The lowercase hyphenated form of a UUID written with or without hyphens. */
export function asUuid(value: unknown): string {
  const text = asString(value);
  if (!/^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.test(text)) throw invalidResponse();
  const hex = text.replace(/-/g, '').toLowerCase();
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** The spelling of a `NotionNumber`. */
export function numberText(value: unknown): string {
  if (value instanceof NumberLiteral) {
    const text = asString(value.text);
    if (!/^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(text)) throw invalidResponse();
    return text;
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) throw invalidResponse();
  return String(value);
}

/** A `NotionNumber` that counts something. */
export function asCount(value: unknown): number {
  const count = Number(numberText(value));
  if (!Number.isInteger(count) || count < 0 || count > 999_999_999) throw invalidResponse();
  return count;
}
