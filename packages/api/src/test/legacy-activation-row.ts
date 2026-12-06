import mongoose from 'mongoose';

/**
 * Write the all-off activation row an upgraded wiki boots with, through a connection of its own, before any Crowi
 * connects. Leaves an existing row as it is.
 */
export async function seedLegacyActivationRow(mongoUri: string): Promise<void> {
  const connection = await mongoose.createConnection(mongoUri, { maxPoolSize: 1 }).asPromise();
  try {
    await connection
      .collection<{ _id: string }>('authorizationactivationstates')
      .updateOne(
        { _id: 'global' },
        { $setOnInsert: { arms: { 'revision-staging': false, 'page-marker-producers': false, 'model-authority': false } } },
        { upsert: true },
      );
  } finally {
    await connection.close();
  }
}
