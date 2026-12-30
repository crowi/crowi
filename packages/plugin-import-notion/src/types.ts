import { type BundleRef, type ImportDiagnostic, type ImportLimits, NumberLiteral } from '@crowi/import-contract';

export type EntityKind = 'page' | 'database' | 'data_source';

/** `<kind>:<lowercase hyphenated UUID>` */
export type EntityKey = `${EntityKind}:${string}`;

export { NumberLiteral };

export type NotionNumber = number | NumberLiteral;

export type NotionBlock = {
  id: string;
  type: string;
  has_children?: boolean;
  created_by?: { id: string };
  last_edited_time?: string;
  [payload: string]: unknown;
};

export type BlockNode = { kind: 'block'; block: NotionBlock; children: readonly BlockNode[] } | { kind: 'unreadable'; id: string };

export interface NotionTarget {
  ref: BundleRef<'page'>;
  title: string;
  url?: string;
}

export interface HostedFilePolicy {
  isHostedFileUrl(url: string): boolean;
  filenameFromUrl(url: string): string | null;
}

export interface ConvertContext {
  limits: ImportLimits;
  page: BundleRef<'page'>;
  revision: BundleRef<'revision'>;
  targets: ReadonlyMap<EntityKey, NotionTarget>;
  /** User id to display name. */
  people: ReadonlyMap<string, string>;
  hostedFiles: HostedFilePolicy;
  /** Attachment ref to byte size, for the files that are too large to import. */
  oversized: ReadonlyMap<BundleRef<'attachment'>, number>;
}

export interface FileSlot {
  ref: BundleRef<'attachment'>;
  ownerPage: BundleRef<'page'>;
  blockId: string | null;
  propertyId: string | null;
  slot: number;
  kind: 'image' | 'file' | 'video' | 'pdf' | 'audio' | 'embed' | 'property';
  filename: string;
  authorId: string | null;
  metadataDigest: string;
}

/** A destination this package wrote, as the parser reads its address. */
export interface WrittenLink {
  address: string;
}

export interface ConvertedMarkdown {
  body: string;
  /** In the order they appear in `body`. */
  written: readonly WrittenLink[];
  files: readonly FileSlot[];
  personIds: readonly string[];
  diagnostics: readonly ImportDiagnostic[];
}
