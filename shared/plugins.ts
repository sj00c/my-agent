/** File at the package root describing a My-bot plugin package. */
export const pluginManifestFile = 'my-bot-plugin.json';

export type PluginSource = { type: 'local'; path: string } | { type: 'git'; url: string; ref: string };
export interface PluginPackage {
  id: string;
  name: string;
  version: string;
  description: string;
  source: PluginSource;
  /** Git commit SHA, or `sha256:<hash>` of the manifest and skill files for local folders. */
  revision: string;
  installedAt: string;
  updatedAt: string;
  connectors: { key: string; connectorId: string; name: string }[];
  skills: string[];
}
export interface PluginPreviewItem {
  kind: 'connector' | 'skill';
  key: string;
  name: string;
  action: 'create' | 'update' | 'unchanged' | 'remove';
  detail: string;
  conflict?: string;
}
export interface PluginPreview {
  previewId: string;
  /** Existing package ID when this preview updates an installed package. */
  packageId: string | null;
  name: string;
  version: string;
  description: string;
  source: PluginSource;
  revision: string;
  previousRevision: string | null;
  items: PluginPreviewItem[];
  /** Container connectors require explicit isolation consent at install time. */
  containerConnectors: number;
  /** Non-empty when installation is impossible (e.g. a skill name is held by a user skill). */
  blocked: string[];
  expiresAt: string;
}
export interface PluginRemovalPreview { connectors: { id: string; name: string }[]; skills: string[] }
