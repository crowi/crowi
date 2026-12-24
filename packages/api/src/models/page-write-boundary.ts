import type Crowi from 'src/crowi';
import type { PageModel } from './page';
import { PageWriteBoundaryError } from './page-write-site';

/**
 * The stable view of the Page model that can stop generic writes once the authorization model is the
 * authority. It has two modes and nothing else:
 *
 *  - `compatibility` passes everything through, exactly as the raw Model behaves.
 *  - `closed` forwards only reads and the sanctioned commands. Any other function on the Model — every
 *    generic write (`updateOne`, `updateMany`, `findOneAndUpdate`, `bulkWrite`, `insertMany`,
 *    `deleteOne`, `deleteMany`, `replaceOne`, ...) and every mutating static that is not a live command
 *    (`updatePageProperty`, `updateGrant`, the legacy `pushRevision`) — throws `PageWriteBoundaryError`.
 *
 * Which statics are sanctioned is decided by NAME, from the allowlist the installer passes in (the
 * registry derives it from the live commands); the call shape is never inspected, so a plugin cannot
 * pass a forbidden write off as a permitted one. The view reads the current mode on every call, so a
 * reference captured before the mode changed is bound by the new mode too.
 *
 * A read static returns a Query (or an Aggregate) whose own methods can write — `view.find({}).updateMany(...)`,
 * `view.where({}).deleteOne()`, `view.aggregate().out(...)`. The value handed back from a read is therefore wrapped
 * too: the wrapper keeps every read and chain method, follows chains that return the same query, and refuses a
 * write while the mode is closed, read at the moment of the call like everything else here. That covers the write
 * methods by name, a write Query or a writing Aggregate pipeline that was assembled while the boundary was open and
 * is only run after it closed, a Query whose operation is switched by `exec('deleteMany')` or by assigning `op`, a Query
 * built from a `toConstructor()` class, and the Model a Query or an Aggregate names, which is the view and never the
 * raw Model.
 *
 * A Model is handed out the same way: `discriminator()` builds a derived Model over the same collection, `model('Page')`
 * and `useConnection()` return a Model too, and `discriminators` lists them. None of these is a read, so the closed view
 * refuses the calls; while compatibility holds, the Model a call returns (the raw Page model included) is replaced by a
 * view of its own that obeys the mode at each call, so a derived Model taken then cannot write once the boundary closes.
 *
 * This prevents accidental use; it is not a security boundary. A hydrated document's `save()` is not
 * wrapped, and code that can reach the raw Model or the driver is trusted code.
 *
 * This module does not import the registry: the sanctioned names arrive as an argument.
 */

export type PageWriteBoundaryMode = 'compatibility' | 'closed';

export interface PageWriteBoundaryController {
  readonly mode: PageWriteBoundaryMode;
  setMode(mode: PageWriteBoundaryMode): void;
}

export interface InstalledPageWriteBoundary {
  /** The object `crowi.model('Page')` returns once installed. Its identity never changes; only the mode does. */
  readonly view: PageModel;
  readonly controller: PageWriteBoundaryController;
}

export interface InstallPageWriteBoundaryOptions {
  /** Statics of the live sanctioned commands, fixed by name at build time from the registry. */
  readonly liveCommandStatics: readonly string[];
}

/**
 * Function-valued members of the Page model that only read: the Mongoose read surface and the Page
 * statics that look things up or compute a name. Anything callable that is on neither this list nor the
 * sanctioned-command list is refused while the boundary is closed.
 *
 * A like, an unlike, a watch change and a recorded view write the Like, Watcher, Seen and Activity collections, never the
 * Page collection, so they have no entry in the sanctioned commands. What they need of the Page model is on this list:
 * the by-id authorized reads (`authorizePageReadById`, and `findPageByIdAndGrantedUser` and its `locatePageForRead` /
 * `authorizeLocatedPageRead` / `completeLocatedPageRead` steps), the primary existence count (all a recorded view needs
 * besides the read), and `populatePageData`.
 *
 * A comment post or delete needs only the read `findById` (the status and path it compares), the by-id authorized read
 * `findPageByIdAndGrantedUser`, and the sanctioned `updateCommentCount` command derived from the write ledger that every
 * Comment save and removal already used; it adds nothing to either list.
 *
 * The backlink list adds nothing to it: its repository adapter reads source Pages by joining the Page collection
 * (named from `collection.name`) inside one aggregation, and calls no Page static.
 * The bookmark lists read their Pages through the Bookmark model's `populate` and the Page `find` of that populate,
 * both already read-only here, so they add no static to this list.
 */
