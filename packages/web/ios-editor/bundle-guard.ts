/**
 * Modules that must never end up in the iOS editor script: the web editor's network-backed assembly, the API client,
 * React and the contract package (whose runtime code pulls in zod).
 */
const FORBIDDEN: readonly RegExp[] = [
  /src\/components\/editor\/build-extensions/,
  /src\/lib\/api-client/,
  /node_modules\/react(-dom)?\//,
  /(packages\/api-contract|node_modules\/@crowi\/api-contract)\//,
];

export function findForbiddenModules(moduleIds: Iterable<string>): string[] {
  return [...moduleIds].filter((id) => FORBIDDEN.some((pattern) => pattern.test(id)));
}
