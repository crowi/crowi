import mongoose from 'mongoose';

export interface MongoOp {
  collection: string;
  method: string;
  args: unknown[];
}

/** Every driver call mongoose makes while `run` is in flight, including its populate reads. */
export const recordMongoOps = async (run: () => Promise<unknown>): Promise<MongoOp[]> => {
  const ops: MongoOp[] = [];
  mongoose.set('debug', (collection: string, method: string, ...args: unknown[]) => {
    ops.push({ collection, method, args });
  });
  try {
    await run();
  } finally {
    mongoose.set('debug', false);
  }
  return ops;
};

export const projectionOf = (op: MongoOp): string[] => {
  const options = op.args[1] as { projection?: Record<string, unknown> } | undefined;
  return Object.keys(options?.projection ?? {});
};
