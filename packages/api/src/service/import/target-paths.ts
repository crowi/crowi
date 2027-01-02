/**
 * Where every imported page goes. Candidates are placed as a whole (a parent graph, a directory trie for pages whose
 * parent is missing, or the import root) and siblings that clash are all renamed by the same rule, so the result does
 * not depend on the order of the records.
 */
import { decodePagePathFromUrl, pagePathToSafeHref } from '@crowi/api-contract';
import { type BundleRef, type BundleSource, canonicalJson, type Digest, type PageRecord, sha256Hex } from '@crowi/import-contract';
import type { ImportPlanTargetReader } from 'src/repository/import-plan-target-repository';
import { compareUtf8, groupBy, importIssue, importRecordDigest, sortByRef } from './plan-allocation';
import { type Contribution, IMPORT_PLAN_LIMITS, type IssueSubject, type PagePlan, type PlanIssue, type PlanRef } from './plan-types';

export type ImportPathCandidate = Pick<PageRecord, 'ref' | 'parent' | 'parentMissing' | 'pathCandidate' | 'pageKind'>;
export type ImportPathResult = Pick<PagePlan, 'ref' | 'parent' | 'path' | 'originalCandidate' | 'reason' | 'pageKind' | 'parentProjectionChanged'>;

export const IMPORT_ROOT_HELPER_BODY = '*This page contains imported pages.*\n';

const PATH_BYTES = 1024;
const SEGMENT_BYTES = 255;

type PathReader = Pick<ImportPlanTargetReader, 'isCreatablePath' | 'decodePath'>;
type Reason = PagePlan['reason'];

/** An ordinary page, a portal, or an ordinary and portal pair that shares one name. The ordinary one comes first. */
type Unit = { kind: 'unit'; ref: BundleRef<'page'>; members: ImportPathCandidate[]; portal?: ImportPathCandidate; container: Container };
/** A directory of parentless pages. It is a node of its own only while no portal claims it. */
type Dir = {
  kind: 'dir';
  parent: Dir | null;
  segment: string;
  children: Map<string, Dir>;
  claims: Unit[];
  listed: boolean;
  container: Container;
  end?: End;
};
type Root = { kind: 'root' };
type Ambiguous = { kind: 'ambiguous'; dir: Dir };
type Container = Root | Unit | Dir | Ambiguous;
type End = Root | Unit | Ambiguous;
type Named = Unit | Dir;

const ROOT: Root = { kind: 'root' };

const bytes = (value: string): number => Buffer.byteLength(value, 'utf8');
const nfcSegments = (segments: readonly string[]): string[] => segments.map((segment) => segment.normalize('NFC'));
const sameSegments = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((segment, i) => segment === b[i]);

function validSegment(base: string, segment: string, reader: PathReader): boolean {
  if (segment === '' || /^\.+$/.test(segment) || /[\p{Cc}\p{Cf}/\\%]/u.test(segment) || segment !== segment.trim()) return false;
  if (reader.decodePath(segment) !== segment || bytes(segment) > SEGMENT_BYTES) return false;
  const joined = `${base}/${segment}`;
  return reader.isCreatablePath(joined) && reader.isCreatablePath(`${joined}/`);
}

/** Why a finished path cannot be used, or null. */
function pathFailure(path: string, reader: PathReader): 'too-long' | 'invalid' | null {
  if (bytes(path) > PATH_BYTES) return 'too-long';
  if (path !== path.normalize('NFC') || !reader.isCreatablePath(path) || reader.decodePath(path) !== path) return 'invalid';
  try {
    return decodePagePathFromUrl(pagePathToSafeHref(path, null)) === path ? null : 'invalid';
  } catch {
    return 'invalid';
  }
}

export function validateImportPrefix(prefix: string, reader: PathReader): Contribution<string> {
  const segments = prefix.split('/').slice(1);
  let base = '';
  const valid =
    prefix.startsWith('/') &&
    prefix !== '/' &&
    !prefix.endsWith('/') &&
    prefix === prefix.normalize('NFC') &&
    bytes(prefix) <= PATH_BYTES &&
    segments.every((segment) => {
      const ok = validSegment(base, segment, reader);
      base = `${base}/${segment}`;
      return ok;
    }) &&
    reader.isCreatablePath(prefix) &&
    reader.isCreatablePath(`${prefix}/`);
  return valid ? { kind: 'complete', value: prefix } : { kind: 'issues', issues: [importIssue('prefix-invalid', { field: 'prefix' })], complete: true };
}

