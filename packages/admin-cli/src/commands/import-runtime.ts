/**
 * What every `crowi-admin import` command shares: the shape of the result, the exit codes, writing to stdout and stderr,
 * silencing everything else, bounded reading of an input or an answer, Ctrl-C and loading the part of `@crowi/api` a
 * command runs.
 */
import { constants, promises as fs } from 'node:fs';
import path from 'node:path';

import type { ImportSourceApi, ImportTargetApi } from './import';

export type ImportExit = 0 | 1 | 2 | 3 | 130;

export type ImportOutput = {
  version: 1;
  command: 'sources' | 'prepare' | 'check' | 'plan' | 'status' | 'recover' | 'discard' | 'apply' | 'verify' | null;
  outcome: 'done' | 'failed' | 'invalid' | 'decisions-needed' | 'interrupted';
  code: string;
  report: object | null;
  restartAllowed: boolean;
  nextAction: 'rebuild-then-start' | null;
};

export type ImportExecutionContext = {
  cwd: string;
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
  progress: (stage: string, completed: number) => undefined;
  /** Writes one line to standard error while the command runs. */
  line?: (text: string) => undefined;
  credentials?: (name: string) => Promise<string | undefined>;
  /** Only for `prepare --report-out`: the module registers the function that makes the diagnostic file. */
  trial?: (snapshot: ImportPrepareTrialSnapshot) => undefined;
  /** Shows the operator what is about to change and asks; only `true` lets it happen. */
  confirm?: (summary: string, question: string) => Promise<boolean>;
};

export type ImportExecutionResult = { output: ImportOutput; humanText: string };

/** The diagnostic file of one `prepare`, made once the command has ended. */
export type ImportPrepareTrialSnapshot = (end: { outcome: 'done' | 'failed' | 'invalid' | 'interrupted'; code: string }) => {
  report: object;
  /** A plugin name that stays out of the file. */
  hiddenPlugin: string | null;
  /** Kinds that no source declared; they stay out of the file. */
  unlisted: readonly { category: string; kind: string }[];
};

export const EXIT_CODES: Record<ImportOutput['outcome'], ImportExit> = { done: 0, failed: 1, invalid: 2, 'decisions-needed': 3, interrupted: 130 };

const apiModule = (cwd: string, ...file: string[]): unknown => {
  const apiPkgPath = require.resolve('@crowi/api/package.json', { paths: [cwd, __dirname] });
  return require(path.join(path.dirname(apiPkgPath), 'dist', ...file));
};

/** Load the api's compiled module of the source commands, without its `app.ts` boot. Throws when it cannot. */
export function loadImportSourceApi(cwd: string): ImportSourceApi {
  const source = apiModule(cwd, 'service', 'import', 'import-cli-source') as {
    executeImportSource: ImportSourceApi['execute'];
    parseCredentials: ImportSourceApi['parseCredentials'];
  };
  const { isKnownImportCode } = apiModule(cwd, 'service', 'import', 'import-cli-text') as { isKnownImportCode?: ImportSourceApi['isKnownImportCode'] };
  return { execute: source.executeImportSource, parseCredentials: source.parseCredentials, isKnownImportCode };
}

/** As `loadImportSourceApi`, for the commands that use the target wiki. */
export function loadImportTargetApi(cwd: string): ImportTargetApi {
  const target = apiModule(cwd, 'adapters', 'mongoose', 'import-cli-target') as {
    executeImportPlan: ImportTargetApi['execute'];
    executeImportRuns: ImportTargetApi['execute'];
    executeImportApply: ImportTargetApi['execute'];
  };
  return {
    execute: (command, context) => {
      if (command.action === 'apply' || command.action === 'verify') return target.executeImportApply(command, context);
      return (command.action === 'plan' ? target.executeImportPlan : target.executeImportRuns)(command, context);
    },
  };
}

type Write = (text: string, callback: (error?: Error | null) => void) => unknown;

export type ImportWriter = {
  /** Resolves once the text is flushed, or at once when the reader is gone. */
  write(text: string): Promise<void>;
  detach(): void;
};

/** A closed reader (EPIPE) ends the writing without a stack trace and leaves the exit code as it is. */
export function createImportWriter(stream: NodeJS.WritableStream, write: Write): ImportWriter {
  let closed = false;
  let release: (() => void) | undefined;
  const onError = () => {
    closed = true;
    release?.();
  };
  stream.on('error', onError);
  return {
    write: (text) => {
      if (closed) return Promise.resolve();
      return new Promise<void>((resolve) => {
        release = resolve;
        try {
          write(text, (error) => {
            if (error) closed = true;
            resolve();
          });
        } catch {
          closed = true;
          resolve();
        }
      });
    },
    detach: () => {
      stream.removeListener('error', onError);
    },
  };
}

function* jsonPieces(value: unknown): Generator<string> {
  if (Array.isArray(value)) {
    yield '[';
    for (let i = 0; i < value.length; i += 1) {
      if (i > 0) yield ',';
      yield* jsonPieces(value[i] ?? null);
    }
    yield ']';
  } else if (typeof value === 'object' && value !== null) {
    yield '{';
    let first = true;
    for (const [key, entry] of Object.entries(value)) {
      if (entry === undefined) continue;
      yield `${first ? '' : ','}${JSON.stringify(key)}:`;
      first = false;
      yield* jsonPieces(entry);
    }
    yield '}';
  } else yield JSON.stringify(value) ?? 'null';
}

const CHUNK_CHARS = 64 * 1024;

