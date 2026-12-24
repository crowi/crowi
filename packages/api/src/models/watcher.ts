import Crowi from 'src/crowi';
import { Types, Document, Model, Schema, model } from 'mongoose';
import ActivityDefine from 'src/util/activity-define';
// import Debug from 'debug'

const STATUS_WATCH = 'WATCH';
const STATUS_IGNORE = 'IGNORE';
const STATUSES = [STATUS_WATCH, STATUS_IGNORE];

export interface WatcherDocument extends Document {
  _id: Types.ObjectId;
  user: Types.ObjectId;
  targetModel: string;
  target: Types.ObjectId;
  status: string;
  createdAt: Date;

  isWatching(): boolean;
}

export interface WatcherModel extends Model<WatcherDocument> {
  findByUserIdAndTargetId(userId: Types.ObjectId, targetId: Types.ObjectId): any;
  upsertWatcher(user: Types.ObjectId, targetModel: string, target: Types.ObjectId, status: string): any;
  watchByPageId(user: Types.ObjectId, pageId: Types.ObjectId, status: string): any;
  getWatchers(target: Types.ObjectId): Promise<Types.ObjectId[]>;
  getIgnorers(target: Types.ObjectId): Promise<Types.ObjectId[]>;
  removeByPageId(pageId: Types.ObjectId): Promise<{ deletedCount: number }>;

  STATUS_WATCH: string;
  STATUS_IGNORE: string;
}

export default (crowi: Crowi) => {
  // const debug = Debug('crowi:models:watcher')

  const watcherSchema = new Schema<WatcherDocument, WatcherModel>({
    user: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      index: true,
      required: true,
    },
    targetModel: {
      type: String,
      required: true,
      enum: ActivityDefine.getSupportTargetModelNames(),
    },
    target: {
      type: Schema.Types.Mixed,
      refPath: 'targetModel',
      required: true,
    },
    status: {
      type: String,
      required: true,
      enum: STATUSES,
    },
    createdAt: { type: Date, default: Date.now },
  });

  // Watcher / ignorer lookups and the page-delete cleanup all select by target.
  watcherSchema.index({ target: 1, status: 1 });

  watcherSchema.methods.isWatching = function () {
    return this.status === STATUS_WATCH;
  };

  watcherSchema.statics.findByUserIdAndTargetId = function (userId, targetId) {
    return this.findOne({ user: userId, target: targetId });
  };

  watcherSchema.statics.upsertWatcher = function (user, targetModel, target, status) {
    const query = { user, targetModel, target };
    const doc = { ...query, status };
    const options = { upsert: true, returnDocument: 'after' as const, setDefaultsOnInsert: true, runValidators: true };
    return Watcher.findOneAndUpdate(query, doc, options);
  };

  watcherSchema.statics.watchByPageId = function (user, pageId, status) {
    return this.upsertWatcher(user, 'Page', pageId, status);
  };

  watcherSchema.statics.getWatchers = async function (target) {
    return Watcher.find({ target, status: STATUS_WATCH }).distinct('user');
  };

  watcherSchema.statics.getIgnorers = async function (target) {
    return Watcher.find({ target, status: STATUS_IGNORE }).distinct('user');
  };

  // A nullish pageId would make mongoose drop the `target` condition
  // entirely, turning this into a `{ targetModel: 'Page' }`-only filter that
  // deletes every Watcher row for the whole instance (Page is the only
  // supported targetModel — see ActivityDefine.getSupportTargetModelNames()).
  watcherSchema.statics.removeByPageId = async function (pageId) {
    if (pageId == null) {
      throw new TypeError('Watcher.removeByPageId requires a non-nullish pageId');
    }
    const result = await Watcher.deleteMany({ targetModel: 'Page', target: pageId }).exec();
    return { deletedCount: result.deletedCount ?? 0 };
  };

  // 静的プロパティの定義方法を修正
  Object.defineProperty(watcherSchema.statics, 'STATUS_WATCH', {
    value: STATUS_WATCH,
  });

  Object.defineProperty(watcherSchema.statics, 'STATUS_IGNORE', {
    value: STATUS_IGNORE,
  });

  const Watcher = model<WatcherDocument, WatcherModel>('Watcher', watcherSchema);

  // Set static properties on the model instance as well
  (Watcher as any).STATUS_WATCH = STATUS_WATCH;
  (Watcher as any).STATUS_IGNORE = STATUS_IGNORE;

  return Watcher;
};
