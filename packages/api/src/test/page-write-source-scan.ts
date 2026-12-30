/**
 * Source scanner behind the Page write / Revision read completeness gates
 * (`service/page-access/page-write-registry.test.ts`). It runs only under test — never at runtime
 * or boot — and builds a TypeScript program over the first-party source roots, walks every call
 * expression with the type checker, and reports each place that writes the Page collection or
 * reads Revisions. The typed registry (`page-write-registry.ts`) must match what it finds, in both
 * directions, so a new writer or reader cannot land without being classified.
 *
 * A receiver is resolved by declaration identity, not by structural type: a `Model<any>` or an
 * `any` is never taken for a Page on its own. A write whose receiver cannot be resolved to a Page
 * or positively to something else is reported as unresolved, which fails the gate.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as ts from 'typescript';
import {
  PINNED_PAGE_FIELDS,
  type PageWriteReceiverKind,
  type PageRelationWriteRouteSite,
  type PageWriteSite,
  type PageWriteSiteKind,
  type RevisionAccessKind,
  type RevisionReadSite,
} from 'src/service/page-access/page-write-registry';

export interface DiscoveredPageSite {
  /** `file#symbol:operation` (terminal), `file#symbol` (handout / access path) or the literal site key (site-writer). */
  key: string;
  kind: PageWriteSiteKind;
  /** Repo-relative, forward slashes. */
  file: string;
  symbol: string;
  receiverKind: PageWriteReceiverKind | null;
  operation: string;
  /** Operators used by a literal update (`$set`, `$unset`, ...), when the update object is a literal; otherwise null. */
  operators: readonly string[] | null;
  /** Field names named by a literal update's operators; null when the update is not a literal. */
  fields: readonly string[] | null;
}

export interface UnresolvedWrite {
  code: 'unresolved-page-write' | 'unresolved-native-write';
  file: string;
  symbol: string;
  operation: string;
}

export interface PageWriteScanResult {
  discovered: DiscoveredPageSite[];
  unresolved: UnresolvedWrite[];
  /** Writes issued through a `SanctionedPageWriter` method: classified as their acquired site, never extra. */
  siteWriterWrites: Array<{ file: string; symbol: string; operation: string }>;
  /** Calls to `registerRawPageModel` outside the one place allowed to make them. */
  registerRawPageModelCalls: Array<{ file: string; symbol: string; afterModelCompile: boolean }>;
}

export interface DiscoveredRevisionSite {
  key: string;
  kind: RevisionAccessKind;
  file: string;
  symbol: string;
  operation: string;
}

export interface RevisionReadScanResult {
  discovered: DiscoveredRevisionSite[];
  unresolved: Array<{ code: 'unresolved-revision-read'; file: string; symbol: string; operation: string }>;
}

const toPosix = (p: string) => p.split(path.sep).join('/');

/** Source roots the gates cover: the api, the collab library, the plugin SDK and every first-party plugin. */
export function listSourceRoots(repoRoot: string): string[] {
  const packagesDir = path.join(repoRoot, 'packages');
  const roots = ['api', 'collab', 'plugin-api'].map((name) => `packages/${name}/src`);
  if (fs.existsSync(packagesDir)) {
    for (const entry of fs.readdirSync(packagesDir).sort()) {
      if (entry.startsWith('plugin-') && entry !== 'plugin-api') roots.push(`packages/${entry}/src`);
    }
  }
  return roots.filter((root) => fs.existsSync(path.join(repoRoot, root)));
}

const EXCLUDED_SEGMENTS = new Set(['node_modules', 'dist', '__tests__']);

function isExcludedSource(relative: string): boolean {
  const parts = relative.split('/');
  if (parts.some((part) => EXCLUDED_SEGMENTS.has(part))) return true;
  // `packages/api/src/test/**` is test support, not first-party production code.
  if (relative.startsWith('packages/api/src/test/')) return true;
  return /\.(test|test-d|smoke\.test)\.tsx?$/.test(relative) || relative.endsWith('.d.ts');
}

export function listScanFiles(repoRoot: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const relative = toPosix(path.relative(repoRoot, full));
      if (entry.isDirectory()) {
        if (EXCLUDED_SEGMENTS.has(entry.name)) continue;
        walk(full);
      } else if (/\.tsx?$/.test(entry.name) && !isExcludedSource(relative)) {
        out.push(full);
      }
    }
  };
  for (const root of listSourceRoots(repoRoot)) walk(path.join(repoRoot, root));
  return out.sort();
}

/** The real repository: every root file in one program, compiled with the api's own options. */
export function createRepoProgram(repoRoot: string): ts.Program {
  const configPath = path.join(repoRoot, 'packages/api/tsconfig.json');
  const raw = ts.readConfigFile(configPath, ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(raw.config, ts.sys, path.dirname(configPath));
  const options: ts.CompilerOptions = {
    ...parsed.options,
    noEmit: true,
    composite: false,
    incremental: false,
    declaration: false,
    declarationMap: false,
    sourceMap: false,
    skipLibCheck: true,
    rootDir: undefined,
    outDir: undefined,
    tsBuildInfoFile: undefined,
  };
  return ts.createProgram({ rootNames: listScanFiles(repoRoot), options });
}

/** A small in-memory repository for the gate's own regression fixtures. `files` are keyed by repo-relative path. */
export function createFixtureProgram(files: Readonly<Record<string, string>>, repoRoot = '/virtual-repo'): ts.Program {
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.CommonJS,
    moduleResolution: ts.ModuleResolutionKind.Node10,
    strict: false,
    noEmit: true,
    skipLibCheck: true,
    noResolve: false,
    types: [],
    lib: ['lib.es2022.d.ts'],
    baseUrl: `${repoRoot}/packages/api`,
    paths: { 'src/*': ['src/*'] },
  };
  const absolute = new Map<string, string>();
  for (const [relative, text] of Object.entries(files)) absolute.set(path.posix.join(repoRoot, relative), text);
  const virtualDirectories = new Set<string>();
  for (const file of absolute.keys()) {
    for (let dir = path.posix.dirname(file); dir !== '/' && dir !== '.' && !virtualDirectories.has(dir); dir = path.posix.dirname(dir))
      virtualDirectories.add(dir);
  }
  const host = ts.createCompilerHost(options, true);
  const realDirectoryExists = host.directoryExists?.bind(host);
  host.directoryExists = (directory) => virtualDirectories.has(directory) || (realDirectoryExists?.(directory) ?? false);
  const realFileExists = host.fileExists.bind(host);
  const realReadFile = host.readFile.bind(host);
  const realGetSourceFile = host.getSourceFile.bind(host);
  host.fileExists = (fileName) => absolute.has(fileName) || realFileExists(fileName);
  host.readFile = (fileName) => absolute.get(fileName) ?? realReadFile(fileName);
  host.getSourceFile = (fileName, languageVersion, onError, shouldCreate) => {
    const text = absolute.get(fileName);
    if (text !== undefined) return ts.createSourceFile(fileName, text, languageVersion, true);
    return realGetSourceFile(fileName, languageVersion, onError, shouldCreate);
  };
  return ts.createProgram({ rootNames: [...absolute.keys()], options, host });
}

// ---------------------------------------------------------------------------------------------
// Shared machinery
// ---------------------------------------------------------------------------------------------

const REVISION_REPOSITORY_ADAPTER_FILES: ReadonlySet<string> = new Set([
  'packages/api/src/repository/mongoose/revision-repository.ts',
  'packages/api/src/repository/mongoose/backlink-repository.ts',
]);

type ReceiverClass = 'page-model' | 'page-document' | 'page-native' | 'revision-model' | 'revision-native' | 'site-writer' | 'other' | 'unresolved';

const PAGE_MODEL_WRITES = new Set([
  'create',
  'insertMany',
  'updateOne',
  'updateMany',
  'findOneAndUpdate',
  'findByIdAndUpdate',
  'deleteOne',
  'deleteMany',
  'replaceOne',
  'findOneAndReplace',
  'findOneAndDelete',
  'findByIdAndDelete',
  'bulkWrite',
  'bulkSave',
  // The site writer's batch: listed here so that its calls are recorded like its other writes.
  'bulkUpdateOne',
]);
const NATIVE_WRITES = new Set([
  'insertOne',
  'insertMany',
  'updateOne',
  'updateMany',
  'replaceOne',
  'deleteOne',
  'deleteMany',
  'findOneAndUpdate',
  'findOneAndReplace',
  'findOneAndDelete',
  'bulkWrite',
]);
const DOCUMENT_WRITES = new Set(['save', 'updateOne', 'deleteOne', 'replaceOne', '$set', 'overwrite']);
/**
 * Write methods a Query has and a document does not. A read static (`find`, `findOne`, `findById`, `where`)
 * is classified as the document its awaited result is, so a write chained onto the un-awaited query
 * (`Page.find({}).updateMany(...)`) reaches the same receiver class and must be caught here.
 */
const QUERY_ONLY_WRITES = new Set(['updateMany', 'deleteMany', 'findOneAndUpdate', 'findOneAndReplace', 'findOneAndDelete', 'findOneAndRemove']);
const DOCUMENT_OR_QUERY_WRITES = new Set([...DOCUMENT_WRITES, ...QUERY_ONLY_WRITES]);
const DOCUMENT_PRODUCERS = new Set(['findById', 'findOne', 'find', 'create', 'hydrate', 'where']);
/** Methods that return the same query (or the awaited document), so a chain through them keeps the receiver class. */
const QUERY_CHAIN_METHODS = new Set([
  'exec',
  'lean',
  'select',
  'populate',
  'read',
  'sort',
  'limit',
  'skip',
  'session',
  'where',
  'hint',
  'comment',
  'maxTimeMS',
  'collation',
  'allowDiskUse',
  'batchSize',
  'setOptions',
  'clone',
  'orFail',
  'or',
  'and',
  'nor',
  'in',
  'nin',
  'equals',
  'gt',
  'gte',
  'lt',
  'lte',
  'ne',
  'exists',
  'regex',
  'slice',
  'projection',
  'find',
  'findOne',
  'countDocuments',
  'distinct',
]);
const REVISION_READS = new Set([
  'find',
  'findOne',
  'findById',
  'aggregate',
  'countDocuments',
  'estimatedDocumentCount',
  'distinct',
  'cursor',
  'exists',
  'findOneAndUpdate',
]);
const NATIVE_REVISION_READS = new Set(['find', 'findOne', 'aggregate', 'countDocuments', 'estimatedDocumentCount', 'distinct']);
const REVISION_PATHS = new Set(['revision', 'currentRevision', 'latestRevision', 'revisions']);

