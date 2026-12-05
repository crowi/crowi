import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { guarded } from 'src/models/authorization-model-support';
import { acquirePluginMetadataWriter, PageWriteBoundaryError } from 'src/models/page-write-site';
import { type PluginMetadataNamespace, pluginMetadataField } from 'src/models/plugin-metadata-namespace';

/**
 * A plugin's Page metadata: one value per Page per loaded plugin, stored in the single field the plugin's namespace
 * names. These commands are the only way a plugin writes a Page; they are reachable from the plugin context and
 * from nothing over HTTP. Metadata never changes who may read a Page or what its content is, so it carries no
 * authorization decision, no Revision and no stage.
 */

const metadataWriter = acquirePluginMetadataWriter('service/page-access/plugin-page-metadata.ts#pluginPageMetadata');

const pageIdOf = (pageId: string): Types.ObjectId => {
  if (!Types.ObjectId.isValid(pageId) || String(new Types.ObjectId(pageId)) !== pageId.toLowerCase()) throw new PageWriteBoundaryError('profile-violation');
  return new Types.ObjectId(pageId);
};

/** The plugin's value on a Page, or null when it has none (or the Page does not exist). */
export async function getPagePluginMetadata<T>(crowi: Crowi, pageId: string, namespace: PluginMetadataNamespace): Promise<T | null> {
  const field = pluginMetadataField(namespace);
  if (!field || !Types.ObjectId.isValid(pageId)) return null;
  const row = (await guarded('page', () => crowi.model('Page').collection.findOne({ _id: new Types.ObjectId(pageId) }, { projection: { [field]: 1 } }))) as {
    metadata?: Record<string, unknown>;
  } | null;
  const slot = row?.metadata?.[field.slice('metadata.'.length)];
  return (slot as T | undefined) ?? null;
}

export async function setPagePluginMetadata<T>(crowi: Crowi, pageId: string, namespace: PluginMetadataNamespace, value: T): Promise<void> {
  await metadataWriter.set(crowi, pageIdOf(pageId), namespace, value);
}

export async function removePagePluginMetadata(crowi: Crowi, pageId: string, namespace: PluginMetadataNamespace): Promise<void> {
  await metadataWriter.remove(crowi, pageIdOf(pageId), namespace);
}
