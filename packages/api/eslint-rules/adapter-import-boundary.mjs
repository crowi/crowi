import path from 'node:path';

const REPOSITORY_DIR = 'src/repository/mongoose';
const ADAPTER_DIR = 'src/adapters/mongoose';

const toPosix = (p) => p.split(path.sep).join('/');
const isUnder = (target, dir) => target === dir || target.startsWith(`${dir}/`);

/**
 * Default-deny boundary for the Mongoose implementation directories. Every statically resolvable import path
 * (all the ways to write one) that lands under `src/repository/mongoose` or `src/adapters/mongoose` is reported
 * unless the importing file is allowed. Package names and non-literal specifiers are not looked at.
 */
export const adapterImportBoundary = {
  meta: {
    type: 'problem',
    schema: [
      {
        type: 'object',
        properties: {
          exceptions: { type: 'array', items: { type: 'string' } },
          allowedBoth: { type: 'array', items: { type: 'string' } },
        },
        additionalProperties: false,
      },
    ],
    messages: {
      forbidden:
        "{{file}} may not import '{{source}}' ({{dir}}). Only src/hono/index.ts, tests, src/adapters/mongoose/** (and src/repository/mongoose/** for itself) may. To add an exception, list the file in eslint-rules/adapter-import-exceptions.json with a removeWhen condition.",
    },
  },
  create(context) {
    const options = context.options[0] ?? {};
    const exceptions = new Set(options.exceptions ?? []);
    const allowedBoth = new Set(options.allowedBoth ?? ['src/hono/index.ts']);
    const cwd = context.cwd;
    const filename = context.filename;
    const rel = toPosix(path.relative(cwd, filename));
    if (rel.startsWith('..') || !rel.startsWith('src/')) return {};
    if (exceptions.has(rel) || allowedBoth.has(rel)) return {};
    if (rel.endsWith('.test.ts') || rel.startsWith('src/test/') || isUnder(rel, ADAPTER_DIR)) return {};
    const fromRepository = isUnder(rel, REPOSITORY_DIR);

    const check = (node, source) => {
      if (typeof source !== 'string') return;
      let resolved;
      if (source.startsWith('./') || source.startsWith('../')) resolved = path.resolve(path.dirname(filename), source);
      else if (source.startsWith('src/')) resolved = path.resolve(cwd, source);
      else return;
      const target = toPosix(path.relative(cwd, resolved));
      const inAdapter = isUnder(target, ADAPTER_DIR);
      const inRepository = isUnder(target, REPOSITORY_DIR);
      if (!inAdapter && !inRepository) return;
      if (fromRepository && inRepository) return;
      context.report({ node, messageId: 'forbidden', data: { file: rel, source, dir: inAdapter ? ADAPTER_DIR : REPOSITORY_DIR } });
    };
    const literal = (node) => (node && node.type === 'Literal' ? node.value : undefined);

    return {
      ImportDeclaration: (node) => check(node, literal(node.source)),
      ExportNamedDeclaration: (node) => node.source && check(node, literal(node.source)),
      ExportAllDeclaration: (node) => check(node, literal(node.source)),
      ImportExpression: (node) => check(node, literal(node.source)),
      CallExpression: (node) => {
        if (node.callee.type === 'Identifier' && node.callee.name === 'require') check(node, literal(node.arguments[0]));
      },
      TSImportEqualsDeclaration: (node) => {
        const ref = node.moduleReference;
        if (ref?.type === 'TSExternalModuleReference') check(node, literal(ref.expression));
      },
      TSImportType: (node) => {
        // `source` replaced `argument` (a TSLiteralType) in newer typescript-eslint; reading the old key warns.
        const arg = node.source ?? node.argument ?? node.parameter;
        check(node, arg?.type === 'TSLiteralType' ? literal(arg.literal) : literal(arg));
      },
    };
  },
};

export default adapterImportBoundary;
