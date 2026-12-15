import { useEffect, useState } from 'react';
import type { Suggestion } from '../../shared/initiative';
import type { PanelTarget } from './panel-targets';
import type { Translate } from './shell-locale';
import { watchFeatures } from './activity';
import { Icon } from './Icon';
import { api } from './use-session';

/** Cards the app offers on its own: a connection that stopped working, with a button to the page that fixes it. */
export function InitiativeCards({ sessionId, onOpen, t }: { sessionId: string; onOpen: (target: PanelTarget) => void; t: Translate }) {
  const [cards, setCards] = useState<Suggestion[]>([]);
  const [error, setError] = useState('');
  useEffect(() => {
    let disposed = false;
    const reload = () => { void api<{ suggestions: Suggestion[] }>(`/api/initiative/suggestions?sessionId=${encodeURIComponent(sessionId)}`).then(data => { if (!disposed) setCards(data.suggestions); }).catch(() => undefined); };
    reload();
    const stop = watchFeatures(topic => { if (topic === 'initiative') reload(); }, reload);
    return () => { disposed = true; stop(); };
  }, [sessionId]);
  const dismiss = async (card: Suggestion) => {
    setError('');
    try { await api(`/api/initiative/suggestions/${encodeURIComponent(card.id)}/dismiss`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }); setCards(current => current.filter(item => item.id !== card.id)); }
    catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
  };
  if (!cards.length) return null;
  return <>
    {cards.map(card => <section key={card.id} className="initiative-card" aria-label={card.title}>
      <header><Icon name="plug" size={14} /><strong>{card.title}</strong></header>
      <p>{card.reason}</p>
      <div>
        <button type="button" className="sand-button" data-variant="primary" onClick={() => onOpen(card.target)}>{card.action === 'open' ? t('메일함 열기', 'Open mailbox') : t('다시 연결', 'Reconnect')}</button>
        <button type="button" className="sand-button" data-variant="ghost" onClick={() => void dismiss(card)}>{t('무시', 'Ignore')}</button>
      </div>
    </section>)}
    {error && <p role="alert" className="feature-error">{error}</p>}
  </>;
}