export const PAGE_MODEL_READ_STATICS: ReadonlySet<string> = new Set([
  // Mongoose reads and non-writing helpers
  'find',
  'findOne',
  'findById',
  'countDocuments',
  'estimatedDocumentCount',
  'exists',
  'distinct',
  'aggregate',
  'populate',
  'hydrate',
  'where',
  'watch',
  'listIndexes',
  'validate',
  'castObject',
  'translateAliases',
  'modelName',
  // Page statics that read or compute
  'populatePageData',
  'populatePageListToAnyObjects',
  'hasPortalPage',
  'findExistingTwin',
  'getGrantLabels',
  'normalizePath',
  'getUserPagePath',
  'getDeletedPageName',
  'getRevertDeletedPageName',
  'isDeletableName',
  'isRenamableName',
  'isCreatableName',
  'fixToCreatableName',
  'findUpdatedList',
  'findPageById',
  'locatePageForRead',
  'authorizeLocatedPageRead',
  'completeLocatedPageRead',
  'locateListPortalForRead',
  'findPageByIdAndGrantedUser',
  'authorizePageReadById',
  'findPageByIdForReentry',
  'findPage',
  'findPageByPath',
  'isExistByPath',
  'isExistById',
  'isNonExistentUserPage',
  'isNonExistentUserTrashPage',
  'findListByPageIds',
  'findPagesByIds',
  'findListByCreator',
  'getStreamOfFindAll',
  'findListByStartWith',
  'findReadableList',
  'findChildrenByPath',
  'findSubpagesByUserNamespace',
  'findUnfurlablePages',
  'findUnfurlablePagesByIds',
  'findUnfurlablePagesByPaths',
  'getPathMap',
  'checkPagesRenamable',
  'allPageCount',
  'invalidateLiveCollabDoc',
  // Builds the response Page of an accepted write from its base, command set and saved Revision; writes nothing.
  'snapshotCommittedWrite',
]);

/** Query methods that turn the query into a write, and the `op` values such a query runs with. */
const QUERY_WRITE_METHODS: ReadonlySet<string> = new Set([
  'updateOne',
  'updateMany',
  'replaceOne',
  'deleteOne',
  'deleteMany',
  'findOneAndUpdate',
  'findOneAndReplace',
  'findOneAndDelete',
  'findOneAndRemove',
  'findByIdAndUpdate',
  'findByIdAndDelete',
  'findByIdAndRemove',
  'update',
  'remove',
]);

type Callable = (...args: unknown[]) => unknown;
const hasMethod = (value: object, name: string): boolean => typeof (value as Record<string, unknown>)[name] === 'function';

/**
 * A Mongoose Query or Aggregate, recognised by shape: this module keeps its runtime imports to the writer's
 * error type, and no Page static returns anything else with an `exec()` and a filter or a pipeline accessor.
 */
const isQuery = (value: unknown): value is object => typeof value === 'object' && value !== null && hasMethod(value, 'exec') && hasMethod(value, 'getFilter');
const isAggregate = (value: unknown): value is object =>
  typeof value === 'object' && value !== null && hasMethod(value, 'exec') && hasMethod(value, 'pipeline');

/** A Mongoose Model, recognised by shape for the same reason: a constructor function that names a model and has the query and write statics. */
const isModel = (value: unknown): value is PageModel =>
  typeof value === 'function' && typeof (value as { modelName?: unknown }).modelName === 'string' && hasMethod(value, 'find') && hasMethod(value, 'updateOne');

/** Aggregate methods that append a stage which writes to a collection. */
const AGGREGATE_WRITE_METHODS: ReadonlySet<string> = new Set(['out', 'merge']);

const WRITING_PIPELINE_STAGES: ReadonlySet<string> = new Set(['$out', '$merge']);

const isWritingStage = (stage: unknown): boolean =>
  typeof stage === 'object' && stage !== null && Object.keys(stage as Record<string, unknown>).some((key) => WRITING_PIPELINE_STAGES.has(key));

const isWritingPipeline = (pipeline: unknown): boolean => Array.isArray(pipeline) && pipeline.some(isWritingStage);

