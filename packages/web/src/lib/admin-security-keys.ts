/** Query keys of the admin security state, apart from the hooks so that both directions of admin hooks can invalidate them. */
export const adminSecurityKeys = {
  all: ['admin', 'security'] as const,
  twoFactorRequirement: ['admin', 'security', 'two-factor-requirement'] as const,
  passwordSignIn: ['admin', 'security', 'password-sign-in'] as const,
};
