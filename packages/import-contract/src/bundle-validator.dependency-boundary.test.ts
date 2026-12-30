// The validator is a library over a directory: it reaches no server, database,
// storage or environment, and exposes only the two functions and their types.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  BundleValidationInput,
  PhysicalFailureReport,
  ReportedCapabilities,
  ValidationDecisionSummary,
  ValidationDiagnosticSummary,
  ValidationIndexLimits,
  ValidationIssue,
  ValidationReport,
  WholeValidationReport,
} from './index';
import * as barrel from './index';

const FORBIDDEN = ['@crowi/api', '@crowi/plugin-api', 'mongoose', 'mongodb', 'hono', 'express', 'commander', 'http', 'node:http', 'https', 'node:https'];

const sources = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === '__fixtures__' ? [] : sources(path);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') && entry.name !== 'test-fixtures.ts' ? [path] : [];
  });

const importsPackage = (source: string, pkg: string): boolean => {
  const escaped = pkg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`\\b(?:from|require|import)\\s*\\(?\\s*['"]${escaped}(?:/[^'"]*)?['"]`).test(source);
};

describe('dependency boundary', () => {
  const files = sources(__dirname);

  test('the scan sees the validator and the detector works', () => {
    expect(files.map((file) => file.slice(__dirname.length + 1))).toEqual(
      expect.arrayContaining(['bundle-validator.ts', 'validation-index.ts', 'validation-report.ts']),
    );
    expect(importsPackage("import x from '@crowi/api/dist';", '@crowi/api')).toBe(true);
    expect(importsPackage("import x from '@crowi/api-contract';", '@crowi/api')).toBe(false);
  });

  test('production source imports no server, database, storage driver or plugin runtime, and reads no environment', () => {
    for (const file of files) {
      const source = readFileSync(file, 'utf8');
      for (const pkg of FORBIDDEN) expect([file, pkg, importsPackage(source, pkg)]).toEqual([file, pkg, false]);
      expect([file, /@crowi\/plugin-storage|process\.env/.test(source)]).toEqual([file, false]);
    }
  });

  test('the public barrel has the two functions and not the internals', () => {
    expect(typeof barrel.validateBundle).toBe('function');
    expect(typeof barrel.validateBundleCandidate).toBe('function');
    for (const name of ['VALIDATION_REPORT_LIMITS', 'createValidationIndex', 'finishValidationReport', 'createApiStyleImporter']) {
      expect(barrel).not.toHaveProperty(name);
    }
  });

  test('the report types are exported', () => {
    // Compiled by ts-jest: a missing type export fails this file.
    const types: [
      BundleValidationInput?,
      ValidationIndexLimits?,
      ValidationIssue?,
      ValidationDiagnosticSummary?,
      ValidationDecisionSummary?,
      ValidationReport?,
      PhysicalFailureReport?,
      WholeValidationReport?,
      ReportedCapabilities?,
    ] = [];
    expect(types).toEqual([]);
  });
});
