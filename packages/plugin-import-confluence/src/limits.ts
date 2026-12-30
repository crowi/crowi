/**
 * Nodes (elements, attributes, text and CDATA events, comments) one storage tree may hold. A body is at most 8 MiB and
 * one tree is one page; a tree of 262,141 nodes (tables with `local-id`) retains about 37 MiB.
 */
export const STORAGE_MAX_NODES = 262_144;

/** Cells (rows times columns, spans and synthesized header included) of all tables of one page. */
export const STORAGE_MAX_CELLS = 65_536;
