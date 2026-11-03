import type { WorkspaceFile } from './types.js';

/** `visual` is an interactive `*.visual.html` document: it runs scripts only inside the isolated visual frame. */
export type ArtifactKind = 'text' | 'code' | 'markdown' | 'json' | 'csv' | 'html' | 'svg' | 'visual' | 'image' | 'pdf' | 'document' | 'spreadsheet' | 'unsupported';
export interface ArtifactSheet { name: string; rows: string[][]; truncated: boolean }
export interface ArtifactPreview {
  path: string;
  kind: ArtifactKind;
  mime: string;
  size: number;
  modifiedAt: string;
  version: string;
  editable: boolean;
  busy: boolean;
  text?: string;
  sheets?: ArtifactSheet[];
  message?: string;
}
export interface ArtifactListing { files: WorkspaceFile[]; busy: boolean; consistency: string }

export function artifactDownloadUrl(sessionId: string, path: string): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}/file?path=${encodeURIComponent(path)}`;
}
export function artifactContentUrl(sessionId: string, path: string, version?: string): string {
  return `/api/artifacts/${encodeURIComponent(sessionId)}/content?path=${encodeURIComponent(path)}${version ? `&version=${encodeURIComponent(version)}` : ''}`;
}
export function artifactVisualUrl(sessionId: string, path: string, version: string, theme: VisualTheme): string {
  return `/api/artifacts/${encodeURIComponent(sessionId)}/visual?path=${encodeURIComponent(path)}&version=${encodeURIComponent(version)}&theme=${theme}`;
}

/** The only messages exchanged with a visual document frame. */
export type VisualTheme = 'light' | 'dark';
export const visualResizeMessage = 'my-bot-visual:resize';
export const visualThemeMessage = 'my-bot-visual:theme';
export type VisualFrameMessage = { type: typeof visualResizeMessage; height: number } | { type: typeof visualThemeMessage; theme: VisualTheme };

/** Only workspace-local references are eligible for intercepted artifact links. */
export function artifactPathFromHref(href: string | undefined, sessionId: string): string | null {
  if (!href) return null;
  let candidate: string;
  try {
    if (href.startsWith(`/api/sessions/${encodeURIComponent(sessionId)}/file?`) || href.startsWith(`/api/artifacts/${encodeURIComponent(sessionId)}/content?`)) {
      candidate = new URL(href, 'http://local.invalid').searchParams.get('path') ?? '';
    } else {
      if (/^[a-z][a-z0-9+.-]*:/i.test(href) && !href.startsWith('sandbox:/workspace/') && !href.startsWith('sandbox:/mnt/data/')) return null;
      candidate = decodeURIComponent(href.replace(/^sandbox:/, '').replace(/^\/(?:workspace|mnt\/data)\//, '').replace(/^\.\//, '').split(/[?#]/)[0]!);
    }
  } catch { return null; }
  if (!candidate || candidate.length > 4096 || candidate.startsWith('/') || /[\\\x00-\x1f\x7f]/.test(candidate)) return null;
  const parts = candidate.split('/');
  if (parts.length > 20 || parts.some(part => !part || part === '.' || part === '..')) return null;
  return candidate;
}
