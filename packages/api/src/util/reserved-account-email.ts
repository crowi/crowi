import { IMPORT_EMAIL_DOMAIN, isReservedImportEmail } from 'src/util/response-fields';

/**
 * Addresses no person can own: imported accounts are given one until an administrator sets the person's real address.
 * No mail can be delivered to them, so every place that registers, changes to, or mails an address refuses them.
 */
export { IMPORT_EMAIL_DOMAIN, isReservedImportEmail };

export const importPlaceholderEmail = (userId: string): string => `imported-${userId}@${IMPORT_EMAIL_DOMAIN}`;

export const isReservedAccountEmail = (value: string | null | undefined): boolean => isReservedImportEmail(value);

/** The same rule as a stored-value filter, for a conditional update that must not touch a reserved address. */
export const RESERVED_ACCOUNT_EMAIL_PATTERN = /@(?:[^@]*\.)?import\.invalid\.*\s*$/i;

export const RESERVED_ACCOUNT_EMAIL_MESSAGE = 'This email address is reserved';
