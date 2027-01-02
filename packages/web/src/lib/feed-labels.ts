import type { FeedVisibility } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { Clock, LayoutTemplate, ListFilter, ListTree, Lock, Pencil, Search, User } from 'lucide-react';

export const PATH_MODE_LABELS = {
  prefix: m['feeds.builder.path_mode_prefix'],
  exact: m['feeds.builder.path_mode_exact'],
  glob: m['feeds.builder.path_mode_pattern'],
} as const;

export const FIELD_LABELS = {
  path: m['feeds.builder.add_path'],
  depth: m['feeds.builder.add_depth'],
  author: m['feeds.builder.add_author'],
  lastUpdater: m['feeds.builder.add_last_updater'],
  createdAt: m['feeds.builder.add_created'],
  updatedAt: m['feeds.builder.add_updated'],
  type: m['feeds.builder.add_type'],
  text: m['feeds.builder.add_keyword'],
  locked: m['feeds.builder.conditions'],
} as const;

export const FIELD_ICONS = {
  path: ListFilter,
  depth: ListTree,
  author: User,
  lastUpdater: Pencil,
  createdAt: Clock,
  updatedAt: Clock,
  type: LayoutTemplate,
  text: Search,
  locked: Lock,
} satisfies Record<keyof typeof FIELD_LABELS, typeof Clock>;

export const TYPE_LABELS = {
  portal: m['feeds.builder.type_portal'],
  public: m['feeds.builder.type_public'],
  user: m['feeds.builder.type_user'],
} as const;

export const UNIT_LABELS = {
  h: m['feeds.builder.time_unit_h'],
  d: m['feeds.builder.time_unit_d'],
  w: m['feeds.builder.time_unit_w'],
} as const;

export const VISIBILITY_LABELS: Record<FeedVisibility, () => string> = {
  private: m['feeds.list.badge_private'],
  restricted: m['feeds.list.badge_restricted'],
  workspace: m['feeds.list.badge_shared'],
};