const stripWrappers = (node: ts.Node): ts.Node => {
  let current = node;
  for (;;) {
    if (
      ts.isParenthesizedExpression(current) ||
      ts.isAsExpression(current) ||
      ts.isNonNullExpression(current) ||
      ts.isTypeAssertionExpression(current) ||
      ts.isSatisfiesExpression(current)
    ) {
      current = current.expression;
    } else if (ts.isAwaitExpression(current)) {
      current = current.expression;
    } else {
      return current;
    }
  }
};

const stringLiteralValue = (node: ts.Node | undefined): string | null => {
  if (!node) return null;
  const inner = stripWrappers(node);
  return ts.isStringLiteralLike(inner) ? inner.text : null;
};

function isPropertyLike(node: ts.Node): node is ts.PropertyAccessExpression | ts.ElementAccessExpression {
  return ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node);
}

function propertyName(node: ts.PropertyAccessExpression | ts.ElementAccessExpression): string | null {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  return stringLiteralValue(node.argumentExpression);
}

export class Scanner {
  readonly checker: ts.TypeChecker;
  readonly files: ts.SourceFile[];
  private readonly repoRoot: string;
  private callSitesBySymbol: Map<ts.Symbol, ts.CallExpression[]> | null = null;
  private readonly pageDocumentSymbol: ts.Symbol | null;
  private readonly revisionDocumentSymbol: ts.Symbol | null;
  private readonly revisionModelSymbol: ts.Symbol | null;
  private readonly collabPageDecl: ts.Declaration | null;
  private readonly collabRevisionDecl: ts.Declaration | null;
  private readonly collabOtherDecls = new Set<ts.Declaration>();
  private readonly sanctionedWriterMethods = new Set<ts.Symbol>();

  constructor(
    readonly program: ts.Program,
    repoRoot: string,
  ) {
    this.checker = program.getTypeChecker();
    this.repoRoot = repoRoot;
    this.files = program.getSourceFiles().filter((file) => {
      const relative = this.relative(file.fileName);
      return !relative.startsWith('..') && !file.isDeclarationFile && this.inRoots(relative) && !isExcludedSource(relative);
    });
    this.pageDocumentSymbol = this.findDeclared('packages/api/src/models/page.ts', 'PageDocument');
    this.revisionDocumentSymbol = this.findDeclared('packages/api/src/models/revision.ts', 'RevisionDocument');
    this.revisionModelSymbol = this.findDeclared('packages/api/src/models/revision.ts', 'RevisionModel');
    const collabModels = this.findDeclared('packages/collab/src/models.ts', 'CollabModels');
    this.collabPageDecl = collabModels?.members?.get('Page' as ts.__String)?.declarations?.[0] ?? null;
    this.collabRevisionDecl = collabModels?.members?.get('Revision' as ts.__String)?.declarations?.[0] ?? null;
    collabModels?.members?.forEach((member) => {
      for (const decl of member.declarations ?? []) {
        if (decl !== this.collabPageDecl && decl !== this.collabRevisionDecl) this.collabOtherDecls.add(decl);
      }
    });
    const writer = this.findDeclared('packages/api/src/models/page-write-site.ts', 'SanctionedPageWriter');
    for (const name of ['updateOne', 'findOneAndUpdate', 'bulkUpdateOne', 'deleteOne']) {
      const member = writer?.members?.get(name as ts.__String);
      if (member) this.sanctionedWriterMethods.add(member);
    }
  }

  /** A member of the collab model bag, judged by declaration so a `Pick<CollabModels, ...>` view resolves the same. */
  private collabMember(symbol: ts.Symbol | undefined): ReceiverClass | null {
    for (const decl of symbol?.declarations ?? []) {
      if (decl === this.collabPageDecl) return 'page-model';
      if (decl === this.collabRevisionDecl) return 'revision-model';
      if (this.collabOtherDecls.has(decl)) return 'other';
    }
    return null;
  }

  private inRoots(relative: string): boolean {
    return /^packages\/(api|collab|plugin-[^/]+)\/src\//.test(relative);
  }

  relative(fileName: string): string {
    return toPosix(path.relative(this.repoRoot, fileName));
  }

