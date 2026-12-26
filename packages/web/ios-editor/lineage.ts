import * as Y from 'yjs';

export type LineageVerdict = 'same' | 'diverged' | 'unknown';

/** The clock of every client the document has heard of; `ownClient` leaves out what was typed here. */
export function serverClocks(doc: Y.Doc, ownClient?: number): Map<number, number> {
  const clocks = Y.decodeStateVector(Y.encodeStateVector(doc));
  if (ownClient !== undefined) clocks.delete(ownClient);
  return clocks;
}

/**
 * Whether the server still holds the history this document grew from. A server that rebuilt the page from its stored
 * body starts a new history, and merging an old document into it would duplicate the whole text. A document that has
 * heard of nobody else (an empty body plus only local typing) may only join a server that is empty or already holds
 * this client's typing.
 */
export function lineageSurvives(known: Map<number, number>, server: Map<number, number>, ownClient: number): boolean {
  if (known.size === 0) return server.size === 0 || server.has(ownClient);
  return [...known].every(([client, clock]) => (server.get(client) ?? 0) >= clock);
}
