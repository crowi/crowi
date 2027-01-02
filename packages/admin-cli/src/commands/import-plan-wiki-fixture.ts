/**
 * For the tests of `crowi-admin import plan`: a new wiki in a database of its own, initialized by the built api from the
 * runner project the way a server boot does it, with one active administrator. It is dropped afterwards. For the test
 * that reads the imported wiki it also sets up users who can sign in and runs the built api server.
 */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';

import { REPO_ROOT } from './import-runner-fixture';

const API_DIR = path.join(REPO_ROOT, 'packages/api');

export const SECRET_TOKEN = 'import-plan-test-secret-token-0123456789';

export type ImportWikiUser = { id: string; email: string; password: string };

export type ImportWikiServer = {
  /** `http://127.0.0.1:<port>`, without `/api`. */
  url: string;
  /** Sends `SIGTERM` and waits for the process to end. */
  stop(): Promise<void>;
};

export type ImportWikiFixture = {
  mongoUri: string;
  /** The users of `signIn`, the administrator `admin` among them, by username; empty without `signIn`. */
  users: Record<string, ImportWikiUser>;
  /** The collections, their indexes and every document, in a stable form. */
  snapshot(): Promise<string>;
  /** The built api server on a free port, from the runner project, with the database and secret of the wiki. */
  startServer(): Promise<ImportWikiServer>;
  /** Stops the servers still running and drops the database. */
  drop(): Promise<void>;
};

export type ImportWikiOptions = {
  /** Marks the wiki as installed and lets the administrator and these users (all active) sign in with `password`. */
  signIn?: { usernames: string[]; password: string };
};

const SERVER_START_MS = 90_000;
const SERVER_STOP_MS = 30_000;

const freePort = async (): Promise<number> => {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as { port: number };
  server.close();
  await once(server, 'close');
  return port;
};

/** `started` is given the way to stop the process as soon as there is one, before it is ready. */
async function startApiServer(cwd: string, env: NodeJS.ProcessEnv, started: (stop: ImportWikiServer['stop']) => void): Promise<ImportWikiServer> {
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(API_DIR, 'dist/app.js')], { cwd, env: { ...env, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
  const closed = once(child, 'close');
  // Kept to explain a failed start; a server that is never read would block on a full pipe.
  let output = '';
  const keep = (chunk: string) => (output = `${output}${chunk}`.slice(-20_000));
  const ready = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`the api server did not become ready: ${output}`)), SERVER_START_MS);
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      keep(chunk);
      if (output.includes('@@crowi:ready')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.stderr.setEncoding('utf8').on('data', keep);
    const failed = (reason: unknown) => {
      clearTimeout(timer);
      reject(new Error(`the api server ended before it was ready (${String(reason)}): ${output}`));
    };
    closed.then(([code]) => failed(code), failed);
  });

  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), SERVER_STOP_MS);
    await closed;
    clearTimeout(timer);
  };
  started(stop);

  try {
    await ready;
  } catch (error) {
    child.kill('SIGKILL');
    await closed.catch(() => undefined);
    throw error;
  }
  return { url: `http://127.0.0.1:${port}`, stop };
}

const databaseUri = (database: string): string => {
  const base = process.env.MONGO_URI || process.env.TEST_MONGO_URI || 'mongodb://localhost:27018/';
  return base.replace(/^(mongodb(?:\+srv)?:\/\/[^/?]+)\/?[^?]*/, `$1/${database}`);
};

/** Runs `script` with `mongoose` loaded from the api's own dependencies, connected to nothing yet. */
async function node(script: string, cwd: string, env: NodeJS.ProcessEnv): Promise<string> {
  const child = spawn(process.execPath, ['-e', script], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk));
  child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk));
  const [code] = await once(child, 'close');
  if (code !== 0) throw new Error(`wiki fixture script failed: ${stderr || stdout}`);
  return stdout;
}

const requireApi = (module: string) => `require(require.resolve(${JSON.stringify(module)}, { paths: [${JSON.stringify(API_DIR)}] }))`;

export async function createImportWikiFixture(project: string, options: ImportWikiOptions = {}): Promise<ImportWikiFixture> {
  const database = `crowi-admin-plan-${process.pid}-${Date.now()}`;
  const mongoUri = databaseUri(database);
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, MONGO_URI: mongoUri, SECRET_TOKEN };
  await writeFile(path.join(project, '.env'), `MONGO_URI=${mongoUri}\nSECRET_TOKEN=${SECRET_TOKEN}\nCLIENT_URL=http://localhost:4299\n`);

  const connected = (body: string) => `
    const mongoose = ${requireApi('mongoose')};
    (async () => {
      await mongoose.connect(${JSON.stringify(mongoUri)});
      const db = mongoose.connection.db;
      ${body}
      await mongoose.disconnect();
    })().catch((error) => { console.error(error); process.exit(1); });
  `;
  const dropDatabase = async () => {
    await node(connected('await db.dropDatabase();'), project, env);
  };

  const signIn = options.signIn;
  const users: Record<string, ImportWikiUser> = {};
  try {
    const created = await node(
      `
      const { default: Crowi } = require(${JSON.stringify(path.join(API_DIR, 'dist/crowi'))});
      (async () => {
        const crowi = new Crowi(${JSON.stringify(API_DIR)}, { ...process.env, CLIENT_URL: 'http://localhost:4299' });
        await crowi.init();
        const User = crowi.model('User');
        const admin = await User.create({ name: 'Admin', username: 'admin', email: 'admin@example.invalid', status: 2, admin: true });
        const signIn = ${JSON.stringify(signIn ?? null)};
        const users = {};
        if (signIn) {
          await crowi.model('Config').applicationInstall();
          const accounts = [admin];
          for (const username of signIn.usernames) {
            accounts.push(await User.create({ name: username, username, email: username + '@example.invalid', status: 2 }));
          }
          for (const account of accounts) {
            account.setPassword(signIn.password);
            await account.save();
            users[account.username] = { id: String(account._id), email: account.email, password: signIn.password };
          }
        }
        await crowi.drainSideEffects();
        await crowi.teardownForCli();
        process.stdout.write('\\n' + JSON.stringify(users));
        process.exit(0);
      })().catch((error) => { console.error(error); process.exit(1); });
      `,
      project,
      env,
    );
    Object.assign(users, JSON.parse(created.slice(created.lastIndexOf('\n') + 1)));
  } catch (error) {
    await dropDatabase().catch(() => undefined);
    throw error;
  }

  const stops: ImportWikiServer['stop'][] = [];

  return {
    mongoUri,
    users,
    startServer: () => startApiServer(project, env, (stop) => stops.push(stop)),
    snapshot: () =>
      node(
        connected(`
          const { EJSON } = mongoose.mongo.BSON;
          const names = (await db.listCollections().toArray()).map((entry) => entry.name).sort();
          for (const name of names) {
            const collection = db.collection(name);
            const indexes = await collection.indexes();
            const documents = await collection.find({}).sort({ _id: 1 }).toArray();
            process.stdout.write(EJSON.stringify({ name, indexes, documents }) + '\\n');
          }
        `),
        project,
        env,
      ),
    drop: async () => {
      try {
        await Promise.all(stops.map((stop) => stop()));
      } finally {
        await dropDatabase();
      }
    },
  };
}
