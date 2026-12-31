/**
 * The command names of the pointer operations. This module imports nothing: the modules that use them import one
 * another in a ring and some read a name while still being evaluated.
 */
export const POINTER_OPERATION_COMMANDS = ['pages.access.policy.put', 'pages.access.policy.delete'] as const;

export const USER_HOME_COMMAND = 'pages.access.user-home';