const pageSubject = (ref: PlanRef, path: string | null = null): IssueSubject => ({ kind: 'page', ref, path, title: null, name: null });

function pageIssue(
  code: 'mapping-invalid' | 'path-collision' | 'path-too-long',
  refs: readonly PlanRef[],
  extra: Partial<Pick<PlanIssue, 'field' | 'reason' | 'observed' | 'limit' | 'subjects'>> = {},
): PlanIssue {
  const sorted = [...refs].sort(compareUtf8);
  return importIssue(code, { refs: sorted, subjects: sorted.map((ref) => pageSubject(ref)), ...extra });
}

const failure = (issues: PlanIssue[], complete: boolean): Contribution<never> => ({
  kind: 'issues',
  issues: issues
    .map((issue) => ({ issue, key: JSON.stringify([issue.code, issue.field, issue.reason, issue.refs, issue.subjects.map((s) => s.ref)]) }))
    .sort((a, b) => compareUtf8(a.key, b.key))
    .map(({ issue }) => issue),
  complete,
});

/** The members of a cycle and everything that leads into one. */
function reachingCycle<T>(nodes: Iterable<T>, next: (node: T) => T | null): Set<T> {
  const state = new Map<T, 'open' | 'cycle' | 'clear'>();
  const cyclic = new Set<T>();
  for (const start of nodes) {
    const trail: T[] = [];
    let node: T | null = start;
    while (node !== null && !state.has(node)) {
      state.set(node, 'open');
      trail.push(node);
      node = next(node);
    }
    const seen = node === null ? 'clear' : state.get(node);
    const bad = seen === 'open' || seen === 'cycle';
    for (const visited of trail) {
      state.set(visited, bad ? 'cycle' : 'clear');
      if (bad) cyclic.add(visited);
    }
  }
  return cyclic;
}

/** What a page placed directly under `dir` sits in. */
function placement(trie: Dir, dir: Dir): Container {
  if (dir === trie) return ROOT;
  if (dir.claims.length === 1) return dir.claims[0];
  return dir.claims.length > 1 ? { kind: 'ambiguous', dir } : dir;
}

/** The first page or root met when following a directory chain upwards. */
function chainEnd(container: Container): End {
  const passed: Dir[] = [];
  let current = container;
  while (current.kind === 'dir' && !current.end) {
    passed.push(current);
    current = current.container;
  }
  const end = current.kind === 'dir' ? (current.end as End) : current;
  for (const dir of passed) dir.end = end;
  return end;
}

function walk(trie: Dir, segments: readonly string[]): Dir {
  let node = trie;
  for (const segment of segments) {
    let child = node.children.get(segment);
    if (!child) {
      child = { kind: 'dir', parent: node, segment, children: new Map(), claims: [], listed: false, container: ROOT };
      node.children.set(segment, child);
    }
    node = child;
  }
  return node;
}

function directoryKey(trie: Dir, dir: Dir): string[] {
  const key: string[] = [];
  for (let node: Dir | null = dir; node && node !== trie; node = node.parent) key.push(node.segment);
  return key.reverse();
}

