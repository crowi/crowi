import { Types } from 'mongoose';
import { actorFromUser, isDraftHiddenFrom, resolveGrantedRevisionOwner } from './ts-rest-helpers';

/**
 * feature-plugin-renderer-mermaid spec §6 — every authenticated renderer
 * call site (`Revision.prepareRevision`, `page.ts`/`revision.ts`'s
 * `computeRevisionRenderArtifactsAsync` calls, `page-preview.ts`'s
 * `run()` call) builds its `RenderActor` through this single shared
 * helper. Covered directly here (pure function, no DB/HTTP needed) so
 * the 5 call sites don't each need their own shape-correctness test —
 * see the handler/model test files for the "is this helper actually
 * wired in at the call site" half (`page.test.ts`, `revision.test.ts`,
 * `page-preview.test.ts`, `models/revision.test.ts`).
 */
describe('actorFromUser', () => {
  it('maps a user whose _id is a Mongoose ObjectId to a RenderActor', () => {
    const id = new Types.ObjectId();
    expect(actorFromUser({ _id: id })).toEqual({ kind: 'user', userId: id.toString() });
  });

  it('maps a user whose _id is already a string to a RenderActor', () => {
    const id = new Types.ObjectId().toString();
    expect(actorFromUser({ _id: id })).toEqual({ kind: 'user', userId: id });
  });

  it('never returns the "anonymous" or "system" variant — every real call site is authenticated', () => {
    const actor = actorFromUser({ _id: new Types.ObjectId() });
    expect(actor.kind).toBe('user');
  });
});

describe('resolveGrantedRevisionOwner draft ordering (RFC-0026 draft helper)', () => {
  const viewer = { _id: new Types.ObjectId() } as never;

  const pageLike = (fields: { status: string; creator?: unknown; grant?: number }) => {
    const isGrantedFor = jest.fn(() => {
      throw new TypeError('isGrantedFor must not run for a hidden draft');
    });
    const isCreator = jest.fn(() => {
      throw new TypeError('isCreator must not run for a hidden draft');
    });
    return { ...fields, isGrantedFor, isCreator, isDraft: () => fields.status === 'draft' };
  };

  it('resolves a creator-less draft revision as hidden before invoking legacy grant or creator evaluation', async () => {
    const orphan = pageLike({ status: 'draft', grant: 2 });
    const Page = { findById: () => ({ exec: async () => orphan }) };
    expect(await resolveGrantedRevisionOwner(Page, new Types.ObjectId(), viewer)).toBeNull();
    expect(orphan.isGrantedFor).not.toHaveBeenCalled();
    expect(orphan.isCreator).not.toHaveBeenCalled();
  });

  it('keeps the existing result for normal rows: granted pages resolve and refused pages are null', async () => {
    const granted = { status: 'published', grant: 1, isDraft: () => false, isGrantedFor: () => true, isCreator: () => false };
    const refused = { ...granted, isGrantedFor: () => false };
    expect(await resolveGrantedRevisionOwner({ findById: () => ({ exec: async () => granted }) }, new Types.ObjectId(), viewer)).toBe(granted);
    expect(await resolveGrantedRevisionOwner({ findById: () => ({ exec: async () => refused }) }, new Types.ObjectId(), viewer)).toBeNull();
    expect(await resolveGrantedRevisionOwner({ findById: () => ({ exec: async () => null }) }, new Types.ObjectId(), viewer)).toBeNull();
    expect(await resolveGrantedRevisionOwner({ findById: () => ({ exec: async () => granted }) }, null, viewer)).toBeNull();
  });

  it('answers the draft wrapper from ids alone', () => {
    const own = { status: 'draft', creator: (viewer as { _id: Types.ObjectId })._id };
    expect(isDraftHiddenFrom(own as never, viewer)).toBe(false);
    expect(isDraftHiddenFrom({ status: 'draft', creator: new Types.ObjectId() } as never, viewer)).toBe(true);
    expect(isDraftHiddenFrom({ status: 'draft' } as never, viewer)).toBe(true);
    expect(isDraftHiddenFrom({ status: 'published' } as never, null)).toBe(false);
  });
});