  private findDeclared(relativeFile: string, name: string): ts.Symbol | null {
    const source = this.program.getSourceFile(path.join(this.repoRoot, relativeFile));
    if (!source) return null;
    let found: ts.Symbol | null = null;
    const visit = (node: ts.Node) => {
      if (found) return;
      if ((ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isClassDeclaration(node)) && node.name?.text === name) {
        found = this.checker.getSymbolAtLocation(node.name) ?? null;
        return;
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    return found;
  }

  // ---------------------------------------------------------------------------------------------
  // Naming
  // ---------------------------------------------------------------------------------------------

  functionLikeName(node: ts.Node): string | null {
    if (ts.isFunctionDeclaration(node)) return node.name?.text ?? null;
    if (ts.isMethodDeclaration(node) || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)) {
      const name = ts.isIdentifier(node.name) || ts.isStringLiteralLike(node.name) ? node.name.text : null;
      if (name && ts.isClassLike(node.parent) && node.parent.name) return `${node.parent.name.text}.${name}`;
      return name;
    }
    if (ts.isFunctionExpression(node) && node.name) return node.name.text;
    if (ts.isFunctionExpression(node) || ts.isArrowFunction(node)) {
      const parent = node.parent;
      if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) return parent.name.text;
      if (ts.isPropertyAssignment(parent) && (ts.isIdentifier(parent.name) || ts.isStringLiteralLike(parent.name))) return parent.name.text;
      if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken && isPropertyLike(parent.left)) {
        return propertyName(parent.left);
      }
    }
    return null;
  }

  /** The chain of enclosing named functions, outermost first, trimmed to the last two. */
  symbolAt(node: ts.Node): string {
    const names: string[] = [];
    for (let current: ts.Node | undefined = node.parent; current; current = current.parent) {
      const name = this.functionLikeName(current);
      if (name) names.unshift(name);
    }
    if (names.length === 0) return '<module>';
    return names.slice(-2).join('.');
  }

  // ---------------------------------------------------------------------------------------------
  // Receiver resolution
  // ---------------------------------------------------------------------------------------------

  private aliased(symbol: ts.Symbol | undefined): ts.Symbol | undefined {
    if (symbol && symbol.flags & ts.SymbolFlags.Alias) {
      try {
        return this.checker.getAliasedSymbol(symbol);
      } catch {
        return symbol;
      }
    }
    return symbol;
  }

  private buildCallSites(): Map<ts.Symbol, ts.CallExpression[]> {
    if (this.callSitesBySymbol) return this.callSitesBySymbol;
    const map = new Map<ts.Symbol, ts.CallExpression[]>();
    for (const file of this.files) {
      const visit = (node: ts.Node) => {
        if (ts.isCallExpression(node)) {
          const callee = stripWrappers(node.expression);
          if (ts.isIdentifier(callee) || ts.isPropertyAccessExpression(callee)) {
            const symbol = this.aliased(this.checker.getSymbolAtLocation(ts.isIdentifier(callee) ? callee : callee.name));
            if (symbol) {
              const list = map.get(symbol) ?? [];
              list.push(node);
              map.set(symbol, list);
            }
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(file);
    }
    this.callSitesBySymbol = map;
    return map;
  }

  isModelLookup(call: ts.CallExpression): string | 'dynamic' | null {
    const callee = stripWrappers(call.expression);
    if (isPropertyLike(callee) && propertyName(callee) === 'model') {
      const arg = stringLiteralValue(call.arguments[0]);
      return arg ?? 'dynamic';
    }
    return null;
  }

  private isMongooseModelCall(call: ts.CallExpression): string | null {
    // `model<PageDocument, PageModel>('Page', pageSchema)` from mongoose's own `model` function.
    const callee = stripWrappers(call.expression);
    if (!ts.isIdentifier(callee) || callee.text !== 'model') return null;
    return stringLiteralValue(call.arguments[0]);
  }

  private nativeCollectionName(call: ts.CallExpression, seen: Set<ts.Node>): { names: string[] | null } | null {
    const callee = stripWrappers(call.expression);
    if (!isPropertyLike(callee) || propertyName(callee) !== 'collection') return null;
    const arg = call.arguments[0];
    if (!arg) return { names: null };
    const literal = stringLiteralValue(arg);
    if (literal !== null) return { names: [literal] };
    return { names: this.resolveStringSet(arg, seen) };
  }

  /** A finite set of strings an expression can take, from literals and top-level readonly literal tables. */
  resolveStringSet(node: ts.Node, seen: Set<ts.Node> = new Set()): string[] | null {
    const inner = stripWrappers(node);
    if (seen.has(inner)) return null;
    seen.add(inner);
    const literal = stringLiteralValue(inner);
    if (literal !== null) return [literal];
    if (ts.isConditionalExpression(inner)) {
      const a = this.resolveStringSet(inner.whenTrue, seen);
      const b = this.resolveStringSet(inner.whenFalse, seen);
      return a && b ? [...a, ...b] : null;
    }
    if (!ts.isIdentifier(inner)) return null;
    const symbol = this.aliased(this.checker.getSymbolAtLocation(inner));
    const decl = symbol?.declarations?.[0];
    if (!decl) return null;
    if (ts.isVariableDeclaration(decl) && decl.initializer && ts.isIdentifier(decl.name)) return this.resolveStringSet(decl.initializer, seen);
    if (ts.isBindingElement(decl)) return this.resolveBindingStrings(decl, seen);
    return null;
  }

  private rowsOfIterable(node: ts.Node, seen: Set<ts.Node>): ts.Expression[] | null {
    const inner = stripWrappers(node);
    if (ts.isArrayLiteralExpression(inner)) return [...inner.elements];
    if (ts.isIdentifier(inner)) {
      const decl = this.aliased(this.checker.getSymbolAtLocation(inner))?.declarations?.[0];
      if (decl && ts.isVariableDeclaration(decl) && decl.initializer && !seen.has(decl.initializer)) {
        seen.add(decl.initializer);
        return this.rowsOfIterable(decl.initializer, seen);
      }
    }
    return null;
  }

  private resolveBindingStrings(element: ts.BindingElement, seen: Set<ts.Node>): string[] | null {
    const pattern = element.parent;
    const declaration = pattern.parent;
    if (!ts.isVariableDeclaration(declaration)) return null;
    const list = declaration.parent;
    const loop = ts.isVariableDeclarationList(list) ? list.parent : null;
    if (!loop || !ts.isForOfStatement(loop)) return null;
    const rows = this.rowsOfIterable(loop.expression, seen);
    if (!rows) return null;
    const key =
      element.propertyName && ts.isIdentifier(element.propertyName) ? element.propertyName.text : ts.isIdentifier(element.name) ? element.name.text : null;
    if (!key) return null;
    const out: string[] = [];
    for (const row of rows) {
      const obj = stripWrappers(row);
      if (!ts.isObjectLiteralExpression(obj)) return null;
      const prop = obj.properties.find((p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === key);
      const value = prop ? stringLiteralValue(prop.initializer) : null;
      if (value === null) return null;
      out.push(value);
    }
    return out;
  }

  /** For a table-expanded native receiver: the `field` values of the rows whose collection is `pages`. */
  pagesRowsOfBinding(node: ts.Node): ts.ObjectLiteralExpression[] | null {
    const inner = stripWrappers(node);
    const localCall = ts.isIdentifier(inner) ? this.variableInitializer(inner) : inner;
    if (!localCall || !ts.isCallExpression(localCall)) return null;
    const arg = localCall.arguments[0];
    if (!arg) return null;
    const argInner = stripWrappers(arg);
    if (!ts.isIdentifier(argInner)) return null;
    const decl = this.aliased(this.checker.getSymbolAtLocation(argInner))?.declarations?.[0];
    if (!decl || !ts.isBindingElement(decl)) return null;
    const pattern = decl.parent;
    const declaration = pattern.parent;
    if (!ts.isVariableDeclaration(declaration)) return null;
    const list = declaration.parent;
    const loop = ts.isVariableDeclarationList(list) ? list.parent : null;
    if (!loop || !ts.isForOfStatement(loop)) return null;
    const rows = this.rowsOfIterable(loop.expression, new Set());
    if (!rows) return null;
    const keyName = decl.propertyName && ts.isIdentifier(decl.propertyName) ? decl.propertyName.text : ts.isIdentifier(decl.name) ? decl.name.text : null;
    if (!keyName) return null;
    const out: ts.ObjectLiteralExpression[] = [];
    for (const row of rows) {
      const obj = stripWrappers(row);
      if (!ts.isObjectLiteralExpression(obj)) return null;
      const prop = obj.properties.find((p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === keyName);
      if (prop && stringLiteralValue(prop.initializer) === 'pages') out.push(obj);
    }
    return out;
  }

  private variableInitializer(identifier: ts.Identifier): ts.Expression | null {
    const decl = this.aliased(this.checker.getSymbolAtLocation(identifier))?.declarations?.[0];
    if (decl && ts.isVariableDeclaration(decl) && decl.initializer) return stripWrappers(decl.initializer) as ts.Expression;
    return null;
  }

  private typeSymbolOf(node: ts.Node): ts.Symbol | undefined {
    try {
      const type = this.checker.getNonNullableType(this.checker.getTypeAtLocation(node));
      return type.getSymbol() ?? type.aliasSymbol;
    } catch {
      return undefined;
    }
  }

  private enclosingSchemaMember(node: ts.Node): 'methods' | 'statics' | null {
    for (let current: ts.Node | undefined = node.parent; current; current = current.parent) {
      if (ts.isFunctionExpression(current) || ts.isArrowFunction(current)) {
        const parent = current.parent;
        if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(parent.left)) {
          const holder = parent.left.expression;
          if (ts.isPropertyAccessExpression(holder) && (holder.name.text === 'methods' || holder.name.text === 'statics')) {
            const schema = holder.expression;
            if (ts.isIdentifier(schema) && schema.text === 'pageSchema') return holder.name.text as 'methods' | 'statics';
          }
        }
      }
    }
    return null;
  }

  /**
   * Whether a Page model receiver is the raw Model rather than the boundary view: `this` inside a Page schema static or
   * method (the view applies the static to the raw Model), the site writers' raw slot (`resolveRawPageModel`), or a
   * variable whose every value is one of these or mongoose's own `model('Page', schema)`. Every other Page model receiver (`crowi.model('Page')`, `ctx.model('Page')`, a value bound
   * from one, a `PageModel` argument) is the view.
   */
  isRawPageModel(node: ts.Node, seen: Set<ts.Node> = new Set()): boolean {
    const inner = stripWrappers(node);
    if (seen.has(inner)) return false;
    seen.add(inner);
    if (inner.kind === ts.SyntaxKind.ThisKeyword) return this.enclosingSchemaMember(inner) !== null;
    if (ts.isCallExpression(inner)) {
      const callee = stripWrappers(inner.expression);
      if (ts.isIdentifier(callee) && callee.text === 'resolveRawPageModel') return true;
      return this.isMongooseModelCall(inner) === 'Page';
    }
    if (ts.isIdentifier(inner)) {
      const values = this.variableValues(inner);
      return values !== null && values.every((value) => this.isRawPageModel(value, seen));
    }
    return false;
  }

  /** Classify what a receiver expression is. `seen` guards alias cycles. */
  classify(node: ts.Node, seen: Set<ts.Node> = new Set()): ReceiverClass {
    const inner = stripWrappers(node);
    if (seen.has(inner)) return 'unresolved';
    seen.add(inner);

    // A write through a sanctioned writer method is its own class: it is the acquired site's write.
    if (isPropertyLike(inner)) {
      const symbol = this.aliased(this.checker.getSymbolAtLocation(ts.isPropertyAccessExpression(inner) ? inner.name : inner));
      const collab = this.collabMember(symbol);
      if (collab) return collab;
      const name = propertyName(inner);
      if (name === 'collection') {
        // `Page.collection` / `Revision.collection`: the native handle of a model.
        const base = this.classify(inner.expression, seen);
        if (base === 'page-model') return 'page-native';
        if (base === 'revision-model') return 'revision-native';
        if (base === 'other') return 'other';
      }
      // A property of something we cannot see through (e.g. `this.models.X`) is not resolved here.
      const typeSym = this.typeSymbolOf(inner);
      if (typeSym && this.pageDocumentSymbol && typeSym === this.pageDocumentSymbol) return 'page-document';
      if (typeSym && this.revisionDocumentSymbol && typeSym === this.revisionDocumentSymbol) return 'other';
      return this.classifyByType(inner);
    }

    if (ts.isNewExpression(inner)) {
      // `new Page(...)` is a Page document; `new Bookmark(...)` is somebody else's.
      const constructed = this.classify(inner.expression, new Set(seen));
      if (constructed === 'page-model') return 'page-document';
      if (constructed === 'other') return 'other';
      return 'unresolved';
    }

    if (ts.isCallExpression(inner)) {
      const lookup = this.isModelLookup(inner);
      if (lookup !== null) {
        if (lookup === 'Page') return 'page-model';
        if (lookup === 'Revision') return 'revision-model';
        if (lookup === 'dynamic') return 'unresolved';
        return 'other';
      }
      const mongooseModel = this.isMongooseModelCall(inner);
      if (mongooseModel === 'Page') return 'page-model';
      if (mongooseModel === 'Revision') return 'revision-model';
      if (mongooseModel !== null) return 'other';
      const native = this.nativeCollectionName(inner, new Set());
      if (native) {
        if (native.names === null) return 'unresolved';
        if (native.names.includes('pages')) return 'page-native';
        if (native.names.includes('revisions')) return 'revision-native';
        return 'other';
      }
      // `await Page.findById(...)` and friends produce a Page document.
      const callee = stripWrappers(inner.expression);
      // Whatever a Revision model call returns is Revision-derived, never a Page.
      if (isPropertyLike(callee) && this.classify(callee.expression, new Set(seen)) === 'revision-model') return 'other';
      if (isPropertyLike(callee) && DOCUMENT_PRODUCERS.has(propertyName(callee) ?? '')) {
        // `Page.find(...).populate(...)` chains: walk down to the model.
        const base = this.classify(callee.expression, new Set(seen));
        if (base === 'page-model') return 'page-document';
      }
      if (isPropertyLike(callee) && propertyName(callee) !== null && QUERY_CHAIN_METHODS.has(propertyName(callee) as string)) {
        const base = this.classify(callee.expression, new Set(seen));
        if (base === 'page-document') return 'page-document';
      }
      return this.classifyByType(inner);
    }

    if (inner.kind === ts.SyntaxKind.ThisKeyword) {
      const member = this.enclosingSchemaMember(inner);
      if (member === 'methods') return 'page-document';
      if (member === 'statics') return 'page-model';
      return this.classifyByType(inner);
    }

    if (ts.isIdentifier(inner)) {
      // In `{ Page }` the name is both the key and the value: the value is the variable.
      const symbol = this.aliased(
        ts.isShorthandPropertyAssignment(inner.parent) && inner.parent.name === inner
          ? this.checker.getShorthandAssignmentValueSymbol(inner.parent)
          : this.checker.getSymbolAtLocation(inner),
      );
      const decl = symbol?.declarations?.[0];
      if (!decl) return this.classifyByType(inner);
      if (ts.isVariableDeclaration(decl)) {
        const values: ts.Node[] = [];
        if (decl.initializer) values.push(decl.initializer);
        values.push(...this.assignmentsTo(symbol));
        if (values.length > 0) {
          let result: ReceiverClass | null = null;
          for (const value of values) {
            const one = this.classify(value, new Set(seen));
            if (one === 'unresolved') {
              result = null;
              break;
            }
            if (result !== null && result !== one) {
              result = null;
              break;
            }
            result = one;
          }
          if (result !== null) return result;
        }
        return this.classifyByType(inner);
      }
      if (ts.isBindingElement(decl)) {
        return this.classifyBinding(decl, seen, inner);
      }
      if (ts.isParameter(decl)) {
        if (this.isRevisionRepositoryAdapterModelParameter(decl, inner)) return 'revision-model';
        const typed = this.classifyByType(inner);
        if (typed === 'page-document' || typed === 'other') return typed;
        return this.classifyParameter(decl, seen, inner);
      }
      return this.classifyByType(inner);
    }

    return this.classifyByType(inner);
  }

  /**
   * The revision-list adapter declares its model parameters as `RevisionModel`, which `classifyByType` cannot tell
   * from any other concrete model type. Scoped to that one file by declaration so no other typed parameter changes class.
   */
  private isRevisionRepositoryAdapterModelParameter(decl: ts.ParameterDeclaration, node: ts.Node): boolean {
    if (!this.revisionModelSymbol) return false;
    if (!REVISION_REPOSITORY_ADAPTER_FILES.has(this.relative(decl.getSourceFile().fileName))) return false;
    const nonNull = this.checker.getNonNullableType(this.checker.getTypeAtLocation(node));
    const symbol = nonNull.aliasSymbol ?? nonNull.getSymbol();
    return symbol === this.revisionModelSymbol;
  }

  private assignmentsBySymbol: Map<ts.Symbol, ts.Node[]> | null = null;

  /** The right-hand sides of every `x = value` assignment to a variable. */
  private assignmentsTo(symbol: ts.Symbol | undefined): ts.Node[] {
    if (!symbol) return [];
    if (!this.assignmentsBySymbol) {
      const map = new Map<ts.Symbol, ts.Node[]>();
      for (const file of this.files) {
        const visit = (node: ts.Node) => {
          if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(node.left)) {
            const target = this.aliased(this.checker.getSymbolAtLocation(node.left));
            if (target) {
              const list = map.get(target) ?? [];
              list.push(node.right);
              map.set(target, list);
            }
          }
          ts.forEachChild(node, visit);
        };
        visit(file);
      }
      this.assignmentsBySymbol = map;
    }
    return this.assignmentsBySymbol.get(symbol) ?? [];
  }

  /** Every call of a function, found by declaration symbol; a schema static/method is found by its property name. */
  private callSitesOf(fn: ts.Node): ts.CallExpression[] | null {
    let symbol: ts.Symbol | undefined;
    if ((ts.isFunctionDeclaration(fn) || ts.isMethodDeclaration(fn)) && fn.name) {
      symbol = this.checker.getSymbolAtLocation(fn.name);
    } else if ((ts.isFunctionExpression(fn) || ts.isArrowFunction(fn)) && ts.isVariableDeclaration(fn.parent) && ts.isIdentifier(fn.parent.name)) {
      symbol = this.checker.getSymbolAtLocation(fn.parent.name);
    } else if ((ts.isFunctionExpression(fn) || ts.isArrowFunction(fn)) && ts.isBinaryExpression(fn.parent) && isPropertyLike(fn.parent.left)) {
      const name = propertyName(fn.parent.left);
      if (!name) return null;
      const out: ts.CallExpression[] = [];
      for (const list of this.callSitesByName().get(name) ?? []) out.push(list);
      return out;
    }
    symbol = this.aliased(symbol);
    if (!symbol) return null;
    return this.buildCallSites().get(symbol) ?? [];
  }

  private callsByName: Map<string, ts.CallExpression[]> | null = null;

  private callSitesByName(): Map<string, ts.CallExpression[]> {
    if (this.callsByName) return this.callsByName;
    const map = new Map<string, ts.CallExpression[]>();
    for (const file of this.files) {
      const visit = (node: ts.Node) => {
        if (ts.isCallExpression(node)) {
          const callee = stripWrappers(node.expression);
          if (isPropertyLike(callee)) {
            const name = propertyName(callee);
            if (name) {
              const list = map.get(name) ?? [];
              list.push(node);
              map.set(name, list);
            }
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(file);
    }
    this.callsByName = map;
    return map;
  }

  /** Classify what every call site hands to one parameter; all of them must agree on a Page (or on something else). */
  private classifyArguments(fn: ts.Node, pick: (call: ts.CallExpression) => ts.Node | null, seen: Set<ts.Node>): ReceiverClass | null {
    const calls = this.callSitesOf(fn);
    if (calls === null || calls.length === 0) return null;
    let result: ReceiverClass | null = null;
    for (const call of calls) {
      const arg = pick(call);
      if (!arg) return 'unresolved';
      const argClass = this.classify(arg, new Set(seen));
      if (argClass === 'unresolved') return 'unresolved';
      if (result !== null && result !== argClass) return 'unresolved';
      result = argClass;
    }
    return result;
  }

  private classifyBinding(element: ts.BindingElement, seen: Set<ts.Node>, at: ts.Node): ReceiverClass {
    const pattern = element.parent;
    const declaration = pattern.parent;
    const propName =
      element.propertyName && ts.isIdentifier(element.propertyName) ? element.propertyName.text : ts.isIdentifier(element.name) ? element.name.text : null;

    // `const { Page } = opts.models` → the property's declaration decides it.
    if (ts.isVariableDeclaration(declaration) && declaration.initializer && ts.isObjectBindingPattern(pattern) && propName) {
      const init = stripWrappers(declaration.initializer);
      if (ts.isPropertyAccessExpression(init) || ts.isIdentifier(init)) {
        const type = this.checker.getTypeAtLocation(init);
        const collab = this.collabMember(type.getProperty(propName));
        if (collab) return collab;
      }
      // `const { Page } = args` where `args` is a parameter: what each caller puts under that key.
      if (ts.isIdentifier(init)) {
        const paramDecl = this.aliased(this.checker.getSymbolAtLocation(init))?.declarations?.[0];
        if (paramDecl && ts.isParameter(paramDecl)) return this.classifyObjectParameter(paramDecl, propName, seen) ?? this.classifyByType(at);
      }
    }
    // `function f({ Page }: Args)`: the binding is in the parameter itself.
    if (ts.isParameter(declaration) && ts.isObjectBindingPattern(pattern) && propName) {
      return this.classifyObjectParameter(declaration, propName, seen) ?? this.classifyByType(at);
    }
    return this.classifyByType(at);
  }

  private classifyObjectParameter(param: ts.ParameterDeclaration, key: string, seen: Set<ts.Node>): ReceiverClass | null {
    const fn = param.parent;
    if (!ts.isFunctionLike(fn)) return null;
    const index = fn.parameters.indexOf(param);
    return this.classifyArguments(
      fn,
      (call) => {
        const arg = call.arguments[index];
        if (!arg) return null;
        const object = stripWrappers(arg);
        if (!ts.isObjectLiteralExpression(object)) return null;
        for (const prop of object.properties) {
          if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === key) return prop.name;
          if (ts.isPropertyAssignment(prop) && (ts.isIdentifier(prop.name) || ts.isStringLiteralLike(prop.name)) && prop.name.text === key)
            return prop.initializer;
        }
        return null;
      },
      seen,
    );
  }

  private classifyParameter(param: ts.ParameterDeclaration, seen: Set<ts.Node>, at: ts.Node): ReceiverClass {
    const fn = param.parent;
    if (!ts.isFunctionLike(fn)) return this.classifyByType(at);
    const index = fn.parameters.indexOf(param);
    const viaCalls = this.classifyArguments(fn, (call) => call.arguments[index] ?? null, seen);
    return viaCalls ?? this.classifyByType(at);
  }

  /**
   * Last resort: what the declared type says. `any`, `unknown` and a model handle parameterised by
   * `any` (`Model<any>`, `PageModelLike`) stay unresolved: being typed as a model says nothing about
   * WHICH model. A handle parameterised by a concrete document type, or any type that is not a model
   * handle at all, is positively something else — except the Page ones.
   */
  private classifyByType(node: ts.Node): ReceiverClass {
    const type = this.checker.getTypeAtLocation(node);
    if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return 'unresolved';
    const nonNull = this.checker.getNonNullableType(type);
    if (nonNull.aliasSymbol && /ModelLike$/.test(nonNull.aliasSymbol.name)) return 'unresolved';
    const symbol = nonNull.getSymbol() ?? nonNull.aliasSymbol;
    if (!symbol) return 'other';
    if (this.pageDocumentSymbol && symbol === this.pageDocumentSymbol) return 'page-document';
    if (symbol.name === 'SanctionedPageWriter') return 'site-writer';
    if (symbol.name === 'PageModel') return 'page-model';
    if (/ModelLike$/.test(symbol.name)) return 'unresolved';
    if (symbol.name === 'Model' || symbol.name === 'Query' || symbol.name === 'Collection') {
      const args = this.checker.getTypeArguments(nonNull as ts.TypeReference);
      // A Query's document type is its second argument: whatever chain built it, a Query over Pages is a Page receiver.
      if (symbol.name === 'Query') {
        const docSymbol = args[1]?.getSymbol() ?? args[1]?.aliasSymbol;
        if (docSymbol && this.pageDocumentSymbol && docSymbol === this.pageDocumentSymbol) return 'page-document';
      }
      const first = args[0];
      if (!first || first.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return 'unresolved';
      const firstSymbol = first.getSymbol() ?? first.aliasSymbol;
      if (firstSymbol && this.pageDocumentSymbol && firstSymbol === this.pageDocumentSymbol) return 'page-model';
      // mongodb's untyped default (`Collection<Document>`) does not say which collection it is.
      if (firstSymbol?.name === 'Document') return 'unresolved';
      return 'other';
    }
    return 'other';
  }

  // ---------------------------------------------------------------------------------------------
  // Page pointer provenance (R-B)
  // ---------------------------------------------------------------------------------------------

  /**
   * Whether `node` evaluates to a Revision id taken from a Page pointer property of a value this code read from
   * the Page collection itself. Every value a variable can hold (initializer and every assignment) and both arms of
   * a conditional must qualify; a function parameter, a request body or any other caller-supplied value never does.
   */
  isPagePointer(node: ts.Node, seen: Set<ts.Node> = new Set()): boolean {
    const inner = stripWrappers(node);
    if (seen.has(inner)) return false;
    seen.add(inner);
    if (ts.isConditionalExpression(inner)) return this.isPagePointer(inner.whenTrue, seen) && this.isPagePointer(inner.whenFalse, seen);
    if (isPropertyLike(inner)) {
      const name = propertyName(inner);
      if (name !== null && PAGE_POINTER_PROPERTIES.has(name)) return this.isPageReadOrigin(inner.expression, seen);
      // A populated pointer's `_id` is the pointer itself.
      if (name === '_id') return this.isPagePointer(inner.expression, seen);
      return false;
    }
    if (ts.isIdentifier(inner)) {
      const values = this.variableValues(inner);
      return values !== null && values.every((value) => this.isPagePointer(value, new Set(seen)));
    }
    return false;
  }

  /** Whether `node` is (a part of) a value read from the Page collection in this code: a Page query, its cursor rows, or a Page-reading helper's result. */
  private isPageReadOrigin(node: ts.Node, seen: Set<ts.Node>): boolean {
    const inner = stripWrappers(node);
    if (seen.has(inner)) return false;
    seen.add(inner);
    if (ts.isCallExpression(inner)) {
      const callee = stripWrappers(inner.expression);
      if (ts.isIdentifier(callee)) return this.isPageReadHelper(callee);
      if (!isPropertyLike(callee)) return false;
      const method = propertyName(callee) ?? '';
      if (PAGE_READ_PRODUCERS.has(method) && this.classify(callee.expression, new Set()) === 'page-model') return true;
      if (QUERY_CHAIN_METHODS.has(method) || PAGE_CURSOR_METHODS.has(method)) return this.isPageReadOrigin(callee.expression, seen);
      return false;
    }
    if (isPropertyLike(inner)) return this.isPageReadOrigin(inner.expression, seen);
    if (ts.isIdentifier(inner)) {
      const decl = this.aliased(this.checker.getSymbolAtLocation(inner))?.declarations?.[0];
      if (decl && ts.isParameter(decl)) return this.isCallbackRowOfPageRead(decl, seen);
      const values = this.variableValues(inner);
      return values !== null && values.every((value) => this.isPageReadOrigin(value, new Set(seen)));
    }
    return false;
  }

  /**
   * Every value a local variable can hold: its initializer and each `x = value` assignment, or the iterable of the
   * `for...of` that declares it. Null when it is not a local variable (a parameter, an import, a binding pattern).
   */
  private variableValues(identifier: ts.Identifier): ts.Node[] | null {
    const symbol = this.aliased(this.checker.getSymbolAtLocation(identifier));
    const decl = symbol?.declarations?.[0];
    if (!decl || !ts.isVariableDeclaration(decl) || !ts.isIdentifier(decl.name)) return null;
    const list = decl.parent;
    if (ts.isVariableDeclarationList(list) && ts.isForOfStatement(list.parent) && list.parent.initializer === list) {
      return [list.parent.expression];
    }
    const values: ts.Node[] = [];
    if (decl.initializer) values.push(decl.initializer);
    values.push(...this.assignmentsTo(symbol));
    return values.length > 0 ? values : null;
  }

  /**
   * The first parameter of an inline callback handed a Page read to iterate: `rows.forEach((row) => ...)` or
   * `runner.mapBounded(rows, async (row) => ...)`. The iterated value is the callee's receiver for an array method,
   * otherwise the call's first non-function argument.
   */
  private isCallbackRowOfPageRead(param: ts.ParameterDeclaration, seen: Set<ts.Node>): boolean {
    const fn = param.parent;
    if (!(ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) || fn.parameters[0] !== param) return false;
    const call = fn.parent;
    if (!ts.isCallExpression(call) || !call.arguments.includes(fn)) return false;
    const callee = stripWrappers(call.expression);
    if (isPropertyLike(callee) && ARRAY_ITERATION_METHODS.has(propertyName(callee) ?? '')) return this.isPageReadOrigin(callee.expression, seen);
    const iterated = call.arguments.find((arg) => {
      const value = stripWrappers(arg);
      return !ts.isArrowFunction(value) && !ts.isFunctionExpression(value);
    });
    return iterated !== undefined && this.isPageReadOrigin(iterated, seen);
  }

  /** A call to one of `PAGE_READ_HELPERS`, matched by the declaration it resolves to, never by its name alone. */
  private isPageReadHelper(callee: ts.Identifier): boolean {
    const symbol = this.aliased(this.checker.getSymbolAtLocation(callee));
    const decl = symbol?.declarations?.[0];
    if (!symbol || !decl) return false;
    return PAGE_READ_HELPERS.has(`${this.relative(decl.getSourceFile().fileName)}#${symbol.name}`);
  }
}

/** The Page properties that hold a Revision id: the stored pointers, and a scan target's copy of one. */
const PAGE_POINTER_PROPERTIES = new Set(['revision', 'currentRevision', 'revisionId']);
/**
 * The Page model methods that read the collection. `create` and `hydrate` also produce Page documents, but from the
 * caller's input: a pointer on their result is whatever the caller passed, not one the Page collection holds.
 */
const PAGE_READ_PRODUCERS = new Set(['findById', 'findOne', 'find', 'where']);
/** Steps from a Page query to its rows that a pointer may be read through. */
const PAGE_CURSOR_METHODS = new Set(['cursor', 'next', 'toArray']);
const ARRAY_ITERATION_METHODS = new Set(['forEach', 'map', 'flatMap', 'filter', 'find', 'some', 'every']);
/**
 * Helpers whose result is a primary read of the Page collection, keyed by declaring file and name: an id taken from
 * their result's pointer is a fresh Page pointer.
 */
const PAGE_READ_HELPERS = new Set([
  'packages/api/src/service/page-authorization-evaluator.ts#loadRawPageVersionEvidence',
  'packages/api/src/util/ts-rest-helpers.ts#loadGrantedPage',
  'packages/api/src/util/ts-rest-helpers.ts#loadReadablePageRow',
  'packages/api/src/util/rebuild-rendered-ast.ts#collectPrefilteredTargets',
]);

// ---------------------------------------------------------------------------------------------
// Page writes
// ---------------------------------------------------------------------------------------------

interface UpdateShape {
  operators: string[];
  fields: string[];
}

function literalUpdateShape(scanner: Scanner, node: ts.Node | undefined, rowsForComputed: ts.ObjectLiteralExpression[] | null): UpdateShape | null {
  if (!node) return null;
  const inner = stripWrappers(node);
  if (!ts.isObjectLiteralExpression(inner)) return null;
  const operators: string[] = [];
  const fields: string[] = [];
  for (const prop of inner.properties) {
    if (!ts.isPropertyAssignment(prop) && !ts.isShorthandPropertyAssignment(prop)) return null;
    const name = prop.name;
    const operator = ts.isIdentifier(name) || ts.isStringLiteralLike(name) ? name.text : null;
    if (!operator) return null;
    if (operator.startsWith('$')) {
      operators.push(operator);
      if (!ts.isPropertyAssignment(prop)) return null;
      const body = stripWrappers(prop.initializer);
      if (!ts.isObjectLiteralExpression(body)) return null;
      for (const field of body.properties) {
        if (!ts.isPropertyAssignment(field) && !ts.isShorthandPropertyAssignment(field)) return null;
        const fieldName = field.name;
        if (ts.isIdentifier(fieldName) || ts.isStringLiteralLike(fieldName)) {
          fields.push(fieldName.text);
        } else if (ts.isComputedPropertyName(fieldName) && rowsForComputed) {
          const key = stripWrappers(fieldName.expression);
          const keyName = ts.isIdentifier(key) ? key.text : null;
          if (!keyName) return null;
          for (const row of rowsForComputed) {
            const rowProp = row.properties.find(
              (p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === keyName,
            );
            const value = rowProp ? stringLiteralValue(rowProp.initializer) : null;
            if (value === null) return null;
            fields.push(value);
          }
        } else {
          return null;
        }
      }
    } else {
      // A bare field update (`{ commentCount: n }`): the fields are the keys themselves.
      operators.push('$set');
      fields.push(operator);
    }
  }
  void scanner;
  return { operators: [...new Set(operators)], fields: [...new Set(fields)] };
}

function operationSuffix(shape: UpdateShape | null): string {
  if (!shape) return '';
  const groups = shape.operators.map((op) => op.replace(/^\$/, ''));
  return `-${[...groups, ...shape.fields].join('-')}`;
}

const scanners = new WeakMap<ts.Program, Scanner>();

/** One scanner per program: both gates share its caches (call sites, assignments, type lookups). */
function scannerFor(program: ts.Program, repoRoot: string): Scanner {
  let scanner = scanners.get(program);
  if (!scanner) {
    scanner = new Scanner(program, repoRoot);
    scanners.set(program, scanner);
  }
  return scanner;
}

export function scanPageWriteSites(program: ts.Program, options: { repoRoot: string }): PageWriteScanResult {
  const scanner = scannerFor(program, options.repoRoot);
  const discovered: DiscoveredPageSite[] = [];
  const unresolved: UnresolvedWrite[] = [];
  const siteWriterWrites: PageWriteScanResult['siteWriterWrites'] = [];
  const registerRawPageModelCalls: PageWriteScanResult['registerRawPageModelCalls'] = [];
  const handoutSeen = new Set<string>();
  const WRITER_FILE = 'packages/api/src/models/page-write-site.ts';

  for (const file of scanner.files) {
    const relative = scanner.relative(file.fileName);
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node)) {
        const callee = stripWrappers(node.expression);

        // acquirePageWriteSite('<key>') and the plugin metadata writer acquirePluginMetadataWriter('<key>'): both
        // hand out a sanctioned writer whose writes are classified as the acquired site.
        if (ts.isIdentifier(callee) && (callee.text === 'acquirePageWriteSite' || callee.text === 'acquirePluginMetadataWriter')) {
          const literal = stringLiteralValue(node.arguments[0]);
          if (literal !== null) {
            const topLevel =
              ts.isVariableDeclaration(node.parent) &&
              ts.isVariableDeclarationList(node.parent.parent) &&
              ts.isVariableStatement(node.parent.parent.parent) &&
              ts.isSourceFile(node.parent.parent.parent.parent);
            discovered.push({
              key: literal,
              kind: 'site-writer',
              file: relative,
              symbol: topLevel ? '<module>' : scanner.symbolAt(node),
              receiverKind: null,
              operation: 'acquirePageWriteSite',
              operators: null,
              fields: null,
            });
          }
        } else if (ts.isIdentifier(callee) && callee.text === 'registerRawPageModel') {
          const parentExpression = ts.isExpressionStatement(node.parent) ? node.parent : null;
          let afterCompile = false;
          if (parentExpression && ts.isBlock(parentExpression.parent)) {
            const statements = parentExpression.parent.statements;
            const index = statements.indexOf(parentExpression);
            const previous = index > 0 ? statements[index - 1] : null;
            afterCompile =
              !!previous &&
              ts.isVariableStatement(previous) &&
              previous.declarationList.declarations.some(
                (d) =>
                  d.initializer &&
                  ts.isCallExpression(d.initializer) &&
                  ts.isIdentifier(d.initializer.expression) &&
                  d.initializer.expression.text === 'model' &&
                  stringLiteralValue(d.initializer.arguments[0]) === 'Page',
              );
          }
          registerRawPageModelCalls.push({ file: relative, symbol: scanner.symbolAt(node), afterModelCompile: afterCompile });
        }

        // Raw Page model access handed to plugins: a plugin's own `ctx.model('Page')`, and the plugin
        // context's dynamic `model(name)` that backs it. Neither is a terminal write; both are the
        // boundary a plugin can write through.
        const lookup = scanner.isModelLookup(node);
        if (lookup === 'Page' && relative.startsWith('packages/plugin-')) {
          const symbol = scanner.symbolAt(node);
          discovered.push({
            key: `${relative}#${symbol}.model('Page')`,
            kind: 'access-path',
            file: relative,
            symbol: `${symbol}.model('Page')`,
            receiverKind: 'model',
            operation: 'model-access',
            operators: null,
            fields: null,
          });
        } else if (lookup === 'dynamic' && relative === 'packages/api/src/plugin/plugin-context.ts' && scanner.symbolAt(node).endsWith('model')) {
          discovered.push({
            key: `${relative}#PluginContext.model('Page')`,
            kind: 'access-path',
            file: relative,
            symbol: "PluginContext.model('Page')",
            receiverKind: 'model',
            operation: 'model-access',
            operators: null,
            fields: null,
          });
        }

        if (isPropertyLike(callee)) {
          const method = propertyName(callee);
          if (method) {
            // `crowi.model('Page')` handouts are found on the identifier / property path, not here.
            if (PAGE_MODEL_WRITES.has(method) || NATIVE_WRITES.has(method) || DOCUMENT_WRITES.has(method)) {
              const receiver = callee.expression;
              const klass = scanner.classify(receiver);
              const symbol = scanner.symbolAt(node);
              if (relative === WRITER_FILE) {
                siteWriterWrites.push({ file: relative, symbol, operation: method });
              } else if (klass === 'site-writer') {
                siteWriterWrites.push({ file: relative, symbol, operation: method });
              } else if (klass === 'page-model' || klass === 'page-native' || klass === 'page-document') {
                const receiverKind: PageWriteReceiverKind =
                  klass === 'page-model' ? 'model' : klass === 'page-native' ? 'native-collection' : QUERY_ONLY_WRITES.has(method) ? 'model' : 'document';
                const allowed = klass === 'page-model' ? PAGE_MODEL_WRITES : klass === 'page-native' ? NATIVE_WRITES : DOCUMENT_OR_QUERY_WRITES;
                if (allowed.has(method)) {
                  const rows = klass === 'page-native' ? scanner.pagesRowsOfBinding(receiver) : null;
                  const updateArg =
                    method.startsWith('find') || method.startsWith('update') || method === 'replaceOne'
                      ? node.arguments[1]
                      : method === 'save'
                        ? undefined
                        : undefined;
                  const shape = literalUpdateShape(scanner, updateArg, rows);
                  const nativeSuffix = klass === 'page-native' ? operationSuffix(shape) : '';
                  discovered.push({
                    key: `${relative}#${symbol}:${method}${nativeSuffix}`,
                    kind: 'terminal',
                    file: relative,
                    symbol,
                    receiverKind,
                    operation: `${method}${nativeSuffix}`,
                    operators: shape?.operators ?? null,
                    fields: shape?.fields ?? null,
                  });
                }
              } else if (klass === 'unresolved') {
                const nativeLike = NATIVE_WRITES.has(method) && !PAGE_MODEL_WRITES.has(method);
                const receiverInner = stripWrappers(receiver);
                const isCollectionCall =
                  ts.isCallExpression(receiverInner) &&
                  (() => {
                    const c = stripWrappers(receiverInner.expression);
                    return isPropertyLike(c) && propertyName(c) === 'collection';
                  })();
                if (isCollectionCall || nativeLike) {
                  unresolved.push({ code: 'unresolved-native-write', file: relative, symbol, operation: method });
                } else if (PAGE_MODEL_WRITES.has(method) || DOCUMENT_WRITES.has(method)) {
                  unresolved.push({ code: 'unresolved-page-write', file: relative, symbol, operation: method });
                }
              }
            }
          }
        }
      }

      // Handouts: `Page: crowi.model('Page')` / `models.Page` given away as a value.
      if (ts.isPropertyAssignment(node) && (ts.isIdentifier(node.name) || ts.isStringLiteralLike(node.name)) && node.name.text === 'Page') {
        // Only a fresh model lookup is a handout; passing along a model already handed over is not.
        const value = stripWrappers(node.initializer);
        const isModel = ts.isCallExpression(value) && scanner.isModelLookup(value) === 'Page';
        if (isModel && ts.isObjectLiteralExpression(node.parent)) {
          const symbol = scanner.symbolAt(node);
          const key = `${relative}#${symbol}.models.Page`;
          if (!handoutSeen.has(key)) {
            handoutSeen.add(key);
            discovered.push({
              key,
              kind: 'model-handout',
              file: relative,
              symbol: `${symbol}.models.Page`,
              receiverKind: 'model',
              operation: 'handout',
              operators: null,
              fields: null,
            });
          }
        }
      }

      ts.forEachChild(node, visit);
    };
    visit(file);
  }

  // Disambiguate colliding keys with the operation suffix already applied; keep deterministic order.
  discovered.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const counts = new Map<string, number>();
  for (const site of discovered) counts.set(site.key, (counts.get(site.key) ?? 0) + 1);
  const disambiguated = discovered.map((site) => {
    if ((counts.get(site.key) ?? 0) <= 1 || site.kind !== 'terminal') return site;
    const shape = site.operators && site.fields ? `${site.operators.map((op) => op.replace(/^\$/, '')).join('-')}-${site.fields.join('-')}` : 'x';
    const suffix = site.operation.includes('-') ? '' : `-${shape}`;
    return { ...site, key: `${site.key}${suffix}`, operation: `${site.operation}${suffix}` };
  });
  return { discovered: disambiguated, unresolved, siteWriterWrites, registerRawPageModelCalls };
}

// ---------------------------------------------------------------------------------------------
// Page view receivers
// ---------------------------------------------------------------------------------------------

export interface PageViewMemberCall {
  file: string;
  symbol: string;
  /** The member called on the view: a static, a Mongoose Model function or a generic write. */
  member: string;
  /** The 1-based source line where the call expression starts, to tell one anonymous route callback from another. */
  line: number;
}

/**
 * Every member call on a Page model receiver that is the boundary view — a `crowi.model('Page')` / `ctx.model('Page')`
 * lookup called directly or through a binding, a `PageModel`-typed argument, and `crowi.model('Page')` inside
 * `models/page.ts` itself. The raw Model (mongoose's `model('Page', schema)` and `this` in a schema static or method)
 * is not the view, so its calls are not listed. The gate requires every listed member to be one the closed view forwards.
 */
export function scanPageViewMemberCalls(program: ts.Program, options: { repoRoot: string }): PageViewMemberCall[] {
  const scanner = scannerFor(program, options.repoRoot);
  const calls: PageViewMemberCall[] = [];
  for (const file of scanner.files) {
    const relative = scanner.relative(file.fileName);
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node)) {
        const callee = stripWrappers(node.expression);
        if (isPropertyLike(callee)) {
          const member = propertyName(callee);
          const receiver = callee.expression;
          if (member && scanner.classify(receiver) === 'page-model' && !scanner.isRawPageModel(receiver)) {
            calls.push({ file: relative, symbol: scanner.symbolAt(node), member, line: file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1 });
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }
  return calls;
}

// ---------------------------------------------------------------------------------------------
// Revision reads
// ---------------------------------------------------------------------------------------------

export function scanRevisionReadSites(program: ts.Program, options: { repoRoot: string }): RevisionReadScanResult {
  const scanner = scannerFor(program, options.repoRoot);
  const discovered: DiscoveredRevisionSite[] = [];
  const unresolved: RevisionReadScanResult['unresolved'] = [];
  const seen = new Set<string>();

  const add = (site: DiscoveredRevisionSite) => {
    if (seen.has(site.key)) return;
    seen.add(site.key);
    discovered.push(site);
  };

  for (const file of scanner.files) {
    const relative = scanner.relative(file.fileName);
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node)) {
        const callee = stripWrappers(node.expression);
        const symbol = scanner.symbolAt(node);

        // The model access path itself: crowi.model('Revision') / ctx.model('Revision').
        const lookup = scanner.isModelLookup(node);
        if (lookup === 'Revision') {
          add({ key: `${relative}#${symbol}:model-access`, kind: 'model-access', file: relative, symbol, operation: 'model-access' });
        }

        if (isPropertyLike(callee)) {
          const method = propertyName(callee);
          if (method) {
            const receiverClass = REVISION_READS.has(method) || NATIVE_REVISION_READS.has(method) ? scanner.classify(callee.expression) : null;
            if (receiverClass === 'revision-model' && REVISION_READS.has(method)) {
              add({ key: `${relative}#${symbol}:${method}`, kind: 'terminal-read', file: relative, symbol, operation: method });
            } else if (receiverClass === 'revision-native' && NATIVE_REVISION_READS.has(method)) {
              add({ key: `${relative}#${symbol}:native-${method}`, kind: 'native-collection', file: relative, symbol, operation: `native-${method}` });
            }
            if (method === 'populate') {
              // `Model.populate(docs, paths)` names the paths second; `query.populate(paths)` / `doc.populate(paths)` first.
              const staticForm = scanner.classify(callee.expression) === 'page-model' && node.arguments.length >= 2;
              const paths = populatePaths(node.arguments[staticForm ? 1 : 0]);
              if (paths === 'dynamic') {
                // A path we cannot read only matters when the query could reach Revisions at all: a
                // chain rooted in another model is somebody else's populate.
                if (scanner.classify(callee.expression) !== 'other') {
                  unresolved.push({ code: 'unresolved-revision-read', file: relative, symbol, operation: 'populate' });
                }
              } else if (paths.some((p) => REVISION_PATHS.has(p.split('.')[0]))) {
                add({ key: `${relative}#${symbol}:populate`, kind: 'populate', file: relative, symbol, operation: 'populate' });
              }
            }
          }
        }
      }
      // A `$lookup` that joins the Revision collection by name (`from: <RevisionModel>.collection.name`) reads Revisions
      // without calling any Revision model method.
      if (
        ts.isPropertyAssignment(node) &&
        ts.isIdentifier(node.name) &&
        node.name.text === 'from' &&
        ts.isPropertyAccessExpression(node.initializer) &&
        node.initializer.name.text === 'name' &&
        ts.isPropertyAccessExpression(node.initializer.expression) &&
        node.initializer.expression.name.text === 'collection' &&
        scanner.classify(node.initializer.expression.expression) === 'revision-model'
      ) {
        const symbol = scanner.symbolAt(node);
        add({ key: `${relative}#${symbol}:model-access`, kind: 'model-access', file: relative, symbol, operation: 'model-access' });
      }
      // opts.models.Revision / deps.models.Revision as a value.
      if ((ts.isPropertyAccessExpression(node) || ts.isPropertyAssignment(node)) && !ts.isCallExpression(node.parent)) {
        const name = ts.isPropertyAccessExpression(node)
          ? node.name.text
          : ts.isIdentifier(node.name) || ts.isStringLiteralLike(node.name)
            ? node.name.text
            : null;
        if (name === 'Revision') {
          const target = ts.isPropertyAccessExpression(node) ? node : ts.isPropertyAssignment(node) ? node.initializer : null;
          if (target && scanner.classify(target) === 'revision-model') {
            const symbol = scanner.symbolAt(node);
            add({ key: `${relative}#${symbol}:model-access`, kind: 'model-access', file: relative, symbol, operation: 'model-access' });
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }

  discovered.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return { discovered, unresolved };
}

function populatePaths(arg: ts.Node | undefined): string[] | 'dynamic' {
  if (!arg) return [];
  const inner = stripWrappers(arg);
  const literal = stringLiteralValue(inner);
  if (literal !== null) return literal.split(/\s+/).filter(Boolean);
  if (ts.isObjectLiteralExpression(inner)) {
    const pathProp = inner.properties.find((p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === 'path');
    const value = pathProp ? stringLiteralValue(pathProp.initializer) : null;
    return value === null ? 'dynamic' : value.split(/\s+/).filter(Boolean);
  }
  if (ts.isArrayLiteralExpression(inner)) {
    const out: string[] = [];
    for (const element of inner.elements) {
      const nested = populatePaths(element);
      if (nested === 'dynamic') return 'dynamic';
      out.push(...nested);
    }
    return out;
  }
  return 'dynamic';
}

// ---------------------------------------------------------------------------------------------
// Callers of dead symbols
// ---------------------------------------------------------------------------------------------

export interface DeadSymbolCaller {
  file: string;
  /** The enclosing function of the reference. */
  symbol: string;
  /** The dead symbol that is referenced. */
  name: string;
}

/**
 * First-party production references to symbols that are meant to have none. A reference from inside another
 * dead symbol does not count (dead code calling dead code), and neither does the definition itself. `names`
 * are Page statics or methods; `createRedirectPage` is a `Page.rename` option, found as an object-literal
 * property of a call to `rename`.
 */
export function scanDeadSymbolCallers(
  program: ts.Program,
  options: { repoRoot: string; deadNames: readonly string[]; deadRedirectOption?: boolean },
): DeadSymbolCaller[] {
  const scanner = scannerFor(program, options.repoRoot);
  const dead = new Set(options.deadNames);
  const out: DeadSymbolCaller[] = [];
  const containerIsDead = (node: ts.Node): boolean => {
    for (let current: ts.Node | undefined = node.parent; current; current = current.parent) {
      const name = scanner.functionLikeName(current);
      if (name && (dead.has(name) || (name.includes('.') && dead.has(name.split('.').pop() as string)))) return true;
    }
    return false;
  };

  for (const file of scanner.files) {
    const relative = scanner.relative(file.fileName);
    const visit = (node: ts.Node) => {
      if (ts.isPropertyAccessExpression(node) && dead.has(node.name.text)) {
        const parent = node.parent;
        const isDefinition = ts.isBinaryExpression(parent) && parent.left === node && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken;
        if (!isDefinition && !containerIsDead(node)) {
          const receiver = scanner.classify(node.expression);
          if (receiver === 'page-model' || receiver === 'page-document') out.push({ file: relative, symbol: scanner.symbolAt(node), name: node.name.text });
        }
      }
      if (
        options.deadRedirectOption &&
        ts.isPropertyAssignment(node) &&
        ts.isIdentifier(node.name) &&
        node.name.text === 'createRedirectPage' &&
        ts.isObjectLiteralExpression(node.parent)
      ) {
        const call = node.parent.parent;
        if (ts.isCallExpression(call) && ts.isPropertyAccessExpression(call.expression) && call.expression.name.text === 'rename' && !containerIsDead(node)) {
          const receiver = scanner.classify(call.expression.expression);
          if (receiver === 'page-model') out.push({ file: relative, symbol: scanner.symbolAt(node), name: 'createRedirectPage' });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Bijection
// ---------------------------------------------------------------------------------------------

export interface BijectionReport {
  /** Discovered in the source but not registered. */
  extra: string[];
  /** Registered as present but not found in the source. */
  missing: string[];
  /** Found in the source although the registry says it is gone. */
  tombstoned: string[];
  /** Registered and found, but the registry describes it differently from the source. */
  mismatches: string[];
}

const sameSet = (a: readonly string[] | null, b: readonly string[] | null): boolean => {
  if (a === null || b === null) return a === b;
  return a.length === b.length && [...a].sort().every((value, i) => value === [...b].sort()[i]);
};

/** The pinned-field rule: a literal update is judged by its fields; a document `save()` / `create()` and a delete write every field. */
export function derivePinnedFlag(site: Pick<DiscoveredPageSite, 'receiverKind' | 'operation' | 'fields'>): boolean | null {
  if (site.receiverKind === 'document') return true;
  if (site.operation === 'create' || site.operation.startsWith('insert') || site.operation.startsWith('deleteOne') || site.operation.startsWith('deleteMany'))
    return true;
  if (site.fields === null) return null;
  return site.fields.some((field) => (PINNED_PAGE_FIELDS as readonly string[]).includes(field));
}

/** Compare the discovered Page write inventory with the registry, in both directions, and describe every disagreement. */
export function assertPageWriteRegistryBijection(scan: Pick<PageWriteScanResult, 'discovered'>, registry: readonly PageWriteSite[]): BijectionReport {
  const report: BijectionReport = { extra: [], missing: [], tombstoned: [], mismatches: [] };
  const byKey = new Map(registry.map((site) => [site.key, site]));
  const discoveredKeys = new Set(scan.discovered.map((site) => site.key));

  for (const found of scan.discovered) {
    const entry = byKey.get(found.key);
    if (!entry) {
      report.extra.push(found.key);
      continue;
    }
    if (entry.expected === 'expected-absent') {
      report.tombstoned.push(found.key);
      continue;
    }
    if (entry.kind !== found.kind) report.mismatches.push(`${found.key}: kind ${found.kind} vs ${entry.kind}`);
    if (found.kind === 'terminal' && entry.receiverKind !== found.receiverKind)
      report.mismatches.push(`${found.key}: receiver ${found.receiverKind} vs ${entry.receiverKind}`);
    if (found.kind === 'terminal') {
      if (found.operators !== null || found.fields !== null) {
        if (entry.passthrough) report.mismatches.push(`${found.key}: registered as passthrough but the update is a literal`);
        if (!sameSet(found.operators, entry.operators))
          report.mismatches.push(`${found.key}: operators ${JSON.stringify(found.operators)} vs ${JSON.stringify(entry.operators)}`);
        if (!sameSet(found.fields, entry.fields))
          report.mismatches.push(`${found.key}: fields ${JSON.stringify(found.fields)} vs ${JSON.stringify(entry.fields)}`);
      }
      const derived = derivePinnedFlag(found);
      if (derived !== null && derived !== entry.writesPinnedFields)
        report.mismatches.push(`${found.key}: writesPinnedFields ${entry.writesPinnedFields} but the source says ${derived}`);
    }
  }
  for (const entry of registry) {
    if (entry.expected === 'expected-present' && !discoveredKeys.has(entry.key)) report.missing.push(entry.key);
  }
  return report;
}

export function assertRevisionReadRegistryBijection(scan: Pick<RevisionReadScanResult, 'discovered'>, registry: readonly RevisionReadSite[]): BijectionReport {
  const report: BijectionReport = { extra: [], missing: [], tombstoned: [], mismatches: [] };
  const byKey = new Map(registry.map((site) => [site.key, site]));
  const discoveredKeys = new Set(scan.discovered.map((site) => site.key));
  for (const found of scan.discovered) {
    const entry = byKey.get(found.key);
    if (!entry) report.extra.push(found.key);
    else if (entry.expected === 'expected-absent') report.tombstoned.push(found.key);
    else if (entry.kind !== found.kind) report.mismatches.push(`${found.key}: kind ${found.kind} vs ${entry.kind}`);
  }
  for (const entry of registry) {
    if (entry.expected === 'expected-present' && !discoveredKeys.has(entry.key)) report.missing.push(entry.key);
  }
  return report;
}

// ---------------------------------------------------------------------------------------------
// Capability owners
// ---------------------------------------------------------------------------------------------

export interface CapabilityReference {
  file: string;
  symbol: string;
  name: string;
}

/**
 * Every first-party production reference (import or call) to one of `names`, by file and enclosing symbol. The gate
 * uses it to pin who may mint a capability: the system creation context, the plugin metadata namespace.
 */
export function scanCapabilityReferences(program: ts.Program, options: { repoRoot: string; names: readonly string[] }): CapabilityReference[] {
  const scanner = scannerFor(program, options.repoRoot);
  const wanted = new Set(options.names);
  const out: CapabilityReference[] = [];
  for (const file of scanner.files) {
    const relative = scanner.relative(file.fileName);
    const visit = (node: ts.Node) => {
      if (ts.isIdentifier(node) && wanted.has(node.text)) {
        const parent = node.parent;
        const isDeclaration =
          (ts.isFunctionDeclaration(parent) && parent.name === node) ||
          (ts.isVariableDeclaration(parent) && parent.name === node) ||
          (ts.isPropertyAccessExpression(parent) && parent.name !== node);
        if (!isDeclaration) out.push({ file: relative, symbol: scanner.symbolAt(node), name: node.text });
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }
  return out;
}

/**
 * The B-class Revision reads whose id argument is not a Page pointer of a Page this code read: the argument must
 * be a pointer property (`revision`, `currentRevision`, or a scan target's `revisionId`) of a value that traces, by
 * declaration, to a Page query, its cursor rows, or a Page-reading helper (`Scanner.isPagePointer`). A
 * caller-supplied id, or a pointer-named property of anything else (a request body, a parameter), is refused. Only
 * reads on a Revision receiver are judged.
 */
export function scanPointerDerivedReadArguments(
  program: ts.Program,
  options: { repoRoot: string; sites: readonly { file: string; symbol: string; operation: string }[] },
): Array<{ file: string; symbol: string; operation: string; argument: string }> {
  const scanner = scannerFor(program, options.repoRoot);
  const keys = new Set(options.sites.map((site) => `${site.file}#${site.symbol}:${site.operation}`));
  const offending: Array<{ file: string; symbol: string; operation: string; argument: string }> = [];
  for (const file of scanner.files) {
    const relative = scanner.relative(file.fileName);
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node)) {
        const callee = stripWrappers(node.expression);
        if (
          isPropertyLike(callee) &&
          propertyName(callee) === 'findById' &&
          (scanner.classify(callee.expression) === 'revision-model' || /Revision/.test(callee.expression.getText(file)))
        ) {
          const symbol = scanner.symbolAt(node);
          if (keys.has(`${relative}#${symbol}:findById`)) {
            const argument = node.arguments[0] ? stripWrappers(node.arguments[0]) : null;
            const text = argument ? argument.getText(file) : '';
            if (!argument || !scanner.isPagePointer(argument)) offending.push({ file: relative, symbol, operation: 'findById', argument: text });
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }
  return offending;
}

// ---------------------------------------------------------------------------------------------
// Relation write routes
// ---------------------------------------------------------------------------------------------

const RELATION_WRITE_ROUTE_NAMES = new Set([
  'likePageRoute',
  'unlikePageRoute',
  'setWatchStatusRoute',
  'seenPageRoute',
  'addCommentRoute',
  'deleteCommentRoute',
]);
const RELATION_WRITE_HANDLER_NAMES = new Set([
  'handlePageLike',
  'handleWatchStatusWrite',
  'handlePageSeenWrite',
  'handleAddPageComment',
  'handleDeletePageComment',
]);
const RELATION_WRITE_REGISTRATIONS = new Set(['registerPageRoutes', 'registerCommentRoutes']);
// The only calls a comment post or delete callback may make besides its one parse and one handler call: the request
// context, the debug log, the actor id, the response and the error mapper.
const COMMENT_WRITE_ALLOWED_CALLS = /^(c\.get|c\.req\.valid|debug|c\.json|[A-Za-z]+\._id\.toString|toAddCommentError|toDeleteCommentError)$/;
const COMMENT_WRITE_PARSE_NAMES = new Set(['parseAddPageComment', 'parseDeletePageComment']);
const COMMENT_WRITE_HANDLER_NAMES = new Set(['handleAddPageComment', 'handleDeletePageComment']);
const COMMENT_WRITE_ROUTE_NAMES = new Set(['addCommentRoute', 'deleteCommentRoute']);

/**
 * The route registrations of `registerPageRoutes` and `registerCommentRoutes` that belong to a like, an unlike, a watch
 * change, a recorded view or a comment post or removal: each `.openapi` call whose route is one of the six, or whose callback
 * calls one of their pure handlers. A site names the route, the handler the callback calls (empty when it calls none,
 * e.g. after a return to a direct model call) and the `writes` member passed to that handler (empty when it is not
 * one). `hasDirectWrite` is true for a comment post or delete callback that does anything beyond one parse call, one handler call
 * with the writes member, the context reads, the log, the actor id and the responses; it is false for every other
 * site. The gate requires this list to equal the registry's.
 */
export function scanPageRelationWriteRoutes(program: ts.Program, options: { repoRoot: string }): PageRelationWriteRouteSite[] {
  const scanner = scannerFor(program, options.repoRoot);
  const sites: PageRelationWriteRouteSite[] = [];
  for (const file of scanner.files) {
    const visit = (node: ts.Node, inRegistration: boolean) => {
      const entering =
        ts.isFunctionLike(node) &&
        ts.isVariableDeclaration(node.parent) &&
        ts.isIdentifier(node.parent.name) &&
        RELATION_WRITE_REGISTRATIONS.has(node.parent.name.text);
      const registering = inRegistration || entering;
      if (registering && ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'openapi') {
        const [routeArg, callback] = node.arguments;
        const route = routeArg && ts.isIdentifier(routeArg) ? routeArg.text : '';
        let handler = '';
        let service = '';
        let parseCalls = 0;
        let handlerCalls = 0;
        let hasDirectWrite = false;
        const find = (inner: ts.Node) => {
          if (inner !== callback && ts.isFunctionLike(inner)) hasDirectWrite = true;
          if (ts.isCallExpression(inner)) {
            const callee = stripWrappers(inner.expression);
            const text = callee.getText(file).replace(/\s+/g, '');
            if (ts.isIdentifier(inner.expression) && RELATION_WRITE_HANDLER_NAMES.has(inner.expression.text)) {
              handler = inner.expression.text;
              handlerCalls += 1;
              const serviceArg = inner.arguments[1];
              if (
                serviceArg &&
                ts.isPropertyAccessExpression(serviceArg) &&
                ts.isIdentifier(serviceArg.expression) &&
                serviceArg.expression.text === 'writes'
              ) {
                service = serviceArg.name.text;
              }
            } else if (ts.isIdentifier(callee) && COMMENT_WRITE_PARSE_NAMES.has(callee.text)) {
              parseCalls += 1;
            } else if (!COMMENT_WRITE_ALLOWED_CALLS.test(text) || ts.isElementAccessExpression(callee)) {
              hasDirectWrite = true;
            }
          }
          ts.forEachChild(inner, find);
        };
        if (callback) find(callback);
        const isCommentWrite = COMMENT_WRITE_ROUTE_NAMES.has(route) || COMMENT_WRITE_HANDLER_NAMES.has(handler);
        if (isCommentWrite && (parseCalls !== 1 || handlerCalls !== 1)) hasDirectWrite = true;
        if (RELATION_WRITE_ROUTE_NAMES.has(route) || handler !== '') sites.push({ route, handler, service, hasDirectWrite: isCommentWrite && hasDirectWrite });
      }
      ts.forEachChild(node, (child) => visit(child, registering));
    };
    visit(file, false);
  }
  return sites.sort((a, b) => `${a.route}#${a.handler}`.localeCompare(`${b.route}#${b.handler}`));
}

// ---------------------------------------------------------------------------------------------
// Bookmark list routes
// ---------------------------------------------------------------------------------------------

export interface BookmarkListRouteSite {
  route: string;
  handler: string;
  service: string;
  hasDirectRead: boolean;
}

const BOOKMARK_LIST_ROUTE_NAMES = new Set(['getUserBookmarksRoute', 'listMyBookmarksRoute']);
const BOOKMARK_LIST_HANDLER_NAMES = new Set(['handleUserBookmarks', 'handleMyBookmarks']);
const BOOKMARK_LIST_REGISTRATIONS = new Set(['registerUserRoutes', 'registerBookmarkRoutes']);
// The only calls a list callback may make besides its one handler: the request context, the debug log and the actor id.
const BOOKMARK_LIST_ALLOWED_CALLS = /^(c\.get|c\.req\.valid|debug|c\.json|[A-Za-z]+\._id\.toHexString)$/;

/**
 * The two bookmark list routes of `registerUserRoutes` and `registerBookmarkRoutes`: each `.openapi` call for one of
 * them, the pure handler its callback calls, and the service passed to that handler (as written). `hasDirectRead` is
 * true when the callback does anything beyond the context reads, the log, the actor id, that one handler and the
 * response: any other call (a model, an authorization, a relation read, a pager), a computed or aliased member call, or
 * a function defined inside the callback.
 */
export function scanBookmarkListRoutes(program: ts.Program, options: { repoRoot: string }): BookmarkListRouteSite[] {
  const scanner = scannerFor(program, options.repoRoot);
  const sites: BookmarkListRouteSite[] = [];
  for (const file of scanner.files) {
    const visit = (node: ts.Node, inRegistration: boolean) => {
      const entering =
        ts.isFunctionLike(node) &&
        ts.isVariableDeclaration(node.parent) &&
        ts.isIdentifier(node.parent.name) &&
        BOOKMARK_LIST_REGISTRATIONS.has(node.parent.name.text);
      const registering = inRegistration || entering;
      if (registering && ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'openapi') {
        const [routeArg, callback] = node.arguments;
        const route = routeArg && ts.isIdentifier(routeArg) ? routeArg.text : '';
        if (BOOKMARK_LIST_ROUTE_NAMES.has(route)) {
          let handler = '';
          let service = '';
          let handlerCalls = 0;
          let hasDirectRead = false;
          const inspect = (inner: ts.Node) => {
            if (inner !== callback && ts.isFunctionLike(inner)) hasDirectRead = true;
            if (ts.isCallExpression(inner)) {
              const callee = stripWrappers(inner.expression);
              const text = callee.getText(file).replace(/\s+/g, '');
              if (ts.isIdentifier(callee) && BOOKMARK_LIST_HANDLER_NAMES.has(callee.text)) {
                handlerCalls += 1;
                handler = callee.text;
                service = inner.arguments[1]?.getText(file).replace(/\s+/g, '') ?? '';
              } else if (!BOOKMARK_LIST_ALLOWED_CALLS.test(text) || ts.isElementAccessExpression(callee)) {
                hasDirectRead = true;
              }
            }
            ts.forEachChild(inner, inspect);
          };
          if (callback) inspect(callback);
          if (handlerCalls > 1) hasDirectRead = true;
          sites.push({ route, handler, service, hasDirectRead });
        }
      }
      ts.forEachChild(node, (child) => visit(child, registering));
    };
    visit(file, false);
  }
  return sites.sort((a, b) => a.route.localeCompare(b.route));
}