/** `aggregate.append(...)` takes its stages either spread or as one array; both forms add the same stages. */
const appendedStages = (args: readonly unknown[]): unknown[] => (args.length === 1 && Array.isArray(args[0]) ? (args[0] as unknown[]) : [...args]);

/** What a Query would execute: `exec('deleteMany')` switches the operation for that run, and `op` is a plain property. */
const queryOperation = (query: object, method: string, args: readonly unknown[]): unknown =>
  method === 'exec' && typeof args[0] === 'string' ? args[0] : (query as { op?: unknown }).op;

const controllers = new WeakMap<Crowi, PageWriteBoundaryController>();
const views = new WeakMap<Crowi, PageModel>();

/**
 * Wrap the Page model `crowi` holds in the stable view, register the view as `crowi.model('Page')` and
 * start in compatibility mode. Called once, where the Page model is first registered.
 */
export function installPageWriteBoundary(crowi: Crowi, options: InstallPageWriteBoundaryOptions): InstalledPageWriteBoundary {
  // A second install would hand out a second view and strand every reference taken from the first.
  if (controllers.has(crowi)) throw new Error('the Page write boundary is already installed');
  const raw = crowi.model('Page');
  const sanctioned = new Set(options.liveCommandStatics);
  let mode: PageWriteBoundaryMode = 'compatibility';
  const controller: PageWriteBoundaryController = {
    get mode() {
      return mode;
    },
    setMode(next) {
      mode = next;
    },
  };
  // One view per Model, so a Model handed out twice is the same object. The Page view is registered here as well as
  // the raw Model it wraps, and a view maps to itself.
  const modelViews = new WeakMap<object, PageModel>();
  const guardedDiscriminators = new WeakMap<object, object>();

  /**
   * Whether calling `method` on what a read handed back is a write the closed view refuses: a write method by
   * name, a Query that would run a write operation, or an Aggregate whose pipeline (now or after this call)
   * has a stage that writes to a collection.
   */
  const isClosedWrite = (target: object, query: boolean, method: string, args: readonly unknown[]): boolean => {
    if (mode !== 'closed') return false;
    if (query) {
      const operation = queryOperation(target, method, args);
      return QUERY_WRITE_METHODS.has(method) || (typeof operation === 'string' && QUERY_WRITE_METHODS.has(operation));
    }
    if (AGGREGATE_WRITE_METHODS.has(method)) return true;
    if (method === 'append' && appendedStages(args).some(isWritingStage)) return true;
    return isWritingPipeline((target as { pipeline(): unknown }).pipeline());
  };

  /** `discriminators` maps names to the derived Models; the map handed out gives back their views, never the raw Models. */
  const guardDiscriminators = (discriminators: object): object => {
    const known = guardedDiscriminators.get(discriminators);
    if (known) return known;
    const guarded = new Proxy(discriminators, {
      get(target, prop) {
        const member = Reflect.get(target, prop, target) as unknown;
        return isModel(member) ? guardModel(member) : member;
      },
    });
    guardedDiscriminators.set(discriminators, guarded);
    return guarded;
  };

  /** The view of one Model: what `crowi.model('Page')` is for the Page model, and what a Model the Page model hands out is. */
  const guardModel = (model: PageModel): PageModel => {
    const known = modelViews.get(model);
    if (known) return known;
    // Keyed by the function currently on the Model (and the name it is reached by), not by name alone, so a static
    // replaced later (a test spy, a restore) is the one that runs, while the same function keeps handing out the same
    // wrapper. The wrapper is a Proxy of that function: its own properties (a spy's call record) read through.
    const wrappers = new WeakMap<Callable, Map<string, Callable>>();
    const wrapped = new WeakMap<object, Callable>();
    const unwrap = (value: unknown): unknown => (typeof value === 'function' ? (wrapped.get(value) ?? value) : value);
    const guardedResults = new WeakMap<object, object>();

    /**
     * Wrap what a read handed back so it obeys the mode at call time. A method that returns the very object it was
     * called on (`sort`, `where`, `lean`, ...) returns the wrapper again, so a chain stays wrapped. A Model handed
     * back is replaced by its view.
     */
    const guardResult = (result: unknown): unknown => {
      if (isModel(result)) return guardModel(result);
      const query = isQuery(result);
      if (!query && !isAggregate(result)) return result;
      const existing = guardedResults.get(result as object);
      if (existing) return existing;
      const guardedResult: object = new Proxy(result as object, {
        get(target, prop) {
          // A query (a property) and an aggregate (`model()`) name the Model they were built on; handing that out raw
          // would give back every write the view refuses.
          if (prop === 'model' && query) return view;
          const member = Reflect.get(target, prop, target) as unknown;
          if (typeof prop !== 'string' || typeof member !== 'function') return member;
          return (...args: unknown[]) => {
            if (prop === 'model' && !query && args.length === 0) return view;
            if (isClosedWrite(target, query, prop, args)) throw new PageWriteBoundaryError('closed-mode-write');
            const returned = (member as Callable).apply(target, args);
            if (returned === target) return guardedResult;
            return query && prop === 'toConstructor' ? guardConstructor(returned) : guardResult(returned);
          };
        },
      });
      guardedResults.set(result as object, guardedResult);
      return guardedResult;
    };

    /**
     * `toConstructor()` hands back a Query class bound to the raw Model. Calling it or `new`-ing it makes a Query the
     * wrapper above never saw, so what it produces is wrapped the same way, at each call and so under whatever mode
     * holds then, whenever the class itself was obtained.
     */
    const guardConstructor = (constructor: unknown): unknown =>
      typeof constructor === 'function'
        ? new Proxy(constructor, {
            apply: (target, thisArg, args) => guardResult(Reflect.apply(target, thisArg, args)),
            construct: (target, args, newTarget) => guardResult(Reflect.construct(target, args, newTarget)) as object,
          })
        : constructor;

    const view = new Proxy(model, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target) as unknown;
        if (prop === 'discriminators' && typeof value === 'object' && value !== null) return guardDiscriminators(value);
        if (typeof prop !== 'string' || typeof value !== 'function') return value;
        const original = value as Callable;
        let byName = wrappers.get(original);
        if (!byName) {
          byName = new Map();
          wrappers.set(original, byName);
        }
        let wrapper = byName.get(prop);
        if (!wrapper) {
          wrapper = new Proxy(original, {
            apply(_fn, _thisArg, args: unknown[]) {
              if (mode === 'closed' && !PAGE_MODEL_READ_STATICS.has(prop) && !sanctioned.has(prop)) {
                throw new PageWriteBoundaryError('closed-mode-write');
              }
              if (mode === 'closed' && prop === 'aggregate' && isWritingPipeline(args[0])) throw new PageWriteBoundaryError('closed-mode-write');
              return guardResult(original.apply(target, args));
            },
          });
          byName.set(prop, wrapper);
          wrapped.set(wrapper, original);
        }
        return wrapper;
      },
      // Assigning through the view (a test spy and its restore) writes the target. A wrapper this view handed out is
      // stored as the function it wraps, so the raw Model never holds a function that judges its own internal calls.
      set(target, prop, value) {
        return Reflect.set(target, prop, unwrap(value));
      },
      defineProperty(target, prop, descriptor) {
        return Reflect.defineProperty(target, prop, 'value' in descriptor ? { ...descriptor, value: unwrap(descriptor.value) } : descriptor);
      },
    }) as PageModel;
    modelViews.set(model, view);
    modelViews.set(view, view);
    return view;
  };

  const view = guardModel(raw);

  controllers.set(crowi, controller);
  views.set(crowi, view);
  crowi.model('Page', view);
  return { view, controller };
}

/**
 * Set the mode of the installed boundary. Only the boot step that read the cutover snapshot closes it; nothing
 * re-installs or replaces the view. Throws when no boundary is installed, since a mode with no view behind it would
 * protect nothing.
 */
export function setPageWriteBoundaryMode(crowi: Crowi, mode: PageWriteBoundaryMode): void {
  const controller = controllers.get(crowi);
  if (!controller) throw new Error('the Page write boundary is not installed');
  controller.setMode(mode);
}

/** The mode of the installed boundary; `compatibility` while none is installed. */
export function getPageWriteBoundaryMode(crowi: Crowi): PageWriteBoundaryMode {
  return controllers.get(crowi)?.mode ?? 'compatibility';
}

export function isPageWriteBoundaryClosed(crowi: Crowi): boolean {
  return getPageWriteBoundaryMode(crowi) === 'closed';
}

/** Whether `crowi.model('Page')` currently returns the installed stable view (the runtime interposition self-check). */
export function isPageWriteBoundaryViewInstalled(crowi: Crowi): boolean {
  const view = views.get(crowi);
  return view !== undefined && crowi.model('Page') === view;
}
