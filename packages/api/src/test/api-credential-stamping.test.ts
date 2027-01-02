import fs from 'node:fs';
import path from 'node:path';

import ts from 'typescript';

/**
 * Every place that creates an API credential must record the user's API
 * credential version on it, and the OAuth grants must hand on the value they
 * checked rather than re-reading the user. This walks the sources for mint
 * sites and compares them with the expected set, so a new one fails here until
 * it is added on purpose.
 */

const SRC = path.resolve(__dirname, '..');
const EXCLUDED = new Set(['collab/realtime-test-harness.ts', 'collab/realtime-fuzz-test-support.ts']);
const MODELS = new Set(['PersonalAccessToken', 'OAuthRefreshToken', 'OAuthAuthorizationCode']);
const REALTIME_SIGNERS = new Set(['signWsToken', 'signPresenceToken', 'signNotificationsToken']);
const GRANTS = 'record|active|consumed';

const EXPECTED = [
  'hono/handlers/access-token.ts: PersonalAccessToken.create',
  'hono/handlers/attachment-upload-url.ts: signUploadToken',
  'hono/handlers/notification.ts: signNotificationsToken',
  'hono/handlers/oauth.ts: OAuthAuthorizationCode.create',
  'hono/handlers/oauth.ts: OAuthRefreshToken.create',
  'hono/handlers/oauth.ts: issueTokens',
  'hono/handlers/oauth.ts: issueTokens',
  'hono/handlers/oauth.ts: issueTokens',
  'hono/handlers/oauth.ts: signOauthAccessToken',
  'hono/handlers/page-collab.ts: signWsToken',
  'hono/handlers/presence.ts: signPresenceToken',
];

const sourceFiles = (dir = ''): string[] =>
  fs.readdirSync(path.join(SRC, dir), { withFileTypes: true }).flatMap((entry) => {
    const rel = dir ? `${dir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) return rel === 'test' || rel === 'migration/migrations' ? [] : sourceFiles(rel);
    return rel.endsWith('.ts') && !rel.endsWith('.test.ts') && !EXCLUDED.has(rel) ? [rel] : [];
  });

const walk = (node: ts.Node, visit: (n: ts.Node) => void): void => {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
};

/** `crowi.model('X')` with a credential model name, through any wrapping casts. */
const modelLookup = (node: ts.Expression): string | null => {
  let n: ts.Expression = node;
  while (ts.isAsExpression(n) || ts.isParenthesizedExpression(n) || ts.isNonNullExpression(n)) n = n.expression;
  if (!ts.isCallExpression(n) || !ts.isPropertyAccessExpression(n.expression) || n.expression.name.text !== 'model') return null;
  const [name] = n.arguments;
  return name && ts.isStringLiteralLike(name) && MODELS.has(name.text) ? name.text : null;
};

const propertyValue = (call: ts.CallExpression, name: string): ts.Expression | ts.Identifier | null => {
  const [arg] = call.arguments;
  if (!arg || !ts.isObjectLiteralExpression(arg)) return null;
  for (const property of arg.properties) {
    if (property.name?.getText() !== name) continue;
    if (ts.isShorthandPropertyAssignment(property)) return property.name;
    if (ts.isPropertyAssignment(property)) return property.initializer;
  }
  return null;
};

interface Scan {
  sites: string[];
  problems: string[];
}

function scanSource(file: string, text: string): Scan {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const sites: string[] = [];
  const problems: string[] = [];
  const bound = new Map<string, string>();
  walk(sf, (n) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
      const model = modelLookup(n.initializer);
      if (model) bound.set(n.name.text, model);
    }
  });

  const modelOf = (receiver: ts.Expression): string | null => {
    if (ts.isIdentifier(receiver)) return bound.get(receiver.text) ?? (MODELS.has(receiver.text) ? receiver.text : null);
    return modelLookup(receiver);
  };
  const site = (name: string) => sites.push(`${file}: ${name}`);
  const problem = (what: string) => problems.push(`${file}: ${what}`);
  const requireVersion = (call: ts.CallExpression, what: string) => {
    if (!propertyValue(call, 'apiCredentialVersion')) problem(`${what} does not record apiCredentialVersion`);
  };

  walk(sf, (n) => {
    if (ts.isNewExpression(n)) {
      const model = modelOf(n.expression);
      // A model's own module builds its rows; a construction anywhere else is a mint.
      if (model) {
        site(`new ${model}`);
        problem(`new ${model}() is not an expected mint`);
      }
      return;
    }
    if (!ts.isCallExpression(n)) return;
    const callee = n.expression;
    const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : ts.isIdentifier(callee) ? callee.text : null;
    if (!name) return;

    if (ts.isPropertyAccessExpression(callee) && (name === 'create' || name === 'insertMany')) {
      const model = modelOf(callee.expression);
      if (model) {
        site(`${model}.${name}`);
        requireVersion(n, `${model}.${name}`);
      }
      return;
    }
    if (name === 'signOauthAccessToken' || name === 'signUploadToken') {
      site(name);
      requireVersion(n, name);
      const value = propertyValue(n, 'apiCredentialVersion');
      if (name === 'signOauthAccessToken' && value && !(ts.isIdentifier(value) && value.text === 'apiCredentialVersion')) {
        problem(`signOauthAccessToken must pass the apiCredentialVersion it was given, not ${value.getText()}`);
      }
      return;
    }
    if (name === 'issueTokens') {
      site(name);
      const value = propertyValue(n, 'apiCredentialVersion')?.getText();
      if (!value || !new RegExp(`^(${GRANTS})\\.apiCredentialVersion \\?\\? INITIAL_API_CREDENTIAL_VERSION$`).test(value)) {
        problem(`issueTokens must pass the checked grant's version, not ${value ?? 'nothing'}`);
      }
      return;
    }
    if (REALTIME_SIGNERS.has(name)) {
      site(name);
      if (propertyValue(n, 'cred')?.getText() !== 'credentialRefOf(c)') problem(`${name} must use credentialRefOf(c)`);
    }
  });
  return { sites, problems };
}

