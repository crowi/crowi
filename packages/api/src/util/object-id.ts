/**
 * Strict 24-character lowercase hex check for a Mongo ObjectId.
 * `Types.ObjectId.isValid()` accepts 12-byte buffers and other formats; we
 * only accept the canonical hex string used in URLs and request bodies.
 * Kept import-free so layers that must not reach Mongoose can still use it.
 */
export const isValidObjectId = (id: string | undefined | null): id is string => typeof id === 'string' && /^[0-9a-f]{24}$/.test(id);
