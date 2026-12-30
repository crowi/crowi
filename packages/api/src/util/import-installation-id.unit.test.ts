import { ImportInstallationIdError, parseInstallationIdRows } from './import-installation-id';

const ID = '0123456789abcdef01234567';
const row = (value: unknown) => ({ value });

describe('parseInstallationIdRows', () => {
  it('reads no row as null and one well formed row as its id', () => {
    expect(parseInstallationIdRows([])).toBeNull();
    expect(parseInstallationIdRows([row(JSON.stringify(ID))])).toBe(ID);
  });

  it.each([
    ['two rows', [row(JSON.stringify(ID)), row(JSON.stringify(ID))]],
    ['a missing value', [{}]],
    ['a number value', [row(1)]],
    ['an object value', [row({ id: ID })]],
    ['text that is not JSON', [row(ID)]],
    ['a JSON number', [row('123')]],
    ['23 characters', [row(JSON.stringify(ID.slice(1)))]],
    ['25 characters', [row(JSON.stringify(`${ID}0`))]],
    ['uppercase hex', [row(JSON.stringify(ID.toUpperCase()))]],
    ['an encrypted value', [row(`enc:v1:${ID}`)]],
  ])('rejects %s with an error that carries only its code', (_label, rows) => {
    let error: unknown;
    try {
      parseInstallationIdRows(rows);
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(ImportInstallationIdError);
    expect(error).toMatchObject({ code: 'import-installation-id-invalid', message: 'import-installation-id-invalid' });
    expect((error as Error).cause).toBeUndefined();
  });
});
