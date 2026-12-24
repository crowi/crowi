// `@types/css-tree` only types the package root. The subpaths below are the
// same functions the root re-exports, built from the same syntax config minus
// the lexer and its definition data, so their types are the root's.
declare module 'css-tree/parser' {
  const parse: typeof import('css-tree').parse;
  export default parse;
}

declare module 'css-tree/generator' {
  const generate: typeof import('css-tree').generate;
  export default generate;
}

declare module 'css-tree/walker' {
  const walk: typeof import('css-tree').walk;
  export default walk;
}

declare module 'css-tree/utils' {
  export { List, ident } from 'css-tree';
}
