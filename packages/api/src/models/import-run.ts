import { Document, Model, model, Schema, Types } from 'mongoose';

import Crowi from 'src/crowi';

import type { ImportClaim, ImportFinishProgress, ImportRunState, ImportRunSummary, ImportStop } from 'src/repository/import-run-repository';

/**
 * The `importRuns` collection: one document per source dataset, whatever the number of steps in the plan.
 *
 * The indexes are what keep two runs apart: one row per source, and at most one row in the whole collection with a
 * claim. They are built from this declaration at boot; `assertImportRunIndexes` checks them before an import writes.
 */

export interface ImportRunDocument extends Document {
  _id: Types.ObjectId;
  sourceIdentityDigest: string;
  bundleDigest: string;
  planDigest: string;
  summary: ImportRunSummary;
  buildVersion: string;
  state: ImportRunState;
  completedSteps: number;
  claim: (Omit<ImportClaim, 'processStartedAt'> & { processStartedAt: Date }) | null;
  lastStop: ImportStop | null;
  finishProgress?: ImportFinishProgress;
  createdAt: Date;
  updatedAt: Date;
}

export type ImportRunModel = Model<ImportRunDocument>;

const NESTED = { _id: false, strict: 'throw' } as const;

/** Required, except that the empty string is a value here: a bare `required` would reject it. */
const presentString = (field: string) => ({
  type: String,
  required: function (this: Record<string, unknown>) {
    return typeof this[field] !== 'string';
  },
});

const count = { type: Number, required: true };

const summarySchema = new Schema(
  {
    prefix: presentString('prefix'),
    adapter: { type: new Schema({ name: presentString('name'), version: presentString('version') }, NESTED), required: true },
    totalSteps: count,
    counts: {
      type: new Schema({ people: count, roles: count, memberships: count, pages: count, revisions: count, files: count }, NESTED),
      required: true,
    },
  },
  NESTED,
);

const claimSchema = new Schema(
  {
    active: { type: Boolean, required: true },
    token: { type: String, required: true },
    host: { type: String, required: true },
    pid: { type: Number, required: true },
    processStartedAt: { type: Date, required: true },
  },
  NESTED,
);

// `stepIndex` is null for a stop that belongs to no step, so it is not `required`.
const lastStopSchema = new Schema(
  { stepIndex: { type: Number, default: null }, code: { type: String, required: true }, stage: { type: String, enum: ['backlink', 'search', 'final-check'] } },
  NESTED,
);

const finishProgressSchema = new Schema(
  {
    backlink: { type: String, enum: ['pending', 'done'], required: true },
    search: { type: String, enum: ['pending', 'rebuilt', 'live-query', 'not-applicable'], required: true },
    finalCheck: { type: String, enum: ['pending', 'done'], required: true },
  },
  NESTED,
);

export default (_crowi: Crowi) => {
  const importRunSchema = new Schema<ImportRunDocument, ImportRunModel>(
    {
      sourceIdentityDigest: { type: String, required: true },
      bundleDigest: { type: String, required: true },
      planDigest: { type: String, required: true },
      summary: { type: summarySchema, required: true },
      buildVersion: { type: String, required: true },
      state: { type: String, enum: ['unstarted', 'writing', 'written', 'complete'], required: true },
      completedSteps: { type: Number, required: true },
      claim: { type: claimSchema, default: null },
      lastStop: { type: lastStopSchema, default: null },
      // No default: a row without it has every stage pending, and reads back without the field.
      finishProgress: { type: finishProgressSchema },
    },
    { strict: 'throw', versionKey: false, timestamps: true },
  );
  importRunSchema.index({ sourceIdentityDigest: 1 }, { unique: true });
  importRunSchema.index({ 'claim.active': 1 }, { name: 'single_import_claim', unique: true, partialFilterExpression: { 'claim.active': true } });

  return model<ImportRunDocument, ImportRunModel>('ImportRun', importRunSchema, 'importRuns');
};
