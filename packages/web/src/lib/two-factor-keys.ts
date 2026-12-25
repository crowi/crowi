/** Query keys of the two-factor state, apart from the hooks so that code every screen loads does not pull them in. */
export const twoFactorKeys = {
  all: ['two-factor'] as const,
  status: () => [...twoFactorKeys.all, 'status'] as const,
};
