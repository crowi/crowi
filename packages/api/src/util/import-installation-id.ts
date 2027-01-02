import { isLowercaseObjectIdHex } from 'src/models/page-access-canonical';

export type ImportInstallationIdErrorCode = 'import-installation-id-invalid' | 'import-installation-id-conflict' | 'import-installation-id-unavailable';

/** Carries only its code: the stored row and the driver error must not reach logs or the migration record. */
export class ImportInstallationIdError extends Error {
  readonly code: ImportInstallationIdErrorCode;

  constructor(code: ImportInstallationIdErrorCode) {
    super(code);
    this.name = 'ImportInstallationIdError';
    this.code = code;
  }
}

/** Which `configs` row holds the installation id. */
export const INSTALLATION_ID_ROW = Object.freeze({ ns: 'import', key: 'installationId' });

/** The one judgement of the `import` / `installationId` Config rows: none is `null`, anything but one well formed row throws. */
export function parseInstallationIdRows(rows: readonly { value?: unknown }[]): string | null {
  if (rows.length === 0) return null;
  const value = rows.length === 1 ? rows[0].value : undefined;
  if (typeof value === 'string') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      parsed = undefined;
    }
    if (typeof parsed === 'string' && isLowercaseObjectIdHex(parsed)) return parsed;
  }
  throw new ImportInstallationIdError('import-installation-id-invalid');
}
