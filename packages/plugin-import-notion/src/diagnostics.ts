import { type ImportDiagnostic, type SourceDiagnosticInput, sourceDiagnostic } from '@crowi/import-contract';

export function notionDiagnostic(input: SourceDiagnosticInput): ImportDiagnostic {
  return sourceDiagnostic('notion', input);
}