/** The approval branch of the device verify route must stamp the version before saving the row. */
function deviceApprovalProblems(text: string): string[] {
  const sf = ts.createSourceFile('oauth.ts', text, ts.ScriptTarget.Latest, true);
  const found: string[] = ['deviceVerifyRoute approve branch does not stamp apiCredentialVersion before save()'];
  walk(sf, (n) => {
    if (!ts.isCallExpression(n) || n.arguments[0]?.getText() !== 'deviceVerifyRoute') return;
    let stampedAt = -1;
    let savedAt = -1;
    walk(n, (inner) => {
      if (ts.isIfStatement(inner) && inner.expression.getText() === "action === 'approve'") {
        walk(inner.thenStatement, (s) => {
          if (ts.isBinaryExpression(s) && s.getText() === 'record.apiCredentialVersion = user.apiCredentialVersion ?? INITIAL_API_CREDENTIAL_VERSION')
            stampedAt = s.pos;
        });
      }
      if (ts.isCallExpression(inner) && inner.expression.getText() === 'record.save') savedAt = inner.pos;
    });
    if (stampedAt >= 0 && savedAt > stampedAt) found.length = 0;
  });
  return found;
}

describe('API credential mint sites record the credential version', () => {
  const read = (file: string) => fs.readFileSync(path.join(SRC, file), 'utf8');

  it('matches the expected mint sites and stamps the version at each', () => {
    const scans = sourceFiles()
      // `createPending` inside the device code model is not a mint: no user is known yet.
      .map((file) => scanSource(file, read(file)));
    expect(scans.flatMap((s) => s.sites).sort()).toEqual([...EXPECTED].sort());
    expect(scans.flatMap((s) => s.problems)).toEqual([]);
    expect(deviceApprovalProblems(read('hono/handlers/oauth.ts'))).toEqual([]);
  });

  it.each([
    ['a mint without a version', 'PersonalAccessToken.create({ userId });'],
    ['a mint through crowi.model', "crowi.model('PersonalAccessToken').create({ userId });"],
    ['a mint through a bound local', "const Pats = crowi.model('PersonalAccessToken'); Pats.insertMany([{ userId }]);"],
    ['a constructed row', "new (crowi.model('OAuthRefreshToken'))({ userId }).save(); new OAuthAuthorizationCode({ userId }).save();"],
    ['issueTokens reading the user', 'issueTokens({ apiCredentialVersion: user.apiCredentialVersion ?? INITIAL_API_CREDENTIAL_VERSION });'],
    ['issueTokens with a literal', 'issueTokens({ apiCredentialVersion: 1 });'],
    ['issueTokens with ||', 'issueTokens({ apiCredentialVersion: record.apiCredentialVersion || INITIAL_API_CREDENTIAL_VERSION });'],
    ['issueTokens with another identifier', 'issueTokens({ apiCredentialVersion: version });'],
    ['a signer re-reading the user', 'jwtUtil.signOauthAccessToken({ apiCredentialVersion: user.apiCredentialVersion });'],
    ['an upload URL without a version', 'tokenUtil.signUploadToken({ sub });'],
    ['a realtime token with its own cred', "tokens.signWsToken({ cred: { kind: 'web', authVersion: 0 } });"],
  ])('reports %s', (_label, source) => {
    expect(scanSource('probe.ts', source).problems).not.toEqual([]);
  });

  it('reports a fourth issueTokens call and a new mint file as unexpected sites', () => {
    const call = 'issueTokens({ apiCredentialVersion: record.apiCredentialVersion ?? INITIAL_API_CREDENTIAL_VERSION });';
    const { sites } = scanSource('hono/handlers/oauth.ts', call.repeat(4));
    expect(sites).toHaveLength(4);
    expect(EXPECTED.filter((site) => site === 'hono/handlers/oauth.ts: issueTokens')).toHaveLength(3);
    expect(EXPECTED).not.toContain(scanSource('hono/handlers/other.ts', 'PersonalAccessToken.create({ apiCredentialVersion: 1 });').sites[0]);
  });

  it('reports a device approval that no longer stamps the version', () => {
    const source = read('hono/handlers/oauth.ts');
    const stamp = 'record.apiCredentialVersion = user.apiCredentialVersion ?? INITIAL_API_CREDENTIAL_VERSION;';
    expect(source).toContain(stamp);
    expect(deviceApprovalProblems(source.replace(stamp, ''))).not.toEqual([]);
  });
});
