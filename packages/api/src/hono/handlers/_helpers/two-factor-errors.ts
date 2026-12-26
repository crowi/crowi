/** Shared by the two-factor handler, its IP limit and every path that can issue a challenge. */

/** One body for every way a second factor can fail, so nothing about the challenge or account leaks. */
export const TWO_FACTOR_INVALID_BODY = {
  error: { code: 'TWO_FACTOR_INVALID' as const, message: 'The verification code was not accepted' as const },
};

export const AUTH_REQUEST_REJECTED_BODY = {
  error: { code: 'AUTH_REQUEST_REJECTED' as const, message: 'The request was rejected' as const },
};
