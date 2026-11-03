import { useSyncExternalStore } from 'react';
import type { VisualTheme } from '../../shared/artifacts';

/** Resolved shell theme: an explicit `data-theme` on <html> wins over the system preference. */
export function currentColorTheme(): VisualTheme {
  const forced = document.documentElement.dataset.theme;
  if (forced === 'light' || forced === 'dark') return forced;
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function subscribe(onChange: () => void): () => void {
  const media = window.matchMedia('(prefers-color-scheme: dark)');
  const observer = new MutationObserver(onChange);
  media.addEventListener('change', onChange);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  return () => { media.removeEventListener('change', onChange); observer.disconnect(); };
}

export function useColorTheme(): VisualTheme {
  return useSyncExternalStore(subscribe, currentColorTheme, currentColorTheme);
}
