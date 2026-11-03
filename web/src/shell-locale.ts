import { openActivity } from './activity';
import { useCallback, useEffect, useState } from 'react';
import type { Preferences } from '../../shared/preferences';
import { api, errorMessage } from './use-session';

export type Locale = 'ko' | 'en';
export type Translate = (ko: string, en: string) => string;
export function useShellPreferences() {
  const [locale, setLocale] = useState<Locale>('ko');
  const [spellCheck, setSpellCheck] = useState(true);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    const apply = (preferences: Preferences) => {
      setLocale(preferences.locale);
      setSpellCheck(preferences.spellCheck !== false);
      document.documentElement.lang = preferences.locale;
      document.documentElement.dataset.theme = preferences.theme;
      setError('');
    };
    const changed = (event: Event) => apply((event as CustomEvent<Preferences>).detail);
    const reload = () => { void api<Preferences>('/api/preferences', { signal: controller.signal }).then(apply).catch(cause => { if (!controller.signal.aborted) setError(errorMessage(cause)); }); };
    window.addEventListener('my-bot:preferences', changed);
    const activity = openActivity();
    activity.addEventListener('feature', event => {
      try {
        const data: unknown = JSON.parse(event.data);
        if (data && typeof data === 'object' && 'topic' in data && data.topic === 'preferences') reload();
      } catch { setError('Invalid preference update event.'); }
    });
    reload();
    return () => { controller.abort(); activity.close(); window.removeEventListener('my-bot:preferences', changed); };
  }, []);
  // Stable per locale: `t` is a dependency of memoized renderers (MessageMarkdown components); a new function every render
  // remounted every link, image, code block and diagram in the transcript on each activity update, which flickered.
  const t = useCallback<Translate>((ko, en) => locale === 'ko' ? ko : en, [locale]);
  return { locale, t, spellCheck, preferencesError: error };
}
