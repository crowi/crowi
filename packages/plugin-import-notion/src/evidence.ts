/** What each destination of a body points at, from the native ids this package wrote into it. */
import {
  type BodyDestination,
  type BundleRef,
  encodeBundleRef,
  type LinkEvidence,
  type LinkedBody,
  type LinkSourceRef,
  linkBodyDestinations,
  type RevisionRecord,
} from '@crowi/import-contract';

import type { EntityKey, EntityKind, NotionTarget, WrittenLink } from './types';

export interface ReferenceContext {
  targets: ReadonlyMap<EntityKey, NotionTarget>;
  attachments: ReadonlySet<BundleRef<'attachment'>>;
  /** Whether this package wrote the destination; a `notion:` URL anything else wrote gets no candidate. */
  isGenerated(destination: BodyDestination): boolean;
}

export type { LinkedBody } from '@crowi/import-contract';

const NOTION_HOSTS = new Set(['www.notion.so', 'notion.so', 'app.notion.com']);
const ENTITY_KINDS: readonly EntityKind[] = ['page', 'database', 'data_source'];
const ID_AT_END = /(?:^|-)([0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

const source = (...candidates: LinkSourceRef[]): LinkEvidence => ({ type: 'source', candidates });

const withoutFragment = (url: string): string => url.split('#', 1)[0];

function notionEvidence(address: string, context: ReferenceContext): LinkEvidence {
  const match = /^notion:(page|database|data-source|user|attachment)\/([^/?#]+)$/.exec(address);
  if (!match) return source();
  const [, kind, id] = match;
  if (kind === 'user') return source(encodeBundleRef('person', id));
  if (kind === 'attachment') {
    const ref = `attachment/${id}` as BundleRef<'attachment'>;
    return context.attachments.has(ref) ? source(ref) : source();
  }
  const target = context.targets.get(`${kind === 'data-source' ? 'data_source' : (kind as EntityKind)}:${id}`);
  return target ? source(target.ref) : source();
}

/** The id a URL of Notion's own site ends with, as a hyphenated UUID. */
function notionId(url: URL): string | null {
  const segment = url.pathname.split('/').filter(Boolean).pop() ?? '';
  const hex = ID_AT_END.exec(segment)?.[1].replace(/-/g, '').toLowerCase();
  return hex ? `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}` : null;
}

type FindByUrl = (url: string) => NotionTarget | undefined;

function evidenceFor(destination: BodyDestination, context: ReferenceContext, findByUrl: FindByUrl): LinkEvidence {
  const { address } = destination;
  if (/^notion:/i.test(address)) return context.isGenerated(destination) ? notionEvidence(address, context) : source();

  const web = /^https?:\/\//i.test(address);
  if (web && URL.canParse(address)) {
    const url = new URL(address);
    const id = NOTION_HOSTS.has(url.hostname) ? notionId(url) : null;
    if (id) {
      for (const kind of ENTITY_KINDS) {
        const target = context.targets.get(`${kind}:${id}`);
        if (target) return source(target.ref);
      }
      return source();
    }
  }
  const target = findByUrl(withoutFragment(address));
  if (target) return source(target.ref);
  return web || /^(?:mailto|tel):/i.test(address) ? { type: 'external' } : source();
}

/** The targets by their URL without fragment; the first one listed wins. */
function urlIndex(targets: ReferenceContext['targets']): FindByUrl {
  const byUrl = new Map<string, NotionTarget>();
  for (const target of targets.values()) {
    const url = target.url === undefined ? undefined : withoutFragment(target.url);
    if (url !== undefined && !byUrl.has(url)) byUrl.set(url, target);
  }
  return (url) => byUrl.get(url);
}

export function resolveNotionEvidence(destination: BodyDestination, context: ReferenceContext): LinkEvidence {
  return evidenceFor(destination, context, urlIndex(context.targets));
}

export function linkBody(revision: RevisionRecord, written: readonly WrittenLink[] | null, context: ReferenceContext): LinkedBody {
  const findByUrl = urlIndex(context.targets);
  return linkBodyDestinations(revision, written, (destination) => evidenceFor(destination, context, findByUrl));
}