export function deriveImportPaths(
  input: Readonly<{
    pages: readonly ImportPathCandidate[];
    source: BundleSource;
    sourceIdentityDigest: Digest;
    prefix: string;
    rootPage: BundleRef<'page'> | null;
    twins: readonly Readonly<{ ordinary: BundleRef<'page'>; portal: BundleRef<'page'> }>[];
    preservePath: boolean;
    zeroWork: boolean;
  }>,
  reader: PathReader,
): Contribution<readonly ImportPathResult[]> {
  const { prefix, rootPage, preservePath } = input;
  const pages = sortByRef(input.pages);
  const byRef = new Map(pages.map((page) => [page.ref, page]));

  const issues: PlanIssue[] = [];
  if (rootPage !== null) {
    const root = byRef.get(rootPage);
    if (!root || root.parent !== null || root.parentMissing) issues.push(pageIssue('mapping-invalid', [rootPage], { field: 'rootPage' }));
  }
  const uses = new Map<string, number>();
  for (const { ordinary, portal } of input.twins) {
    for (const ref of [ordinary, portal]) uses.set(ref, (uses.get(ref) ?? 0) + 1);
  }
  const badTwins = new Set<PlanRef>();
  for (const { ordinary, portal } of input.twins) {
    const a = byRef.get(ordinary);
    const b = byRef.get(portal);
    const ok =
      a?.pageKind === 'ordinary' &&
      b?.pageKind === 'portal' &&
      uses.get(ordinary) === 1 &&
      uses.get(portal) === 1 &&
      a.parent === b.parent &&
      a.parentMissing === b.parentMissing &&
      sameSegments(nfcSegments(a.pathCandidate), nfcSegments(b.pathCandidate));
    if (!ok) badTwins.add(ordinary).add(portal);
  }
  if (badTwins.size > 0) issues.push(pageIssue('mapping-invalid', [...badTwins], { field: 'twins' }));
  if (issues.length > 0) return failure(issues, false);

  const unitOf = new Map<PlanRef, Unit>();
  const units: Unit[] = [];
  const addUnit = (members: ImportPathCandidate[]) => {
    const unit: Unit = {
      kind: 'unit',
      ref: members[0].ref,
      members,
      portal: members.find((member) => member.pageKind === 'portal'),
      container: ROOT,
    };
    for (const member of members) unitOf.set(member.ref, unit);
    units.push(unit);
  };
  for (const { ordinary, portal } of input.twins) addUnit([byRef.get(ordinary) as ImportPathCandidate, byRef.get(portal) as ImportPathCandidate]);
  for (const page of pages) if (!unitOf.has(page.ref)) addUnit([page]);

  const rootUnit = rootPage === null ? undefined : unitOf.get(rootPage);
  const rootRefs = new Set<PlanRef>(rootUnit?.members.map((member) => member.ref));
  const placed = units.filter((unit) => unit !== rootUnit);
  const rootCandidate = rootPage === null ? [] : nfcSegments((byRef.get(rootPage) as ImportPathCandidate).pathCandidate);
  const rootPrefixed = (segments: readonly string[]): boolean => rootCandidate.every((segment, i) => segment === segments[i]);
  const candidateOf = new Map(pages.map((page) => [page.ref, nfcSegments(page.pathCandidate)]));
  const nfcOf = (page: ImportPathCandidate): string[] => candidateOf.get(page.ref) as string[];

  // A shared root directory is dropped only when every direct child of the root carries it.
  let strip = 0;
  if (rootUnit) {
    const outside = pages.filter((page) => !rootRefs.has(page.ref));
    const direct = outside.filter((page) => page.parent !== null && rootRefs.has(page.parent));
    const emptied = outside.some((page) => nfcOf(page).length === rootCandidate.length && rootPrefixed(nfcOf(page)));
    if (direct.length > 0 && !emptied && direct.every((page) => rootPrefixed(nfcOf(page)))) strip = rootCandidate.length;
  }
  const stripped = (page: ImportPathCandidate): string[] => {
    const segments = nfcOf(page);
    return strip > 0 && rootPrefixed(segments) ? segments.slice(strip) : segments;
  };

  const trie: Dir = { kind: 'dir', parent: null, segment: '', children: new Map(), claims: [], listed: false, container: ROOT };
  if (preservePath) {
    for (const unit of placed) if (unit.portal) walk(trie, stripped(unit.portal)).claims.push(unit);
  }
  const dirs: Dir[] = [];
  const byDirectory = new Set<Unit>();
  for (const unit of placed) {
    const page = unit.members[0];
    if (preservePath && page.parentMissing) {
      byDirectory.add(unit);
      const dir = walk(trie, stripped(unit.portal ?? page).slice(0, -1));
      unit.container = placement(trie, dir);
      for (let node: Dir = dir; node !== trie && node.claims.length === 0 && !node.listed; node = node.parent as Dir) {
        node.listed = true;
        node.container = placement(trie, node.parent as Dir);
        dirs.push(node);
      }
    } else if (!page.parentMissing && page.parent !== null && !rootRefs.has(page.parent)) {
      const parent = unitOf.get(page.parent);
      if (!parent) throw new Error('import page refers to an unknown parent');
      unit.container = parent;
    }
  }

  const graphCycle = reachingCycle<Unit>(placed, (unit) => (!byDirectory.has(unit) && unit.container.kind === 'unit' ? unit.container : null));
  if (graphCycle.size > 0) {
    const refs = [...graphCycle].flatMap((unit) => unit.members.map((member) => member.ref));
    return failure([pageIssue('mapping-invalid', refs, { field: 'twins' })], false);
  }

  const children = groupBy(
    [...placed, ...dirs].filter((node) => node.container.kind !== 'ambiguous'),
    (node) => node.container as Root | Named,
  );

  const results = new Map<PlanRef, ImportPathResult>();
  const reached = new Set<Unit>();

  const checkPath = (ref: PlanRef, path: string): boolean => {
    const why = pathFailure(path, reader);
    if (why === 'too-long') {
      issues.push(pageIssue('path-too-long', [ref], { observed: bytes(path), limit: PATH_BYTES, subjects: [pageSubject(ref, path)] }));
    } else if (why === 'invalid') {
      issues.push(pageIssue('path-collision', [ref], { reason: 'invalid-path', subjects: [pageSubject(ref, path)] }));
    }
    return why === null;
  };

  const emit = (page: ImportPathCandidate, path: string, reason: Reason): boolean => {
    const ok = checkPath(page.ref, path);
    results.set(page.ref, {
      ref: page.ref,
      parent: null,
      path,
      originalCandidate: { segments: page.pathCandidate },
      reason,
      pageKind: page.pageKind,
      parentProjectionChanged: false,
    });
    return ok;
  };

  const spelled = (base: string, page: ImportPathCandidate) => (page.pageKind === 'portal' ? `${base}/` : base);

  if (rootUnit) {
    reached.add(rootUnit);
    for (const member of rootUnit.members) emit(member, spelled(prefix, member), 'root');
  }

  const fallbackFor = (node: Named): string =>
    `import-${(
      node.kind === 'unit'
        ? importRecordDigest(input.source, node.ref)
        : sha256Hex(
            canonicalJson(
              ['crowi.import.directory.v1', input.sourceIdentityDigest, directoryKey(trie, node)],
              IMPORT_PLAN_LIMITS.planBytes,
              IMPORT_PLAN_LIMITS.planJsonNodes,
            ),
          )
    ).slice(0, 16)}`;

  const nameSiblings = (base: string, siblings: readonly Named[]) => {
    const entries = siblings.map((node) => {
      const value = node.kind === 'dir' ? node.segment : (nfcOf(node.members[0]).at(-1) as string);
      return { node, value, invalid: !validSegment(base, value, reader), fallback: null as string | null };
    });
    const byValue = groupBy(entries, (entry) => entry.value);
    const queue = entries.filter((entry) => entry.invalid || (byValue.get(entry.value)?.length ?? 0) > 1);
    for (const entry of queue) entry.fallback = fallbackFor(entry.node);
    // A retained name equal to a fallback falls back too, until none is left.
    for (let head = 0; head < queue.length; head++) {
      for (const clash of byValue.get(queue[head].fallback as string) ?? []) {
        if (clash.fallback !== null) continue;
        clash.fallback = fallbackFor(clash.node);
        queue.push(clash);
      }
    }
    return groupBy(entries, (entry) => entry.fallback ?? entry.value);
  };

  const queue: { node: Root | Named; base: string }[] = [{ node: ROOT, base: prefix }];
  for (let head = 0; head < queue.length; head++) {
    const { node, base } = queue[head];
    const siblings = children.get(node);
    if (!siblings) continue;
    for (const [name, group] of nameSiblings(base, siblings)) {
      if (group.length > 1) {
        const refs = group.flatMap((entry) => {
          if (entry.node.kind !== 'unit') return [];
          reached.add(entry.node);
          return entry.node.members.map((member) => member.ref);
        });
        issues.push(pageIssue('path-collision', refs, { reason: 'duplicate-name' }));
        continue;
      }
      const [entry] = group;
      const next = `${base}/${name}`;
      if (entry.node.kind === 'dir') {
        queue.push({ node: entry.node, base: next });
        continue;
      }
      reached.add(entry.node);
      let ok = true;
      for (const member of entry.node.members) {
        const raw = member.pathCandidate.at(-1) as string;
        const reason: Reason = entry.invalid ? 'invalid' : entry.fallback !== null ? 'collision' : raw === raw.normalize('NFC') ? 'retained' : 'normalized';
        ok = emit(member, spelled(next, member), reason) && ok;
      }
      if (ok) queue.push({ node: entry.node, base: next });
    }
  }

  if (rootPage === null && !input.zeroWork) {
    const path = `${prefix}/`;
    checkPath('helper/root', path);
    results.set('helper/root', {
      ref: 'helper/root',
      parent: null,
      path,
      originalCandidate: { segments: [] },
      reason: 'helper',
      pageKind: 'portal',
      parentProjectionChanged: false,
    });
  }

  for (const [path, owners] of groupBy(results.values(), (result) => result.path)) {
    if (owners.length === 1) continue;
    const refs = owners.map((result) => result.ref).sort(compareUtf8);
    issues.push(pageIssue('path-collision', refs, { reason: 'duplicate-path', subjects: refs.map((ref) => pageSubject(ref, path)) }));
  }

  const ambiguous = new Map<Dir, PlanRef[]>();
  for (const unit of byDirectory) {
    const end = chainEnd(unit.container);
    if (end.kind !== 'ambiguous') continue;
    const refs = ambiguous.get(end.dir) ?? [];
    refs.push(...unit.members.map((member) => member.ref));
    ambiguous.set(end.dir, refs);
  }
  for (const [dir, refs] of ambiguous) {
    const portals = sortByRef(dir.claims.map((claim) => claim.portal as ImportPathCandidate));
    issues.push(
      pageIssue('path-collision', refs, {
        field: 'preserve-path',
        reason: 'ambiguous-directory',
        subjects: portals.map((portal) => pageSubject(portal.ref, results.get(portal.ref)?.path ?? null)),
      }),
    );
  }

  const nodeCycle = reachingCycle<Named>(placed, (node) => (node.container.kind === 'unit' || node.container.kind === 'dir' ? node.container : null));
  const cycleRefs = [...nodeCycle].flatMap((node) => (node.kind === 'unit' ? node.members.map((member) => member.ref) : []));
  if (cycleRefs.length > 0) issues.push(pageIssue('path-collision', cycleRefs, { field: 'preserve-path', reason: 'directory-cycle' }));

  if (issues.length > 0)
    return failure(
      issues,
      placed.every((unit) => reached.has(unit)),
    );

  const rootRef: PlanRef = rootPage ?? 'helper/root';
  const parentOf = (page: ImportPathCandidate): { parent: PlanRef | null; changed: boolean } => {
    if (rootRefs.has(page.ref)) return { parent: null, changed: false };
    if (preservePath && page.parentMissing) {
      const end = chainEnd((unitOf.get(page.ref) as Unit).container);
      return { parent: end.kind === 'unit' ? (end.portal as ImportPathCandidate).ref : rootRef, changed: false };
    }
    const parent = page.parentMissing ? null : page.parent;
    const head = nfcOf(page).slice(0, -1);
    if (parent === null) return { parent: rootRef, changed: head.length > 0 };
    if (rootRefs.has(parent)) return { parent, changed: head.length > 0 && !sameSegments(head, rootCandidate) };
    return { parent, changed: !sameSegments(head, nfcOf(byRef.get(parent) as ImportPathCandidate)) };
  };
  for (const page of pages) {
    const { parent, changed } = parentOf(page);
    const result = results.get(page.ref) as ImportPathResult;
    results.set(page.ref, { ...result, parent, parentProjectionChanged: changed });
  }
  return { kind: 'complete', value: sortByRef([...results.values()]) };
}
