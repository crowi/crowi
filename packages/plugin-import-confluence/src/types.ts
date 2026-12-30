import type { BundleRef, ImportDiagnostic, WrittenLink } from '@crowi/import-contract';

/** The page whose body is converted. */
export interface PageSource {
  id: string;
  spaceKey: string;
  revision: BundleRef<'revision'>;
}

/** A current page within the selection. */
export interface PageTarget {
  id: string;
  spaceKey: string;
  title: string;
}

export interface AttachmentTarget {
  id: string;
  pageId: string;
  version: number;
  filename: string;
  sizeBytes: number;
  /** Set when the attachment is not imported; references to it are replaced by a notice. */
  unpublished?: 'oversized' | 'unavailable';
}

export interface ConvertedBody {
  body: string;
  /** The destinations written into `body`, in order. */
  written: readonly WrittenLink[];
  personIds: readonly string[];
  diagnostics: readonly ImportDiagnostic[];
  /** One entry for every element and macro of the storage that was read. */
  conversions: readonly Conversion[];
  /** How many URLs carrying credentials were removed. */
  removedCredentialUrls: number;
}

export interface Conversion {
  category: 'element' | 'macro';
  kind: string;
  result: 'converted' | 'substituted' | 'unsupported';
}