/** One JSON value and a line feed, piece by piece so that a long list is not built as one string. */
export async function writeImportOutput(writer: ImportWriter, output: ImportOutput): Promise<void> {
  let chunk = '';
  for (const piece of jsonPieces(output)) {
    chunk += piece;
    if (chunk.length >= CHUNK_CHARS) {
      await writer.write(chunk);
      chunk = '';
    }
  }
  await writer.write(`${chunk}\n`);
}

/**
 * Replaces `write` of both streams with one that writes nothing, so that nothing a plugin or library prints reaches the
 * operator. The returned functions still write.
 */
export function suppressProcessOutput(out: NodeJS.WritableStream, err: NodeJS.WritableStream): { out: Write; err: Write; restore: () => void } {
  const silence = (stream: NodeJS.WritableStream) => {
    const own = Object.getOwnPropertyDescriptor(stream, 'write');
    const saved = stream.write.bind(stream) as unknown as Write;
    const silent = (_chunk: unknown, encoding?: unknown, callback?: unknown): boolean => {
      const done = typeof encoding === 'function' ? encoding : callback;
      if (typeof done === 'function') process.nextTick(done as () => void);
      return true;
    };
    (stream as { write: unknown }).write = silent;
    const restore = () => {
      if (own) Object.defineProperty(stream, 'write', own);
      else delete (stream as { write?: unknown }).write;
    };
    return { saved, restore };
  };
  const silencedOut = silence(out);
  const silencedErr = silence(err);
  return {
    out: silencedOut.saved,
    err: silencedErr.saved,
    restore: () => {
      silencedOut.restore();
      silencedErr.restore();
    },
  };
}

const interrupted = () => new Error('Interrupted.');
const unreadable = () => new Error('Unreadable input.');

function readStream(stdin: NodeJS.ReadableStream, maxBytes: number, signal: AbortSignal): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const settle = (error?: Error) => {
      stdin.removeListener('data', onData);
      stdin.removeListener('end', onEnd);
      stdin.removeListener('error', onError);
      signal.removeEventListener('abort', onAbort);
      stdin.pause();
      if (error) reject(error);
      else resolve(Buffer.concat(chunks));
    };
    const onData = (chunk: Buffer | string) => {
      const bytes = Buffer.from(chunk);
      size += bytes.length;
      if (size > maxBytes) settle(unreadable());
      else chunks.push(bytes);
    };
    const onEnd = () => settle();
    const onError = () => settle(unreadable());
    const onAbort = () => settle(interrupted());
    if (signal.aborted) return reject(interrupted());
    signal.addEventListener('abort', onAbort);
    stdin.on('data', onData);
    stdin.on('end', onEnd);
    stdin.on('error', onError);
    stdin.resume();
  });
}

/** A regular file of at most `maxBytes` that only its owner can read (POSIX). */
async function readPrivateFile(file: string, maxBytes: number, signal: AbortSignal): Promise<Buffer> {
  const check = () => {
    if (signal.aborted) throw interrupted();
  };
  check();
  // Non-blocking so that a pipe is refused instead of waited for.
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    check();
    const stats = await handle.stat();
    if (!stats.isFile() || stats.size > maxBytes) throw unreadable();
    if (process.platform !== 'win32' && (stats.mode & 0o077) !== 0) throw unreadable();
    const buffer = Buffer.alloc(maxBytes + 1);
    let length = 0;
    while (length < buffer.length) {
      check();
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    check();
    if (length > maxBytes) throw unreadable();
    return buffer.subarray(0, length);
  } finally {
    await handle.close();
  }
}

/** Reads a whole input within a bound: a private file, or standard input to its end. */
export function readImportBytes(source: { file: string } | { stdin: NodeJS.ReadableStream }, maxBytes: number, signal: AbortSignal): Promise<Buffer> {
  return 'file' in source ? readPrivateFile(source.file, maxBytes, signal) : readStream(source.stdin, maxBytes, signal);
}

/**
 * The first line of standard input, without its line feed. An input that ends before one, exceeds `maxBytes` or cannot
 * be read is rejected, as is a Ctrl-C.
 */
export function readImportLine(stdin: NodeJS.ReadableStream, maxBytes: number, signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const settle = (error?: Error) => {
      stdin.removeListener('data', onData);
      stdin.removeListener('end', onEnd);
      stdin.removeListener('error', onEnd);
      signal.removeEventListener('abort', onAbort);
      stdin.pause();
      if (error) reject(error);
      else resolve(Buffer.concat(chunks).toString('utf8'));
    };
    const onData = (chunk: Buffer | string) => {
      const bytes = Buffer.from(chunk);
      const end = bytes.indexOf('\n');
      const part = end < 0 ? bytes : bytes.subarray(0, end);
      size += part.length;
      if (size > maxBytes) return settle(unreadable());
      chunks.push(part);
      if (end >= 0) settle();
    };
    const onEnd = () => settle(unreadable());
    const onAbort = () => settle(interrupted());
    if (signal.aborted) return reject(interrupted());
    // An input that already ended announces nothing more.
    if ((stdin as { readableEnded?: boolean }).readableEnded) return reject(unreadable());
    signal.addEventListener('abort', onAbort);
    stdin.on('data', onData);
    stdin.on('end', onEnd);
    stdin.on('error', onEnd);
    stdin.resume();
  });
}

/** Every Ctrl-C aborts the same signal; the command settles and then reports it. */
export function watchSigint(onSigint: (listener: () => void) => () => void): { signal: AbortSignal; abort: () => void; stop: () => void } {
  const controller = new AbortController();
  const abort = () => controller.abort();
  return { signal: controller.signal, abort, stop: onSigint(abort) };
}
