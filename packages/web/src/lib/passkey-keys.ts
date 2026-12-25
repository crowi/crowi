/** Kept apart from `use-passkeys.ts`: every signed-in page needs the keys, few need the passkey code. */
export const passkeyKeys = {
  all: ['passkeys'] as const,
  capability: () => ['passkeys', 'capability'] as const,
  statuses: () => ['passkeys', 'status'] as const,
  status: (ownerId: string) => ['passkeys', 'status', ownerId] as const,
};
