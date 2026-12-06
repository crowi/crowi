/** One binding as an editor holds it: every field a plain string, as the API reads and takes it. */
export type BindingRow = { principalType: string; principalId: string; level: string };

const isEveryoneOf = (everyoneRoleId: string) => (row: BindingRow) => row.principalType === 'role' && row.principalId === everyoneRoleId;

/**
 * The bindings as rows with everyone first, each a copy. A policy that leaves everyone out shows it at `missingLevel`:
 * the root always binds everyone, so it is shown at `read` and saving puts it back; a Page policy may leave it out,
 * which it shows as `none`.
 */
export const withEveryoneFirst = (bindings: readonly BindingRow[], everyoneRoleId: string, missingLevel: string): BindingRow[] => {
  const isEveryone = isEveryoneOf(everyoneRoleId);
  const everyone = bindings.find(isEveryone) ?? { principalType: 'role', principalId: everyoneRoleId, level: missingLevel };
  return [{ ...everyone }, ...bindings.filter((row) => !isEveryone(row)).map((row) => ({ ...row }))];
};

/** The ids of the users the bindings name, in order. */
export const userIdsOf = (bindings: readonly BindingRow[]): string[] => bindings.filter((row) => row.principalType === 'user').map((row) => row.principalId);

/** The offered choices, plus the stored value when it is not one of them, so opening a row never silently changes it. */
export const withCurrent = (choices: readonly string[], current: string): readonly string[] =>
  current === '' || choices.includes(current) ? choices : [...choices, current];
