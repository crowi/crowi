/**
 * The capability a plugin's Page metadata writes are issued under. A namespace is minted once per loaded plugin
 * (by the plugin context, from the plugin's own package name) and names exactly one Page field,
 * `metadata.<base64url of the name>`. The encoding keeps any package name — dots, `$`, slashes, `@` — from becoming
 * a nested path or an operator, and two plugins can never share a field.
 *
 * Deliberately dependency-free: the sanctioned Page writer and the metadata service both read the field from here,
 * and neither may pull the other into its import graph through this module.
 */

declare const pluginMetadataNamespaceBrand: unique symbol;

/** Opaque: it cannot be written by hand, and only `createPluginMetadataNamespace` makes one. */
export type PluginMetadataNamespace = { readonly [pluginMetadataNamespaceBrand]: true };

const fields = new WeakMap<object, string>();

/** Mint the namespace of one loaded plugin. Only the plugin context calls this (a source gate keeps it that way). */
export function createPluginMetadataNamespace(pluginName: string): PluginMetadataNamespace {
  if (typeof pluginName !== 'string' || pluginName.length === 0) throw new Error('plugin metadata namespace requires a plugin name');
  const namespace = Object.freeze({}) as PluginMetadataNamespace;
  fields.set(namespace, `metadata.${Buffer.from(pluginName, 'utf8').toString('base64url')}`);
  return namespace;
}

/** The one Page field a minted namespace names, or null for anything that was not minted here. */
export function pluginMetadataField(namespace: PluginMetadataNamespace): string | null {
  return fields.get(namespace) ?? null;
}
